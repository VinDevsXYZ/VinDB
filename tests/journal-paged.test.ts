import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { compactJournal, createJournal, openJournal, pageJournal, restoreJournal, verifyJournal } from "../src/api.ts";

async function fixture(run:(dir:string)=>Promise<void>){
    const dir=await mkdtemp(join(tmpdir(),"vindb-page-journal-"));
    try{await run(dir);}finally{await rm(dir,{force:true,recursive:true});}
}
const schema={collection:"Items",idField:"id"};
const body="alphabet".repeat(110);
const records=[{id:1,body},{id:"1",body},...Array.from({length:200},(_,i)=>({id:"row-"+String(i).padStart(3,"0"),body}))];
async function seed(src:string){
    await createJournal(src,schema);
    const db=await openJournal(src);
    try{await db.commit(0,records.map(put=>({put})));}finally{await db.close();}
}
function prefix(raw:Buffer){
    assert.equal(raw.subarray(0,8).toString(),"VINDBJ4\n");
    const off=Number(raw.readBigUInt64BE(8)),end=off+Number(raw.readBigUInt64BE(16));
    return {off,end,manifest:JSON.parse(raw.subarray(off,end).toString())};
}

test("paged journal preserves exact typed IDs and overlays updates and tombstones across reopen",()=>fixture(async dir=>{
    const src=join(dir,"source.vj"), dst=join(dir,"paged.vj"), rotated=join(dir,"rotated.vj"), plain=join(dir,"checkpoint.vj"), backup=join(dir,"backup.vj");
    const restored=join(dir,"restored.vj");
    await seed(src);
    const safe=await readFile(src);
    await pageJournal(src,dst);
    const dstBefore=await readFile(dst);
    const p=prefix(dstBefore);
    assert.ok(p.manifest.pages.length>2);
    assert.equal(p.end,dstBefore.length);
    assert.deepEqual(await readFile(src),safe);
    await assert.rejects(pageJournal(src,dst),/exists/i);
    let db=await openJournal(dst);
    try{
        await assert.rejects(openJournal(dst),/writer lock/);
        await assert.rejects(pageJournal(dst,rotated),/close the journal/);
        await assert.rejects(db.find("body",body),/index not found/);
        await assert.rejects(db.range("body"),/index not found/);
        for(const row of records)assert.deepEqual((await db.get(row.id)).record,row);
        await assert.rejects(db.commit(0,[{patch:{id:1,set:{body:"bad"}}}]),/revision conflict/);
        assert.equal((await db.get("row-499")).record,null);
        assert.deepEqual(await db.commit(1,[{patch:{id:1,set:{body:"changed"}}}, {delete:"1"}, {put:{id:"new",body}}, {delete:"never-present"}]),{revision:2});
        assert.equal((await db.get("1")).record,null);
        assert.deepEqual(await db.backup(backup),{revision:2});
    }finally{await db.close();}
    await restoreJournal(backup,restored);
    assert.deepEqual(await verifyJournal(restored),{revision:2,records:202});
    await pageJournal(restored,rotated);
    await compactJournal(restored,plain);
    assert.deepEqual(await verifyJournal(plain),{revision:2,records:202});
    db=await openJournal(rotated);
    try{
        assert.deepEqual((await db.get(1)).record,{id:1,body:"changed"});
        assert.equal((await db.get("1")).record,null);
        assert.equal((await db.get("new")).record?.body,body);
        const snap=await db.export();
        assert.equal(snap.data.records.length,202);
    }finally{await db.close();}
    assert.deepEqual((await readFile(dst)).subarray(0,p.end),dstBefore);
}));

