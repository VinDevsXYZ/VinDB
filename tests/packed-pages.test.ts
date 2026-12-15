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
        assert.throws(() => x.findMany([...Array(31).fill(0), 4199], {strategy:"index"}), /page .*checksum/);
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
            assert.deepEqual(r.findMany(keys),keys.map(id=>records.find(doc=>doc.id===id)??null));
            const found=r.findMany(keys, {strategy:"index"});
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

function dictionaryRanges(data: Buffer) {
    const size = data.readUInt32LE(8), pageSize = 8192;
    const root = 16 + Math.ceil(size / pageSize) * 32 + data.readUInt32LE(12) * 4;
    const body = root + 32;
    const count = data.readUInt32LE(body + 4);
    const ranges: {prefix:number; start:number; size:number}[] = [];
    let cursor = body + 8;
    for (let i = 0; i < count; i++) {
        const size = data.readUInt32LE(cursor);
        ranges.push({prefix: cursor, start: cursor + 4, size});
        cursor += 4 + size;
    }
    return {root, body, pageSize, ranges};
}
test("P2: deferred dictionary values cross verified pages, keep their own copies and preserve the row cursor", () => fixture(async (source, file) => {
    const records = Array.from({length: 640}, (_, i) => ({
        id: i, data: {list: [`item-${i % 320}`, {label: "صوت" + "a".repeat(240)}]}, zAfter: i + 1,
    }));
    await writeFile(source, await formatVDONCatalog([{collection: "Items", idField: "id", records}]));
    await packPagedVDON(source, file);
    const b = await readFile(file);
    const {body, ranges, pageSize} = dictionaryRanges(b);
    assert.equal(ranges.length, 320);
    assert.ok(ranges.some(a => Math.floor((a.start - body) / pageSize) !==
        Math.floor((a.start - body + a.size - 1) / pageSize)));
    const db = openPagedSync(file);
    try {
        const items = db.collection("Items");
        const [a,b] = items.findMany([319,639]);
        assert.deepEqual([a,b], [records[319], records[639]]);
        (a!.data as {list: string[]}).list[0] = "mutated";
        assert.deepEqual(b,records[639]);
        for (const row of records) assert.deepEqual(items.findUnique(row.id), row);
        assert.deepEqual(db.export()[0].records, records);
    } finally { db.close(); }
}));

test("P2: a malformed shared value never decodes or affects another row; malformed bounds still fail at open", () => fixture(async (source, file) => {
    const records = [1,2,3,4].map(id => ({
        id, data: {label: id < 3 ? "broken-entry" : "other-entry"}, zAfter: true,
    }));
    await writeFile(source, await formatVDONCatalog([{collection: "Items", idField: "id", records}]));
    await packPagedVDON(source, file);
    const valid = await readFile(file), {body, root, ranges, pageSize} = dictionaryRanges(valid);
    const a = ranges.find(r => valid.subarray(r.start, r.start + r.size).includes("broken-entry"))!;
    assert.ok(a);
    const damaged = Buffer.from(valid);
    damaged[a.start] = 9; // nested reference where only an inline value is valid
    await writeFile(file, damaged);
    assert.throws(() => openPagedSync(file), /page .*checksum mismatch/);

    // Compare checksum and structural validation using a deliberately sealed
    // malformed local fixture; compiler output cannot contain these structures.
    function reseal(b: Buffer) {
        for (let i = body, p = 16; i < b.length; i += pageSize, p += 32) {
            hash("sha256", b.subarray(i, i + pageSize), "buffer").copy(b, p);
        }
        hash("sha256", b.subarray(0,root), "buffer").copy(b, root);
    }
    reseal(damaged);
    await writeFile(file, damaged);
    const db = openPagedSync(file);
    try {
        const items = db.collection("Items");
        assert.deepEqual(items.findUnique(4),records[3]);
        assert.throws(() => items.findUnique(1), /nested dictionary reference/);
        assert.throws(() => items.findUnique(2), /nested dictionary reference/);
        assert.deepEqual(items.findUnique(3),records[2]);
        assert.throws(() => db.export(), /nested dictionary reference/);
    } finally { db.close(); }
    await assert.rejects(openPacked(file), /nested dictionary reference/);
    await assert.rejects(verifyPacked(file), /invalid packed dictionary entry/);

    for (const length of [0,1025]) {
        const badLength = Buffer.from(valid);
        badLength.writeUInt32LE(length, a.prefix);
        reseal(badLength);
        await writeFile(file, badLength);
        assert.throws(() => openPagedSync(file), /truncated dictionary|exceeds limit/);
    }
}));

test("P2 boot read-ahead coalesces physical reads but never retains unverified payload pages", () => fixture(async (source, file) => {
    const records = Array.from({length: 6400}, (_,i) => ({
        id: i, label: "shared-" + (i%3200) + "-" + "z".repeat(46),
    }));
    const catalog=[{collection:"Boot",idField:"id",records}];
    await writeFile(source, await formatVDONCatalog(catalog));
    await packPagedVDON(source,file);
    const good = await readFile(file);
    const normal = openPagedSync(file), pre = openPagedSync(file,{dictionaryReadAhead:true});
    try {
        const regular = normal.readStats(), ahead = pre.readStats();
        assert.equal(ahead.verifiedPages,regular.verifiedPages);
        assert(ahead.readCalls < regular.readCalls);
        assert(ahead.bytesRead <= regular.bytesRead + 7*8192);
        // The dictionary window fetched these bytes speculatively, but the
        // first full export must use and verify the current physical page.
        const position = regular.bytesRead + 7;
        assert(position < ahead.bytesRead && position < good.length);
        const writer = await open(file,"r+");
        try { await writer.write(Buffer.from([good[position] ^ 1]),0,1,position); } finally { await writer.close(); }
        assert.throws(()=>pre.export(),/page .*checksum/);
        assert.throws(()=>normal.export(),/page .*checksum/);
    } finally { normal.close();pre.close(); }
    await writeFile(file, good);
    const db = openPagedSync(file,{dictionaryReadAhead:true});
    try {
        assert.deepEqual(db.collection("Boot").findMany([3201,1,1,"1",6399]),[records[3201],records[1],records[1],null,records[6399]]);
        assert.deepEqual(db.export(),catalog);
    } finally { db.close(); }
}));

test("P2: independent index views preserve Unicode, number types, and exact batch ordering", () => fixture(async (source, file) => {
    const keys = ["𐐷-key", "مرحبا", "naïve", "é", "e\u0301", "\ufffd", "42", 42, -42, Number.MAX_SAFE_INTEGER];
    const records = keys.map((id,i)=>({id, memo:{x:[i,"kept"]}}));
    await writeFile(source, await formatVDONCatalog([{collection:"Items",idField:"id",records}]));
    await packPagedVDON(source,file);
    const db=openPagedSync(file);
    try {
        const table=db.collection("Items");
        const original=[...keys, ...keys.toReversed(), "absent", -Number.MAX_SAFE_INTEGER];
        const expected=original.map(key=>records.find(row=>row.id===key)??null);
        for (const strategy of ["input","index"] as const) {
            const rows=table.findMany(original,{strategy});
            assert.deepEqual(rows,expected);
            (rows[0]!.memo as typeof records[0]["memo"]).x[1]="mutated";
            assert.deepEqual(rows[19],records[0]);
            assert.equal(table.findUnique("42")!.id,"42");
            assert.equal(table.findUnique(42)!.id,42);
        }
        assert.deepEqual(db.export()[0].records,records);
    } finally { db.close(); }
}));
