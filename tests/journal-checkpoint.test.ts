import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { compactJournal, createJournal, openJournal, restoreJournal, upgradeJournal, verifyJournal } from "../src/api.ts";

const schema = { collection:"Items", idField:"id", indexes:["status","rank"] };

async function fixture(run: (dir:string)=>Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(),"vindb-checkpoint-test-"));
    try { await run(dir); } finally { await rm(dir,{recursive:true,force:true}); }
}

async function nobody(path:string) {
    await assert.rejects(stat(path),{code:"ENOENT"});
}

test("checkpoint preserves live typed IDs, indexes and revision across multiple chunks",()=>fixture(async dir=>{
    const src=join(dir,"source.vj"), dst=join(dir,"checkpoint.vj"), next=join(dir,"next.vj"), backup=join(dir,"backup.vj"), restored=join(dir,"restored.vj");
    await createJournal(src,schema);
    const owner=await openJournal(src);
    let original;
    try {
        const body="字".repeat(1000);
        await owner.commit(0,[
            {put:{id:1,status:null,rank:3,body}},
            {put:{id:"1",rank:3,body}},
            ...Array.from({length:200},(_,i)=>({put:{id:"other-"+i,status:true,body}})),
        ]);
        for(let revision=1;revision<=15;revision++){
            await owner.commit(revision,[{put:{id:1,status:null,rank:revision,body}},{put:{id:"1",rank:3,body}}]);
        }
        await owner.commit(16,[{delete:"other-0"}]);
        original = await owner.export();
        await assert.rejects(compactJournal(src,dst),/close the journal/i);
        await nobody(dst);
    } finally { await owner.close(); }
    const before=await readFile(src);
    const result=await compactJournal(src,dst);
    assert.equal(result.revision,17);
    assert.equal(result.records,201);
    assert.equal(result.sourceBytes,before.length);
    assert.equal(result.checkpointBytes,(await stat(dst)).size);
    assert.ok(result.checkpointBytes < result.sourceBytes);
    assert.deepEqual(await readFile(src),before);
    const compacted = await readFile(dst);
    for(const existing of [src,dst]){
        await assert.rejects(compactJournal(src,existing),/file exists/i);
        assert.deepEqual(await readFile(existing),existing===src?before:compacted);
    }

    const db=await openJournal(dst);
    try {
        assert.deepEqual(await db.export(),original);
        assert.equal((await db.find("status",null)).total,1);
        assert.equal((await db.find("status",true)).total,199);
        assert.equal((await db.get("other-0")).record,null);
        assert.equal((await db.get(1)).record?.rank,15);
        assert.equal((await db.get("1")).record?.rank,3);
        await assert.rejects(db.commit(16,[{delete:1}]),/revision conflict/);
        assert.deepEqual(await db.commit(17,[{delete:1},{put:{id:2,status:false}}]),{revision:18});
        assert.deepEqual(await db.backup(backup),{revision:18});
    } finally {await db.close();}
    await restoreJournal(backup,restored);
    assert.deepEqual(await verifyJournal(restored),{revision:18,records:201});
    assert.equal((await compactJournal(restored,next)).revision,18);
    assert.deepEqual(await verifyJournal(next),{revision:18,records:201});
    await assert.rejects(upgradeJournal(next,join(dir,"downgrade.vj")),/already native/);
    await nobody(join(dir,"downgrade.vj"));
}));

test("checkpoint rejects damaged prefix; only a torn post-checkpoint frame is repairable",()=>fixture(async dir=>{
    const src=join(dir,"source.vj"), dst=join(dir,"checkpoint.vj"), copy=join(dir,"copy.vj");
    await createJournal(src,schema);
    let db=await openJournal(src);
    try {await db.commit(0,[{put:{id:"base",status:"kept"}}]);} finally {await db.close();}
    await compactJournal(src,dst);
    const prefix=await readFile(dst);
    const step=8+48;
    const setupEnd=step+40+prefix.readUInt32BE(step);
    const brokenRevision=Buffer.from(prefix); brokenRevision[15]^=1;
    const brokenFrame=Buffer.from(prefix); brokenFrame[brokenFrame.length-1]^=1;
    for(const data of [prefix.subarray(0,8),prefix.subarray(0,step-1),prefix.subarray(0,setupEnd),prefix.subarray(0,-1),brokenRevision,brokenFrame]){
        await writeFile(copy,data);
        await assert.rejects(openJournal(copy),/checkpoint|checksum/);
        assert.deepEqual(await readFile(copy),data);
        const absent=join(dir,"must-not-publish.vj");
        await assert.rejects(compactJournal(copy,absent));
        await nobody(absent);
    }

    db=await openJournal(dst);
    try {await db.commit(1,[{put:{id:"tail",status:"kept"}}]);} finally {await db.close();}
    const tail=(await readFile(dst)).subarray(prefix.length);
    await writeFile(copy,prefix);
    await appendFile(copy,tail.subarray(0,-1));
    await assert.rejects(verifyJournal(copy),/incomplete backup/);
    db=await openJournal(copy);
    try{
        assert.equal(db.startup.recoveredTailBytes,tail.length-1);
        assert.deepEqual(await db.get("base"),{record:{id:"base",status:"kept"},revision:1});
        assert.equal((await db.get("tail")).record,null);
    } finally{await db.close();}
    assert.deepEqual(await readFile(copy),prefix);
    tail[tail.length-1]^=1;
    await appendFile(copy,tail);
    const corrupt=await readFile(copy);
    await assert.rejects(openJournal(copy),/checksum/);
    assert.deepEqual(await readFile(copy),corrupt);
}));

test("empty checkpoints retain revision and an acknowledged native batch survives SIGKILL",()=>fixture(async dir=>{
    const src=join(dir,"source.vj"), fresh=join(dir,"fresh.vj"), dst=join(dir,"checkpoint.vj");
    await createJournal(src,schema);
    assert.equal((await compactJournal(src,fresh)).revision,0);
    assert.deepEqual(await verifyJournal(fresh),{revision:0,records:0});
    const db=await openJournal(src);
    try {
        await db.commit(0,[{put:{id:"gone"}}]);
        await db.commit(1,[{delete:"gone"}]);
    } finally {await db.close();}
    assert.deepEqual(await verifyJournal(src),{revision:2,records:0});
    await compactJournal(src,dst);
    const proc=spawn(resolve(process.env.VINDB_BINARY ?? "bin/vindb"),["journal-serve",dst],{stdio:["pipe","pipe","pipe"]});
    const done=once(proc,"close");
    const stream=createInterface({input:proc.stdout});
    const iter=stream[Symbol.asyncIterator]();
    try {
        assert.equal(JSON.parse((await iter.next()).value!).revision,2);
        proc.stdin.write(JSON.stringify({op:"commit",expectedRevision:2,changes:[{put:{id:"a"}},{put:{id:"b"}}]})+"\n");
        assert.deepEqual(JSON.parse((await iter.next()).value!),{revision:3});
    } finally {
        proc.kill("SIGKILL");
        await done;
        stream.close();
    }
    assert.deepEqual(await verifyJournal(dst),{revision:3,records:2});
}));
