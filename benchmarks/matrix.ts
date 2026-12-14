// Run without flags for embedded engines only; see matrix.md for the isolated service job.
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { formatVDONCatalog, openPacked, packVDON, verifyPacked } from "../src/api.ts";
import * as api from "../src/api.ts";

const args = new Set(process.argv.slice(2));
for (const flag of args) assert(["--postgres", "--mongo"].includes(flag), "Expected --postgres and/or --mongo");
const require = createRequire(import.meta.url);
// No host, URI, driver options or credentials are accepted from the environment.
const tag = "matrix_" + randomBytes(12).toString("hex");
const rows = Array.from({length: 54888}, (_, i) => ({
    id: "asset-" + i, name: "Asset " + i,
    metadata: {kind: ["material","mesh","audio"][i%3], license: "synthetic fixture only", tags: ["catalog","demo"], version: 1},
    published: i%5 !== 0, price: i%11 === 0 ? null : i%2000,
}));
const ids = Array.from({length: 2400}, (_, i) => i*137 % rows.length);
const trials = 30, repeats = 5;
const root = await mkdtemp(join(tmpdir(), "vindb-matrix-"));
const paged = join(root, "paged.vindb");
const text = join(root, "catalog.vdon"), packed = join(root, "catalog.vindb"), sqlite = join(root, "catalog.sqlite");
type Reader = { read: (id:string) => unknown; close: () => void | Promise<void> };
type Adapter = { name:string; open: () => Reader | Promise<Reader> };
const engines: Adapter[] = [];
const cleanup: (() => Promise<void>)[] = [];
const versions: Record<string, unknown> = {node: process.version, platform: platform(), arch: arch()};
const storage: Record<string, unknown> = {};
async function addEmbedded() {
    const json = JSON.stringify(rows);
    await writeFile(text, await formatVDONCatalog([{collection:"GameCatalog", idField:"id", records:rows}]));
    await packVDON(text, packed);
    assert.equal((await verifyPacked(packed)).records, rows.length);
    const db = new DatabaseSync(sqlite);
    try {
        versions.sqlite = db.prepare("SELECT sqlite_version() AS v").get()?.v;
        db.exec("CREATE TABLE catalog(id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID; BEGIN");
        const insert = db.prepare("INSERT INTO catalog VALUES(?,?)");
        for (const row of rows) insert.run(row.id, JSON.stringify(row));
        db.exec("COMMIT");
        assert.equal(db.prepare("SELECT count(*) AS n FROM catalog").get()?.n, rows.length);
    } finally { db.close(); }
    const fileBytes: Record<string, number> = {
        minifiedJSON: Buffer.byteLength(json), vdonText: (await stat(text)).size,
        immutablePacked: (await stat(packed)).size,
        sqlite: (await stat(sqlite)).size,
    };
    storage.logicalFileBytes = fileBytes;
    engines.push({name:"packed", async open() {
        const snapshot = await openPacked(packed);
        const table = snapshot.collection("GameCatalog");
        return {read: id => table.findUnique(id), close: () => snapshot.close()};
    }}, {name:"sqlite", open() {
        const conn = new DatabaseSync(sqlite, {readOnly:true});
        const query = conn.prepare("SELECT doc FROM catalog WHERE id=?");
        return {read: id => JSON.parse(String(query.get(id)?.doc)), close: () => conn.close()};
    }});
    if ("packPagedVDON" in api && "openPagedSync" in api) {
        await api.packPagedVDON(text, paged);
        fileBytes.immutablePaged = (await stat(paged)).size;
        engines.push({name:"paged", open() {
            const snapshot = api.openPagedSync(paged);
            const table = snapshot.collection("GameCatalog");
            return {read: id => table.findUnique(id), close: () => snapshot.close()};
        }});
    }
    return createHash("sha256").update(json).digest("hex");
}

async function addPostgres() {
    // Do not inherit ambient libpq settings or read the user's .pgpass.
    for (const k of Object.keys(process.env)) if (k.startsWith("PG")) delete process.env[k];
    const {Client} = require("pg");
    versions.pgDriver = require("pg/package.json").version;
    async function connect() {
        const client = new Client({host:"127.0.0.1", port:35432, user:"vindb", database:"vindb_bench",
            password:"local-matrix-only", ssl:false, connectionTimeoutMillis:5000, statement_timeout:15000});
        try { await client.connect(); return client; }
        catch (e) { await client.end(); throw e; }
    }
    const admin = await connect();
    cleanup.push(() => admin.end());
    versions.postgres = (await admin.query("SHOW server_version")).rows[0].server_version;
    const table = "public." + tag;
    await admin.query("CREATE TABLE " + table + " (id text PRIMARY KEY, doc jsonb NOT NULL)");
    cleanup.push(async () => { await admin.query("DROP TABLE " + table); });
    for (let i=0; i<rows.length; i+=1000) {
        const batch = rows.slice(i,i+1000);
        const result = await admin.query("INSERT INTO " + table + " SELECT doc->>'id', doc FROM jsonb_array_elements($1::jsonb) AS r(doc)", [JSON.stringify(batch)]);
        assert.equal(result.rowCount, batch.length);
    }
    await admin.query("ANALYZE " + table);
    assert.equal(Number((await admin.query("SELECT count(*) AS n FROM " + table)).rows[0].n), rows.length);
    storage.postgresAllocatedRelationBytesIncludingIndexes = Number((await admin.query("SELECT pg_total_relation_size($1::regclass) AS n", [table])).rows[0].n);
    engines.push({name:"postgres", async open() {
        const client = await connect();
        const text = "SELECT doc FROM " + table + " WHERE id=$1";
        return {read: async id => (await client.query({name:"lookup", text, values:[id]})).rows[0]?.doc,
            close: () => client.end()};
    }});
}

