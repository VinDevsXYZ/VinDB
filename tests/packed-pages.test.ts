import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, open, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "node:crypto";
import { packVDON, packPagedVDON, openPagedSync, openPacked, openPackedBytes,
    verifyPacked, unpackVDON, parseVDONCatalog, formatVDONCatalog } from "../src/api.ts";

async function fixture(fn: (source: string, file: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), "vindb-paged-"));
    try { await fn(join(dir, "input.vdon"), join(dir, "catalog.vindb")); }
    finally { await rm(dir, {recursive: true, force: true}); }
}
test("P2: sparse, full, bytes and Go readers agree across pages, anchors, types and collections", () => fixture(async (source, file) => {
    const records = Array.from({length: 2051}, (_, i) => ({
        id: i % 2 ? i : String(i),
        name: i === 100 ? "𐐷".repeat(8400) : "asset-" + i,
        common: {hello: ["tag", "مرحبا", true, null, 10]},
    }));
    const catalog = [{collection: "Assets", idField: "id", records},
        {collection: "Empty", idField: "id", records: []},
        {collection: "More", idField: "key", records: [{key: "id89533"}, {key: "id488899"}]}];
    await writeFile(source, await formatVDONCatalog(catalog));
    await packPagedVDON(source, file);
    await assert.rejects(packPagedVDON(source, file), /file exists/);
    const data = await readFile(file);
    assert.equal(data.toString("latin1", 0, 8), "VINDBP2\n");
    assert.deepEqual(await verifyPacked(file), {collections: 3, records: records.length + 2, bytes: data.length});
    await unpackVDON(file, source + ".restored");
    assert.deepEqual(await parseVDONCatalog(await readFile(source + ".restored", "utf8")), catalog);
    const sparse = openPagedSync(file);
    assert.ok(sparse.readStats().bytesRead < data.length);
    for (const db of [sparse, await openPacked(file), openPackedBytes(data)]) {
        try {
            const assets = db.collection("Assets");
            for (const row of records) assert.deepEqual(assets.findUnique(row.id), row);
            assert.deepEqual(assets.findMany(["0", 0, 1, "1"]), [records[0], null, records[1], null]);
            assert.equal(db.collection("Empty").findUnique(1), null);
            assert.deepEqual(db.collection("More").findMany(["id89533", "id488899"]), catalog[2].records);
            (assets.findUnique(1)!.common as {hello:string[]}).hello[0] = "changed";
            assert.deepEqual(db.export(), catalog);
        } finally { db.close(); db.close(); }
        assert.throws(() => db.collection("Assets"), /closed/);
    }
    assert.equal(sparse.readStats().bytesRead, data.length);
    await packVDON(source, file + ".p1");
    assert.throws(() => openPagedSync(file + ".p1"), /VINDBP2/);
}));

test("P2: pin file and verified pages, reject later damage on first access; eager reads reject at open", () => fixture(async (source, file) => {
    await writeFile(source, "X(id):\n" + Array.from({length: 4200}, (_,i) => "  -\n    id: " + i + "\n    memo: 'note-" + i + "'\n").join(""));
    await packPagedVDON(source, file);
    const b = await readFile(file);
    const db = openPagedSync(file), x = db.collection("X");
    try {
        assert.equal(x.findUnique(0)?.memo, "note-0");
        const initial = db.readStats();
        assert.ok(initial.verifiedPages < initial.totalPages);
        await rename(file, file + ".old");
        await writeFile(file, b);
        const writer = await open(file + ".old", "r+");
        try {
            for (const pos of [b.indexOf("note-0"), b.lastIndexOf("note-4199")]) {
                assert.ok(pos > 0);
                await writer.write(Buffer.from([b[pos] ^ 1]), 0, 1, pos);
            }
        } finally { await writer.close(); }
        assert.equal(x.findUnique(0)?.memo, "note-0");
        assert.deepEqual(db.readStats(), initial);
        assert.throws(() => x.findMany([...Array(31).fill(0), 4199]), /page .*checksum/);
        assert.throws(() => x.findUnique(4199), /page .*checksum/);
        assert.throws(() => db.export(), /page .*checksum/);
        await assert.rejects(openPacked(file + ".old"), /page .*checksum/);
        await assert.rejects(verifyPacked(file + ".old"), /checksum/);
        assert.throws(() => openPackedBytes(corruptTail(b)), /page .*checksum/);
    } finally { db.close(); }
    function corruptTail(data: Buffer) {
        const v = Buffer.from(data);
        v[v.length - 1] ^= 1;
        return v;
    }
    assert.throws(() => x.findUnique(0), /closed/);
}));

