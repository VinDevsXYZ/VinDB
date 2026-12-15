import { hash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { openPagedSync, openPackedBytes, formatVDONCatalog, packPagedVDON, packIndexedVDON, verifyPacked, unpackVDON, parseVDONCatalog } from "../src/api.ts";
import { withJumpTable } from "./helpers/packed-jump-fixture.ts";

test("authenticated dictionary jump proof uses no dictionary scan on open and fails closed on damage", async()=>{
    const dir=await mkdtemp(join(tmpdir(),"jump-"));
    const text=join(dir,"fixture"),p2=join(dir,"p2"),p4=join(dir,"p4");
    const records=Array.from({length:2100},(_,i)=>({id:i,a:("x".repeat(130))+(i%700),tag:i}));
    const input=[{collection:"A",idField:"id",records}];
    try{
        await writeFile(text,await formatVDONCatalog(input));
        await packPagedVDON(text,p2);
        const data=withJumpTable(await readFile(p2));
        await packIndexedVDON(text,p4);
        assert.deepEqual(await readFile(p4),data);
        assert.deepEqual(await verifyPacked(p4),{collections:1,records:2100,bytes:data.length});
        await assert.rejects(packIndexedVDON(text,p4),/file exists/);
        await unpackVDON(p4,text+".roundtrip");
        assert.deepEqual(await parseVDONCatalog(await readFile(text+".roundtrip","utf8")),input);
        const old=openPagedSync(p2), db=openPagedSync(p4);
        try{
            assert.ok(db.readStats().verifiedPages<old.readStats().verifiedPages);
            for (const r of records)assert.deepEqual(db.collection("A").findUnique(r.id),r);
            assert.deepEqual(db.export(),input);
        }finally {db.close();old.close();}
        assert.deepEqual(openPackedBytes(data).export(),input);
        const pages=Math.ceil(data.readUInt32LE(8)/8192);
        const jumps=24+pages*32+data.readUInt32LE(12)*4;
        const root=jumps+Math.ceil(data.readUInt32LE(16)/64)*4;
        // Detect corrupted metadata at open, and also reject invalid bounds
        // even if the fixture re-seals the bad metadata.
        const bad=Buffer.from(data);
        bad[jumps]^=1;
        await writeFile(p4,bad);
        assert.throws(()=>openPagedSync(p4),/manifest checksum/);
        hash("sha256",bad.subarray(0,root),"buffer").copy(bad,root);
        await writeFile(p4,bad);
        assert.throws(()=>openPagedSync(p4),/bad dictionary jump/);
        // Move a boundary to an adjacent byte. The numbers are plausible at
        // open, but neither eager verification nor a sparse export may use it.
        const shifted=Buffer.from(data);
        shifted.writeUInt32LE(shifted.readUInt32LE(jumps+4)+1,jumps+4);
        hash("sha256",shifted.subarray(0,root),"buffer").copy(shifted,root);
        assert.throws(()=>openPackedBytes(shifted),/invalid dictionary jump address/);
        await writeFile(p4,shifted);
        await assert.rejects(verifyPacked(p4),/dictionary jump .* does not match body/);
        const badWindow=openPagedSync(p4);
        try{assert.throws(()=>badWindow.export(),/jump bytes/);}finally{badWindow.close();}
        // Damage a dictionary-only page unused at open. A full export must
        // still verify that page rather than trusting the authenticated jump.
        const damaged=Buffer.from(data);
        damaged[root+32+8192*2+50]^=1;
        await writeFile(p4,damaged);
        await assert.rejects(verifyPacked(p4),/page 2 checksum/);
        const lazy=openPagedSync(p4);
        try{assert.throws(()=>lazy.export(),/page 2 checksum/);}finally{lazy.close();}
    }finally{await rm(dir,{recursive:true,force:true});}
});
