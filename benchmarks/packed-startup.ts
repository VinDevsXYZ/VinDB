// Compare fresh handles and warmed materialized lookups in the same Node
// process. All databases are generated here, and only in this private temp dir.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { formatVDONCatalog, openPacked, openPagedSync, packVDON, packPagedVDON, verifyPacked } from "../src/api.ts";

const count = 54888, trials = 600, warmRounds = 5;
const ids = Array.from({length: 2400}, (_, i) => i * 137 % count);
const root = await mkdtemp(join(tmpdir(), "vindb-startup-"));
const [text, p1, p2, sqlite, typed] = ["catalog.vdon", "full.vindb", "paged.vindb", "docs.sqlite", "typed.sqlite"].map(s => join(root, s));
const rows = Array.from({length: count}, (_, i) => ({
    id: `asset-${i}`, name: `Asset ${i}`,
    metadata: {kind: ["material", "mesh", "audio"][i%3], license: "synthetic fixture only", tags: ["catalog","demo"], version: 1},
    published: i%5!==0, price: i%11===0 ? null : i%2000,
}));
const collection = "GameCatalog";
const input = {collection, idField: "id", records: rows};

function stats(values: number[]) {
    const sorted = [...values].sort((a,b) => a-b);
    return Object.fromEntries([50,95,99].map(p => [`p${p}`, Number(sorted[Math.ceil(p*sorted.length/100)-1].toFixed(3))]));
}
function sqlHandle(path: string) {
    const db = new DatabaseSync(path, {readOnly: true});
    const query = db.prepare(path === sqlite ? "SELECT doc FROM catalog WHERE id=?" : "SELECT * FROM catalog WHERE id=?");
    return {
        get(id: string) {
            const item = query.get(id);
            if (!item) return null;
            return path === sqlite ? JSON.parse(String(item.doc)) : {
                id: item.id, name: item.name, metadata: JSON.parse(String(item.metadata)),
                published: item.published === 1, price: item.price,
            };
        },
        close() { db.close(); },
    };
}
function snapshot(db: Awaited<ReturnType<typeof openPacked>>) {
    const table = db.collection(collection);
    return { get: table.findUnique, close: db.close };
}
try {
    await writeFile(text, await formatVDONCatalog([input]));
    await packVDON(text, p1);
    await packPagedVDON(text, p2);
    for (const path of [p1, p2]) assert.equal((await verifyPacked(path)).records, count);
    let sqliteVersion;
    for (const path of [sqlite, typed]) {
        const builder = new DatabaseSync(path);
        try {
            sqliteVersion = builder.prepare("SELECT sqlite_version() AS version").get()?.version;
            const columns = path === sqlite ? "doc TEXT NOT NULL" : "name TEXT, metadata TEXT, published INTEGER, price INTEGER";
            builder.exec(`PRAGMA synchronous=FULL; CREATE TABLE catalog(id TEXT PRIMARY KEY, ${columns}) WITHOUT ROWID; BEGIN`);
            const insert = builder.prepare(path === sqlite ? "INSERT INTO catalog VALUES(?,?)" : "INSERT INTO catalog VALUES(?,?,?,?,?)");
            for (const r of rows) {
                if (path === sqlite) insert.run(r.id, JSON.stringify(r));
                else insert.run(r.id, r.name, JSON.stringify(r.metadata), Number(r.published), r.price);
            }
            builder.exec("COMMIT");
        } finally { builder.close(); }
    }

    const firstReadBytes: number[] = [];
    const paths = {
        p1Eager: async () => snapshot(await openPacked(p1)),
        p2Eager: async () => snapshot(await openPacked(p2)),
        p2Paged: () => {
            const db = openPagedSync(p2);
            return { ...snapshot(db), stats: db.readStats };
        },
        sqliteDocument: () => sqlHandle(sqlite),
        sqliteColumns: () => sqlHandle(typed),
    };
    const methods = Object.entries(paths);
    const samples = () => Object.fromEntries(methods.map(([name]) => [name, [] as number[]]));
    const first = samples(), warmed = samples();
    // Balance order and immediate neighbors. A simple rotation gives each
    // path the same predecessor every time, favoring adjacent SQL opens.
    function permutations<T>(list: T[]): T[][] {
        if (!list.length) return [[]];
        return list.flatMap((v, i) => permutations(list.filter((_, j) => j !== i)).map(rest => [v,...rest]));
    }
    const orders = permutations(methods);
    assert.equal(orders.length, 120);
    for (let round = -120; round < trials; ++round) {
        const expected = rows[ids[(round + 120) * 17 % ids.length]];
        for (const [name, open] of orders[(round + 120) * 53 % orders.length]) {
            const start = performance.now();
            const result = open();
            const reader = result instanceof Promise ? await result : result;
            try {
                const doc = reader.get(expected.id);
                const elapsed = performance.now() - start;
                assert.deepEqual(doc, expected);
                if (round >= 0) {
                    first[name].push(elapsed);
                    if ("stats" in reader && typeof reader.stats === "function") firstReadBytes.push(reader.stats().bytesRead);
                }
            } finally { reader.close(); }
        }
    }
    assert.equal(firstReadBytes.length, trials);
    const readers = await Promise.all(methods.map(async ([name, open]) => [name, await open()] as const));
    try {
        for (const [,reader] of readers) {
            for (const expected of rows) assert.deepEqual(reader.get(expected.id), expected);
            assert.equal(reader.get("absent"), null);
            for (const i of ids) assert.deepEqual(reader.get(rows[i].id), rows[i]);
        }
        for (let round = 0; round < warmRounds; ++round) {
            for (let j = 0; j < readers.length; ++j) {
                const [name, reader] = readers[(round+j) % readers.length];
                for (const i of ids) {
                    const expected = rows[i];
                    const start = performance.now();
                    const doc = reader.get(expected.id);
                    warmed[name].push((performance.now()-start) * 1000);
                    assert.deepEqual(doc, expected);
                }
            }
        }
        const db = openPagedSync(p2);
        const atOpen = db.readStats();
        db.close();
        const summarize = (paths: Record<string,number[]>) => Object.fromEntries(Object.entries(paths).map(([key, values])=>[key, stats(values)]));
        console.log(JSON.stringify({
            host: {platform: platform(), arch: arch(), node: process.version, sqlite: sqliteVersion},
            workload: {documents: count, openTrials: trials, distinctWarmIDs: ids.length, warmLookupsPerMethod: ids.length * warmRounds,
                verifiedEveryID: true, conditions: "Single Node process, synthetic catalog, OS cache not purged. 120 untimed rounds then all 120 orders x5 fresh handles through first materialized hit, excluding close. SQLite prepares a statement each open, WITHOUT ROWID; document or typed columns with nested JSON. Warm timings follow all-ID checks. P2 paged verifies only touched pages; eager modes checksum the whole snapshot and check every index entry."},
            bytes: {vdon: (await stat(text)).size, minifiedJSON: Buffer.byteLength(JSON.stringify(rows)),
                p1: (await stat(p1)).size, p1Index: count * 12, p2: atOpen.snapshotBytes,
                p2Index: count * 8, p2Manifest: atOpen.manifestBytes, p2BytesAtOpen: atOpen.bytesRead, p2BytesThroughFirst: stats(firstReadBytes),
                sqliteDocument: (await stat(sqlite)).size, sqliteColumns: (await stat(typed)).size},
            openAndFirstMs: summarize(first), warmLookupUs: summarize(warmed),
        }, null, 2));
    } finally { for (const [,reader] of readers) reader.close(); }
} finally { await rm(root, {recursive: true, force: true}); }
