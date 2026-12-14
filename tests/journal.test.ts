import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { buildVDON, createJournal, openJournal, openVDON, restoreJournal, verifyJournal, VinDBJournalError } from '../src/api.ts';

const schema = {collection:"GameItems",idField:"id",indexes:["rarity","score"]};
async function fixture(fn: (p:string)=>Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(),"vindb-journal-test-"));
    try { await fn(dir); } finally { await rm(dir,{recursive:true,force:true}); }
}

test("competing logical writers never lose updates; revision conflicts are explicit", ()=>fixture(async dir=>{
    const path=join(dir,"main.vj");
    await createJournal(path,schema);
    const db=await openJournal(path);
    try{
        await db.commit(0,[{put:{id:"count",score:0,rarity:"common"}}]);
        await assert.rejects(openJournal(path),/writer lock/);
        await Promise.all(Array.from({length:7},async ()=>{
            for(let i=0;i<18;i++) {
                while(true){
                    const {record,revision}=await db.get("count");
                    try {
                        await db.commit(revision,[{put:{...record!,score:Number(record!.score)+1}}]);
                        break;
                    } catch(e){if(!(e instanceof VinDBJournalError && e.code==="conflict"))throw e;}
                }
            }
        }));
        assert.deepEqual(await db.find("score",126),{records:[{id:"count",score:126,rarity:"common"}],revision:127,total:1});
        assert.deepEqual((await db.find("score",0)).records,[]);
        await assert.rejects(db.find("rarity",null,0),/limit/);
    }finally{await db.close();}
    const reopened=await openJournal(path);
    try{assert.equal((await reopened.get("count")).record?.score,126);}finally{await reopened.close();}
}));

test("invalid batch never mutates; backed up bytes verify and restore all documents and indexes",()=>fixture(async dir=>{
    const p=join(dir,"main.vj"),backup=join(dir,"backup.vj"),restored=join(dir,"restored.vj"),snapshot=join(dir,"snapshot");
    await createJournal(p,schema);
    const db=await openJournal(p);
    try{
        await db.commit(0,[{put:{id:"root",rarity:null}},{put:{id:"other",rarity:"",score:3}}]);
        await assert.rejects(db.commit(1,[{delete:"root"},{put:{id:"bad",score:1.2}}]),/safe integer/);
        assert.deepEqual((await db.find("rarity",null)).records,[{id:"root",rarity:null}]);
        assert.equal((await db.find("rarity","")).total,1);
        await db.commit(1,[{delete:"root"},{put:{id:"new",rarity:"rare",score:5}}]);
        const published=await db.export();
        assert.equal(published.revision,2);
        await buildVDON(snapshot,published.data);
        const reader=await openVDON(snapshot);
        try{assert.equal((await reader.findUnique("new"))?.score,5);assert.equal(await reader.findUnique("root"),null);}finally{await reader.close();}
        assert.deepEqual(await db.backup(backup),{revision:2});
        await assert.rejects(db.backup(backup),/file exists/i);
        await db.commit(2,[{delete:"new"}]);
    }finally{await db.close();}
    assert.deepEqual(await verifyJournal(backup),{revision:2,records:2});
    await restoreJournal(backup,restored);
    await assert.rejects(restoreJournal(backup,restored),/file exists/i);
    const recovered=await openJournal(restored);
    try{
        assert.equal((await recovered.get("root")).record,null);
        assert.equal((await recovered.find("rarity","rare")).records[0].id,"new");
        assert.equal((await recovered.get("other")).record?.score,3);
    }finally{await recovered.close();}
}));

test("SIGKILL just after acknowledgement preserves entire batch and releases the writer lock",()=>fixture(async dir=>{
    const p=join(dir,"main.vj");
    await createJournal(p,schema);
    for(let round=0;round<8;round++){
        const proc=spawn(resolve(process.env.VINDB_BINARY ?? "bin/vindb"),["journal-serve",p],{stdio:["pipe","pipe","pipe"]});
        const done=once(proc,"close");
        const stream=createInterface({input:proc.stdout});
        const lines=stream[Symbol.asyncIterator]();
        try {
            const get=async()=>JSON.parse((await lines.next()).value!);
            assert.equal((await get()).revision,round);
            proc.stdin.write(JSON.stringify({op:"commit",expectedRevision:round,changes:[{put:{id:"left",score:round}},{put:{id:"right",score:round}}]})+"\n");
            assert.deepEqual(await get(),{revision:round+1});
        } finally { proc.kill("SIGKILL");await done;stream.close(); }
        const db=await openJournal(p);
        try {
            assert.equal((await db.get("left")).record?.score,round);
            assert.equal((await db.get("right")).record?.score,round);
        } finally{await db.close();}
    }
}));

test("partial crash tail is discarded; a full corrupt frame is never silently discarded",()=>fixture(async dir=>{
    const source=join(dir,"source.vj"), clone=join(dir,"clone.vj"), corrupt=join(dir,"corrupt.vj");
    await createJournal(source,schema);
    const setup=await readFile(source);
    const db=await openJournal(source);
    try{await db.commit(0,[{put:{id:"notPartial",score:9}},{put:{id:"alsoNotPartial",score:8}}]);}finally{await db.close();}
    const all=await readFile(source),frame=all.subarray(setup.length);
    for(const n of [1,7,8,20,40,frame.length-1]) {
        await writeFile(clone,setup);
        await appendFile(clone,frame.subarray(0,n));
        await assert.rejects(verifyJournal(clone),/incomplete backup/);
        const opened=await openJournal(clone);
        try {
            assert.equal(opened.startup.recoveredTailBytes,n);
            assert.deepEqual(await opened.get("notPartial"),{record:null,revision:0});
            assert.deepEqual(await opened.get("alsoNotPartial"),{record:null,revision:0});
        }finally{await opened.close();}
        assert.deepEqual(await readFile(clone),setup);
    }
    all[all.length-1]^=4;
    await writeFile(corrupt,all);
    await assert.rejects(openJournal(corrupt),/checksum/);
    assert.deepEqual(await readFile(corrupt),all);
}));

test("journal startup preserves the native diagnostic when stdout closes first", {skip:process.platform==="win32"}, ()=>fixture(async dir=>{
    const child = join(dir, "late-stderr.cjs");
    await writeFile(child, "#!/usr/bin/env node\n" +
        "require('node:fs').closeSync(1);setTimeout(()=>{process.stderr.write('fixture checksum mismatch\\n');process.exitCode=1;},25);\n",
        {mode:0o700});
    await assert.rejects(openJournal(join(dir,"test.vj"),child),/fixture checksum mismatch/);
}));
