import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    protectFile, protectJournal, checkProtected, recoverFile,
    createJournal, openJournal, verifyJournal, parseVDONCatalog, type ProtectionReport,
} from "../src/api.ts";

const CLI = (...args: string[]): ProtectionReport =>
    JSON.parse(execFileSync(process.execPath, ["src/cli.ts",...args], {encoding:"utf8"}));
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const fixture = async (work:(dir:string)=>Promise<void>) => {
    const dir = await mkdtemp(join(tmpdir(),"vindb-protect-"));
    try { await work(dir); } finally { await rm(dir,{recursive:true,force:true}); }
};
// VDR1 layout assertions are independent of the Go reader.
const manifest = 81;
const prefix = 44;
const offset = (p:ProtectionReport, id:number) =>
    manifest + (p.parityChunks+id)*(prefix+p.chunkBytes)+prefix;
const sample = Buffer.from(Array.from({length: 18*4096+33}, (_,i) => (i*7+Math.floor(i/4096)*11)%251));
const paths = (dir:string) => ({
    src:join(dir,"src"), archive:join(dir,"archive.vdr"), damaged:join(dir,"damaged.vdr"), restored:join(dir,"restored"),
});

test("CLI: VDON footnotes, missing keyword bytes and real deletions recover exactly without the source",()=>fixture(async dir=>{
    const {src,archive,damaged,restored}=paths(dir);
    const text = Buffer.from("^2 = {'name': 'Studio canvas', 'price': 100}\n\nItems(id):\n  -\n    id: 4\n    item: ^2_delta({'price': 80})\n");
    await writeFile(src,text);
    const report=CLI("protect",src,archive);
    assert.equal(report.kind,"bytes");assert.equal(report.sha256,sha(text));
    const b=await readFile(archive);
    const start=offset(report,0);
    const trimmed=Buffer.concat([b.subarray(0,start+4),b.subarray(start+13)]);
    await writeFile(damaged,trimmed);
    await rm(src);await rm(archive);
    const diagnosis=CLI("check-protected",damaged);
    assert.deepEqual(diagnosis.recoveredChunks,[0]);assert.equal(diagnosis.validManifests,2);
    assert.deepEqual(CLI("recover",damaged,restored),diagnosis);
    const recovered = await readFile(restored);
    assert.deepEqual(recovered,text);
    assert.equal((await parseVDONCatalog(recovered.toString()))[0].records[0].id,4);
    assert.deepEqual(await readFile(damaged),trimmed);
}));

test("resynchronizes across lost spans in different stripes, even with a damaged leading manifest",()=>fixture(async dir=>{
    const {src,archive,damaged,restored}=paths(dir);
    await writeFile(src,sample);
    const p=await protectFile(src,archive);
    assert.equal(p.dataChunks,19);assert.equal(p.parityChunks,3);
    const pristine=await readFile(archive);
    const b=Buffer.from(pristine);
    b[5]^=1;
    b[offset(p,1)+100]^=1;
    // First a full missing frame, then a true partial deletion in a later stripe.
    const erased=Buffer.concat([
        b.subarray(0,offset(p,0)-prefix),
        b.subarray(offset(p,1)-prefix,offset(p,2)+8),
        b.subarray(offset(p,2)+373),
    ]);
    await writeFile(damaged,erased);
    const diag=await checkProtected(damaged);
    assert.equal(diag.validManifests,1);assert.deepEqual(diag.recoveredChunks,[0,1,2]);
    assert.deepEqual(await recoverFile(damaged,restored),diag);
    assert.deepEqual(await readFile(restored),sample);
    assert.deepEqual(await readFile(src),sample);
    assert.deepEqual(await readFile(damaged),erased);
    assert.deepEqual(await readFile(archive),pristine);
    await assert.rejects(recoverFile(damaged,src),/exists/i);
    await assert.rejects(protectFile(src,archive),/exists/i);
    assert.deepEqual(await readFile(src),sample);
    assert.deepEqual(await readFile(archive),pristine);
}));

