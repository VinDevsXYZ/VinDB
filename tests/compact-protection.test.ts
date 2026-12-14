import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkProtected, createJournal, openJournal, protectCompact, protectFile, protectJournalCompact, recoverFile, verifyJournal } from "../src/api.ts";

async function scratch(fn: (dir:string)=>Promise<void>) {
    const dir=await mkdtemp(join(tmpdir(),"vindb-compact-test-"));
    try { await fn(dir); } finally { await rm(dir,{recursive:true,force:true}); }
}

test("compact protected copy is smaller, repairs a true deletion, and restores exact original bytes",()=>scratch(async dir=>{
    const source=join(dir,"original.vdon"), compact=join(dir,"compact.vdr"), raw=join(dir,"raw.vdr"), restored=join(dir,"restored.vdon");
    const original=Buffer.from("Assets(id):\n"+Array.from({length:6000},(_,i)=>"  -\n    id: 'item-"+i+"'\n    metadata: {'kind': 'mesh', 'description': 'shared description across every item'}\n").join(""));
    await writeFile(source,original);
    const baseline=await protectFile(source,raw);
    const made=await protectCompact(source,compact);
    assert.equal(made.codec,"gzip");
    assert.ok(made.archiveBytes<baseline.archiveBytes/5);
    assert.equal(made.bytes,original.byteLength);
    assert.equal(made.sha256,createHash("sha256").update(original).digest("hex"));
    const b=await readFile(compact);
    const offset=81+made.parityChunks*(44+made.chunkBytes)+44;
    await writeFile(compact,Buffer.concat([b.subarray(0,offset+10),b.subarray(offset+13)]));
    await rm(source);
    const diagnosed=await checkProtected(compact);
    assert.deepEqual(diagnosed.recoveredChunks,[0]);
    await recoverFile(compact,restored);
    assert.deepEqual(await readFile(restored),original);
    await assert.rejects(recoverFile(compact,restored),/exist/i);
}));

test("compact choice never expands the final protected copy when compression loses",()=>scratch(async dir=>{
    const file=join(dir,"tiny"),archive=join(dir,"tiny.vdr"),ordinary=join(dir,"ordinary.vdr");
    await writeFile(file,Buffer.from([17,55,133]));
    const normal=await protectFile(file,ordinary);
    const report=await protectCompact(file,archive);
    assert.equal(report.codec,undefined);
    assert.equal(report.archiveBytes,normal.archiveBytes);
    assert.deepEqual(await readFile(archive),await readFile(ordinary));
}));

test("compact journal archives refuse an active writer and recover a verified journal",()=>scratch(async dir=>{
    const source=join(dir,"original.vj"),archive=join(dir,"backup.vdr"),target=join(dir,"restored.vj");
    await createJournal(source,{collection:"Items",idField:"id"});
    const journal=await openJournal(source);
    try {
        const rows=Array.from({length:80},(_,i)=>({put:{id:i,label:"a repeated field value ".repeat(60)}}));
        await journal.commit(0,rows);
        await assert.rejects(protectJournalCompact(source,archive),/lock/);
    } finally { await journal.close(); }
    const protectedJournal=await protectJournalCompact(source,archive);
    assert.equal(protectedJournal.codec,"gzip");
    assert.equal(protectedJournal.kind,"journal");
    assert.equal((await checkProtected(archive)).kind,"journal");
    await recoverFile(archive,target);
    assert.deepEqual(await verifyJournal(target),{revision:1,records:80});
    assert.deepEqual(await readFile(target),await readFile(source));
}));