test("paged journal: damaged prefix fails full verification, torn tail alone is repaired",()=>fixture(async dir=>{
    const src=join(dir,"source.vj"), dst=join(dir,"paged.vj"), copy=join(dir,"copy.vj");
    await seed(src); await pageJournal(src,dst);
    const clean=await readFile(dst);
    const {off,end,manifest}=prefix(clean);
    const damagedManifest=Buffer.from(clean);damagedManifest[end-1]^=1;
    for(const bad of [clean.subarray(0,47),clean.subarray(0,off-1),clean.subarray(0,end-1),damagedManifest]){
        await writeFile(copy,bad);
        await assert.rejects(openJournal(copy),/header|manifest/);
        assert.deepEqual(await readFile(copy),bad);
    }
    const damagedPage=Buffer.from(clean);
    damagedPage[manifest.pages.at(-1).offset]^=1;
    await writeFile(copy,damagedPage);
    let db=await openJournal(copy);
    try{
        assert.equal((await db.get(1)).record?.body,body);
        await assert.rejects(db.get("row-199"),/page checksum/);
        await assert.rejects(db.backup(join(dir,"bad-backup.vj")),/page checksum/);
    }finally{await db.close();}
    await assert.rejects(verifyJournal(copy),/page checksum/);
    await assert.rejects(pageJournal(copy,join(dir,"bad-output.vj")),/page checksum/);
    await assert.rejects(stat(join(dir,"bad-output.vj")),{code:"ENOENT"});
    assert.deepEqual(await readFile(copy),damagedPage);

    db=await openJournal(dst);
    try{await db.commit(1,[{put:{id:"my-tail"}}]);}finally{await db.close();}
    const tail=(await readFile(dst)).subarray(end);
    await writeFile(copy,clean);
    await appendFile(copy,tail.subarray(0,-1));
    await assert.rejects(verifyJournal(copy),/incomplete backup/);
    db=await openJournal(copy);
    try{
        assert.equal(db.startup.recoveredTailBytes,tail.length-1);
        assert.equal((await db.get("my-tail")).record,null);
    }finally{await db.close();}
    assert.deepEqual(await readFile(copy),clean);
    tail[tail.length-1]^=1;
    await appendFile(copy,tail);
    const broken=await readFile(copy);
    await assert.rejects(openJournal(copy),/checksum/);
    assert.deepEqual(await readFile(copy),broken);
}));

test("paged journal preserves acknowledged writes and refuses a full tail before writing",()=>fixture(async dir=>{
    const src=join(dir,"empty.vj"), dst=join(dir,"paged.vj");
    await createJournal(src,schema);
    await pageJournal(src,dst);
    assert.deepEqual(await verifyJournal(dst),{records:0,revision:0});
    const child=spawn(resolve(process.env.VINDB_BINARY??"bin/vindb"),["journal-serve",dst],{stdio:["pipe","pipe","pipe"]});
    const done=once(child,"close");
    const stream=createInterface({input:child.stdout});
    const iter=stream[Symbol.asyncIterator]();
    try{
        assert.equal(JSON.parse((await iter.next()).value!).revision,0);
        child.stdin.write(JSON.stringify({op:"commit",expectedRevision:0,changes:[{put:{id:"left"}},{put:{id:"right"}}]})+"\n");
        assert.deepEqual(JSON.parse((await iter.next()).value!),{revision:1});
    }finally{
        child.kill("SIGKILL");await done;stream.close();
    }
    assert.deepEqual(await verifyJournal(dst),{revision:1,records:2});
    const db=await openJournal(dst);
    try{
        const before=(await stat(dst)).size;
        const big="a".repeat(8<<20);
        await assert.rejects(db.commit(1,[{put:{id:"large",body:big}}]),/tail is full/);
        assert.equal((await stat(dst)).size,before);
        assert.deepEqual(await db.get("large"),{revision:1,record:null});
        assert.deepEqual(await db.commit(1,[{delete:"right"}]),{revision:2});
    }finally{await db.close();}
    assert.deepEqual(await verifyJournal(dst),{revision:2,records:1});
}));

test("paged journal opt-in compacts at the write cap and preserves records and cursors",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"vindb-auto-compact-"));
    const input=join(dir,"source.vj"), path=join(dir,"auto.vj");
    try{
        await createJournal(input,{collection:"Rows",idField:"id",indexes:["rank"]});
        const seed=await openJournal(input);
        try{await seed.commit(0,[{put:{id:"a",rank:1}},{put:{id:"b",rank:2}}]);}
        finally{await seed.close();}
        await pageJournal(input,path);
        const owner=await openJournal(path,undefined,{autoCompact:true});
        const pad="x".repeat(1500<<10);
        try{
            for(let rev=1;rev<=5;rev++)await owner.commit(rev,[{patch:{id:"a",set:{pad}}}]);
            const before=await stat(path);
            const cursor=(await owner.range("rank",{limit:1})).next!;
            assert.equal((await owner.commit(6,[{patch:{id:"a",set:{pad,rank:3}}}])).revision,7);
            const after=await stat(path);
            assert.notEqual(after.ino,before.ino);
            assert.ok(after.size<before.size);
            await assert.rejects(owner.range("rank",{after:cursor}),/cursor/);
            await assert.rejects(openJournal(path),/writer lock/);
            assert.deepEqual((await owner.range("rank",{limit:5})).records.map(x=>x.id),["b","a"]);
        }finally{await owner.close();}
        const reopened=await openJournal(path);
        try{
            assert.equal(reopened.startup.revision,7);
            assert.equal((await reopened.get("a")).record?.pad,pad);
            assert.equal((await reopened.find("rank",3)).total,1);
        }finally{await reopened.close();}
        await assert.rejects(openJournal(input,undefined,{autoCompact:true}),/requires a paged journal/);
    }finally{await rm(dir,{recursive:true,force:true});}
});