test("parity tolerates a truncated tail or missing parity when all associated data survives",()=>fixture(async dir=>{
    const {src,archive,damaged,restored}=paths(dir);
    await writeFile(src,sample);const p=await protectFile(src,archive);
    const raw=await readFile(archive);
    const truncated=raw.subarray(0,offset(p,17)+1);
    await writeFile(damaged,truncated);
    const report=await recoverFile(damaged,restored);
    assert.equal(report.validManifests,1);
    assert.deepEqual(report.recoveredChunks.sort((a,b)=>a-b),[17,18]);
    assert.deepEqual(await readFile(restored),sample);
    raw[manifest+prefix]^=1;
    await writeFile(damaged,raw);
    const dry=await checkProtected(damaged);
    assert.deepEqual(dry.recoveredChunks,[]);assert.deepEqual(dry.missingParity,[0]);
}));

test("multiple losses per stripe and ambiguous metadata fail closed and never publish partial output",()=>fixture(async dir=>{
    const {src,archive,damaged,restored}=paths(dir);
    await writeFile(src,sample);const p=await protectFile(src,archive);
    const b=await readFile(archive);
    const expectFailure=async(bytes:Buffer, reason:RegExp)=>{
        await writeFile(damaged,bytes);
        const initial=await readdir(dir);
        await assert.rejects(checkProtected(damaged),reason);
        await assert.rejects(recoverFile(damaged,restored),reason);
        assert.deepEqual(await readdir(dir),initial);
        assert.deepEqual(await readFile(damaged),bytes);
    };
    const two=Buffer.from(b);
    two[offset(p,0)]^=1;two[offset(p,p.parityChunks)]^=1;
    await expectFailure(two,/unrecoverable stripe 0/);
    const pair=Buffer.from(b);
    pair[offset(p,0)]^=1;pair[manifest+prefix]^=1;
    await expectFailure(pair,/unrecoverable stripe 0/);
    const meta=Buffer.from(b);
    meta[0]^=1;meta[meta.length-1]^=1;
    await expectFailure(meta,/both VDR1 manifests/);
    const other=join(dir,"other.vdr");
    await writeFile(src,Buffer.from("another valid source"));await protectFile(src,other);
    await expectFailure(Buffer.concat([b.subarray(0,-manifest),(await readFile(other)).subarray(-manifest)]),/conflicting/);
    const first=b.subarray(manifest,manifest+prefix+p.chunkBytes);
    await expectFailure(Buffer.concat([b.subarray(0,manifest),first,b.subarray(manifest)]),/duplicate frame/);
}));

test("journal protection rejects active and corrupted sources; recovered backup replays the exact revision",()=>fixture(async dir=>{
    const {src,archive,damaged,restored}=paths(dir);
    const backup=join(dir,"backup.vj");
    await createJournal(src,{collection:"Items",idField:"id",indexes:["rarity"]});
    const db=await openJournal(src);
    try{
        await db.commit(0,[{put:{id:1,rarity:"rare",name:"x".repeat(29000)}},{put:{id:2,rarity:"common"}}]);
        await assert.rejects(protectJournal(src,archive),/lock source/);
        await db.backup(backup);
        await db.commit(1,[{delete:1}]);
    }finally{await db.close();}
    const data=await readFile(backup);
    const invalid=join(dir,"bad.vj");
    await writeFile(invalid,data.subarray(0,-1));
    await assert.rejects(protectJournal(invalid,archive),/incomplete backup/);
    const p=CLI("protect-journal",backup,archive);
    assert.equal(p.kind,"journal");
    const b=await readFile(archive);b[offset(p,0)]^=1;
    await writeFile(damaged,b);
    assert.deepEqual((await recoverFile(damaged,restored)).recoveredChunks,[0]);
    assert.deepEqual(await verifyJournal(restored),{records:2,revision:1});
    assert.deepEqual(await readFile(restored),data);
    assert.deepEqual(await verifyJournal(src),{records:1,revision:2});
}));

test("CLI: for ___ = da__ recovers for data = data using only its protected archive",()=>fixture(async dir=>{
    const {src,archive,damaged,restored}=paths(dir);
    const original = Buffer.from("for data = data");
    const damagedText = Buffer.from("for ___ = da__");
    await writeFile(src,original);
    const p=CLI("protect",src,archive);
    const data=await readFile(archive);
    const at=offset(p,0);
    assert.deepEqual(data.subarray(at,at+original.length),original);
    await writeFile(damaged,Buffer.concat([data.subarray(0,at),damagedText,data.subarray(at+original.length)]));
    await rm(src);await rm(archive);
    const report=CLI("recover",damaged,restored);
    assert.deepEqual(report.recoveredChunks,[0]);
    assert.equal(report.sha256,sha(original));
    assert.deepEqual(await readFile(restored),original);
}));
