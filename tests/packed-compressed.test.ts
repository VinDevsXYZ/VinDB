import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compressPagedVDON, expandPagedVDON, formatVDONCatalog, openPacked, openPackedBytes, openPagedSync, packPagedVDON, verifyPacked } from "../src/api.ts";

const rows = Array.from({length:3000}, (_,i) => ({
    slot:"asset-"+i, name:"Asset "+i, metadata:{path:"stages/demo/asset/"+(i%10), tags:["test", "demo"]},
    mask:i%3===0 ? [1,2,3] : null, ...(i%4===0 ? {optional:"x"} : {}),
}));
test("VINDBP3 retains random access, integrity and exact P2 restoration", async () => {
    const root = await mkdtemp(join(tmpdir(),"vindb-p3-test-"));
    const path = (base:string) => join(root,base);
    try {
        await writeFile(path("source.vdon"),await formatVDONCatalog([{collection:"Catalog",idField:"slot",records:rows}]));
        await packPagedVDON(path("source.vdon"),path("source.vindb"));
        await compressPagedVDON(path("source.vindb"),path("compressed.vindb"));
        await compressPagedVDON(path("source.vindb"),path("repeated.vindb"));
        const [p2,p3,repeated] = await Promise.all(["source.vindb","compressed.vindb","repeated.vindb"].map(file => readFile(path(file))));
        assert.equal(p3.toString("ascii",0,8),"VINDBP3\n");
        assert.ok(p3.length<p2.length);
        assert.deepEqual(p3,repeated);
        assert.equal((await verifyPacked(path("compressed.vindb"))).records,rows.length);
        await expandPagedVDON(path("compressed.vindb"),path("expanded.vindb"));
        assert.deepEqual(await readFile(path("expanded.vindb")),p2);
        await assert.rejects(compressPagedVDON(path("source.vindb"),path("compressed.vindb")));
        assert.deepEqual(await readFile(path("compressed.vindb")),p3);
        const p2Sparse = openPagedSync(path("source.vindb"));
        const p3Sparse = openPagedSync(path("compressed.vindb"));
        const p3Full = await openPacked(path("compressed.vindb"));
        try {
            const tables = [p2Sparse,p3Sparse,p3Full].map(db => db.collection("Catalog"));
            for(const table of tables) assert.deepEqual(table.findUnique(rows[0].slot),rows[0]);
            assert.ok(p3Sparse.readStats().verifiedPages<p3Sparse.readStats().totalPages);
            assert.ok(p3Sparse.readStats().bytesRead<p2Sparse.readStats().bytesRead);
            for (let i=0;i<rows.length;i++) {
                const row=rows[(i*911)%rows.length];
                for (const table of tables) assert.deepEqual(table.findUnique(row.slot),row);
            }
            for (const table of tables) assert.equal(table.findUnique("missing"),null);
        } finally { p2Sparse.close();p3Sparse.close();p3Full.close(); }
        // Recompute the manifest digest to ensure invalid, but correctly
        // hashed page-directory entries fail independent structural checks.
        const pages = Math.ceil(p3.readUInt32LE(8)/8192), dir=16+32*pages;
        const rootAt=dir+pages*4+4*p3.readUInt32LE(12), payloadAt=rootAt+32;
        const badBounds=Buffer.from(p3);
        badBounds.writeUInt32LE(0,dir);
        createHash("sha256").update(badBounds.subarray(0,rootAt)).digest().copy(badBounds,rootAt);
        const badManifest=Buffer.from(p3); badManifest[16] ^= 0xff;
        const badPage=Buffer.from(p3); badPage[payloadAt] ^= 0xff;
        for(const [name,data] of [
            ["bounds",badBounds],["manifest",badManifest],["page",badPage],
            ["trailer",Buffer.concat([p3,Buffer.of(1)])],["cut",p3.subarray(0,-1)],
        ] as const) {
            await writeFile(path(name),data);
            assert.throws(() => openPackedBytes(data), /Invalid packed VinDB/);
            await assert.rejects(verifyPacked(path(name)));
            await assert.rejects(expandPagedVDON(path(name),path(name+".restored")));
            await assert.rejects(readFile(path(name+".restored")), {code:"ENOENT"});
            assert.throws(() => {
                const db=openPagedSync(path(name));
                try { db.collection("Catalog").findUnique(rows[0].slot); }
                finally { db.close(); }
            }, /Invalid packed VinDB/);
        }
    } finally { await rm(root,{recursive:true,force:true}); }
});