test("P2: reject broken headers, truncated files, index pages and re-sealed invalid lengths", () => fixture(async (source, file) => {
    await writeFile(source, "X(id):\n  -\n    id: 1\n");
    await packPagedVDON(source, file);
    const b = await readFile(file);
    // 16 header + 32 page hash + 4 index boundary + 32 root.
    const body = 84;
    for (const at of [0,8,12,16,48,52,body,body + 31,b.length-1]) {
        const broken = Buffer.from(b);
        broken[at] ^= 1;
        await writeFile(file, broken);
        assert.throws(() => openPagedSync(file), /packed VinDB/);
        await assert.rejects(openPacked(file), /packed VinDB/);
        await assert.rejects(verifyPacked(file));
    }
    await writeFile(file, b.subarray(0,-1));
    assert.throws(() => openPagedSync(file), /manifest size/);
    for (const at of [48, body + 35, body + 39]) {
        const broken = Buffer.from(b);
        broken[at] = 255;
        hash("sha256", broken.subarray(body), "buffer").copy(broken, 16);
        hash("sha256", broken.subarray(0,52), "buffer").copy(broken,52);
        await writeFile(file, broken);
        const db = openPagedSync(file);
        try { assert.throws(() => db.export(), /packed VinDB/); }
        finally { db.close(); }
        await assert.rejects(openPacked(file), /packed VinDB/);
        await assert.rejects(verifyPacked(file));
    }
}));

test("P2: cached index blocks preserve exact colliding IDs across a block boundary", () => fixture(async (source, file) => {
    // These distinct IDs have exactly the same FNV fingerprint.
    const left = "id89533", right = "id488899", hashAt = 2152951883;
    const fp = (id:string) => {
        let h=2166136261;
        for(const byte of Buffer.from("s:"+id)) h=Math.imul(h^byte,16777619);
        return h>>>0;
    };
    assert.equal(fp(left),hashAt);
    assert.equal(fp(right),hashAt);
    const before:string[]=[], after:string[]=[];
    for(let i=0;before.length<255 || after.length<255;i++){
        const id=`filler-${i}`, h=fp(id);
        if(h<hashAt && before.length<255)before.push(id);
        if(h>hashAt && after.length<255)after.push(id);
    }
    const ids=[...before,left,right,...after];
    const records=ids.map((id,i)=>({id, payload:{name:id, rank:i}}));
    await writeFile(source,await formatVDONCatalog([{collection:"Items",idField:"id",records}]));
    await packPagedVDON(source,file);
    const db=openPagedSync(file), r=db.collection("Items");
    try{
        for(let pass=0;pass<3;pass++){
            assert.deepEqual(r.findMany([right,left,"absent",right]),[records[256],records[255],null,records[256]]);
            const keys=[right,...after.slice(0,23),left,"absent",right,...before.slice(0,8)];
            const found=r.findMany(keys);
            assert.deepEqual(found,keys.map(id=>records.find(doc=>doc.id===id)??null));
            (found[0]!.payload as {name:string}).name="batch mutation";
            assert.deepEqual(found[26],records[256]);
            assert.deepEqual(r.findUnique(right),records[256]);
            for(const doc of records)assert.deepEqual(r.findUnique(doc.id),doc);
            const returned=r.findUnique(right)!;
            (returned.payload as {name:string}).name="changed";
            assert.deepEqual(r.findUnique(right),records[256]);
        }
        assert.deepEqual(db.export()[0].records,records);
    }finally{db.close();}
}));