async function addMongo() {
    const {MongoClient} = require("mongodb");
    versions.mongoDriver = require("mongodb/package.json").version;
    async function connect() {
        const client = new MongoClient("mongodb://127.0.0.1:37017/vindb_bench", {
            directConnection:true, maxPoolSize:1, serverSelectionTimeoutMS:5000, socketTimeoutMS:15000,
        });
        try { await client.connect(); return client; }
        catch (e) { await client.close(); throw e; }
    }
    const admin = await connect();
    cleanup.push(() => admin.close());
    const db = admin.db();
    versions.mongo = (await db.command({buildInfo:1})).version;
    const collection = await db.createCollection(tag);
    cleanup.push(async () => { await collection.drop(); });
    for (let i=0; i<rows.length; i+=1000) {
        const batch = rows.slice(i,i+1000).map(row => ({_id: row.id, doc:row}));
        assert.equal((await collection.insertMany(batch)).insertedCount, batch.length);
    }
    assert.equal(await collection.countDocuments(), rows.length);
    const {storageSize, totalIndexSize} = await db.command({collStats:tag, scale:1});
    storage.mongoAllocatedCollectionBytesIncludingIndexes = storageSize + totalIndexSize;
    engines.push({name:"mongo", async open() {
        const client = await connect();
        const collection = client.db().collection(tag);
        return {read: async id => (await collection.findOne({_id:id}))?.doc, close: () => client.close()};
    }});
}

function quantiles(sample:number[]) {
    const sorted = [...sample].sort((a,b) => a-b);
    return {n:sorted.length, ...Object.fromEntries([50,95,99].map(p =>
        ["p"+p, Number(sorted[Math.ceil(sorted.length*p/100)-1].toFixed(3))]))};
}
function rotated(round:number) {
    return engines.map((_, i) => engines[(round+i) % engines.length]);
}
async function run() {
    const fixtureSha256 = await addEmbedded();
    if (args.has("--postgres")) await addPostgres();
    if (args.has("--mongo")) await addMongo();
    const samples = new Map(engines.map(engine => [engine.name, {
        first:[] as number[], warm:[] as number[], reader:null as Reader | null,
    }]));
    for (let trial=0; trial<trials; trial++) {
        const expected = rows[ids[trial]];
        for (const engine of rotated(trial)) {
            const start = performance.now();
            const reader = await engine.open();
            try {
                const found = await reader.read(expected.id);
                samples.get(engine.name)!.first.push(performance.now()-start);
                assert.deepEqual(found, expected);
            } finally { await reader.close(); }
        }
    }
    for (const engine of engines) {
        const reader = await engine.open();
        cleanup.push(async () => { await reader.close(); });
        samples.get(engine.name)!.reader = reader;
        for (const i of ids) assert.deepEqual(await reader.read(rows[i].id), rows[i]);
    }
    for (let round=0; round<repeats; round++) {
        for (const engine of rotated(round)) {
            const {reader, warm} = samples.get(engine.name)!;
            for (const i of ids) {
                const expected = rows[i];
                const start = performance.now();
                const found = await reader!.read(expected.id);
                warm.push((performance.now()-start)*1000);
                assert.deepEqual(found, expected);
            }
        }
    }
    return {
        versions, fixtureSha256, storage,
        workload:{documents:rows.length, distinctWarmIDs:new Set(ids).size, concurrency:1,
            resultsChecked:true, serverStartupMeasured:false, osCacheCleared:false,
            conditions:"Already running loopback servers vs embedded readers; imported drivers, new connection/open through first decoded document. Times include client, protocol and decoding, not preparation or assertions."},
        skipped:["paged","postgres","mongo"].filter(name => !samples.has(name)),
        engines:Object.fromEntries([...samples].map(([name, {first,warm}]) => [name, {
            openAndFirstMs:quantiles(first), warmedLookupUs:quantiles(warm),
        }])),
    };
}
try {
    console.log(JSON.stringify(await run(), null, 2));
} finally {
    const errors = [];
    for (const teardown of cleanup.reverse()) {
        try { await teardown(); } catch (err) { errors.push(err); }
    }
    await rm(root, {recursive:true, force:true});
    if (errors.length) throw new AggregateError(errors, "Matrix cleanup failed");
}
