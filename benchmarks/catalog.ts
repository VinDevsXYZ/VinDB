import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { arch, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { buildVDON, openVDON } from "../src/api.ts";

const count = Number(process.argv[2] ?? 54888);
if (!Number.isSafeInteger(count) || count < 10 || count > 1_000_000) throw Error("Expected row count from 10 to 1000000");
const dir = await mkdtemp(join(tmpdir(), "vindb-catalog-"));
const generation = join(dir, "generation");
const sqlite = join(dir, "catalog.sqlite");
const rows = Array.from({ length: count }, (_, i) => ({
  id: `asset-${i}`,
  name: `Asset ${i}`,
  metadata: { kind: ["material", "mesh", "audio"][i % 3], license: "synthetic fixture only", tags: ["catalog", "demo"], version: 1 },
  published: i % 5 !== 0,
  price: i % 11 === 0 ? null : i % 2000,
}));
type Row = typeof rows[number];
type Connection = { read: (id: string) => Row | undefined | Promise<Row | undefined>; close: () => unknown | Promise<unknown> };
const trials = 30;
const warmReads = 40;
const positions = (i: number, j: number) => ((i * 773) + (j * 137)) % count;
function percentiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(3));
  return { p50: at(.5), p95: at(.95), p99: at(.99) };
}
async function measure(open: () => Connection | Promise<Connection>) {
  const first: number[] = [], warm: number[] = [];
  for (let i = 0; i < trials; i++) {
    const t = performance.now();
    const db = await open();
    try {
      const expected = rows[positions(i, 0)];
      const actual = await db.read(expected.id);
      first.push(performance.now() - t);
      assert.deepEqual(actual, expected);
      for (let j = 1; j <= warmReads; j++) {
        const wanted = rows[positions(i, j)];
        const t = performance.now();
        const got = await db.read(wanted.id);
        warm.push(performance.now() - t);
        assert.deepEqual(got, wanted);
      }
      assert.equal(await db.read("asset-does-not-exist"), undefined);
    } finally {
      await db.close();
    }
  }
  return { openPlusFirstMs: percentiles(first), warmReadMs: percentiles(warm) };
}
async function directorySize(path: string): Promise<number> {
  let bytes = 0;
  for (const e of await readdir(path, { withFileTypes: true })) {
    const child = join(path, e.name);
    bytes += e.isDirectory() ? await directorySize(child) : (await stat(child)).size;
  }
  return bytes;
}
try {
  let t = performance.now();
  await buildVDON(generation, { collection: "GameCatalog", idField: "id", records: rows });
  const buildMs = performance.now() - t;

  // Test every item through the same TypeScript interface a catalog client uses.
  const pilot = await openVDON(generation);
  try {
    for (const expected of rows) assert.deepEqual(await pilot.findUnique(expected.id), expected);
    assert.equal(await pilot.findUnique("missing-sku"), null);
  } finally { await pilot.close(); }

  t = performance.now();
  const sql = new DatabaseSync(sqlite);
  const sqliteVersion = sql.prepare("SELECT sqlite_version() AS version").get()?.version;
  try {
    sql.exec("PRAGMA synchronous=FULL; CREATE TABLE catalog(id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID; BEGIN");
    const insert = sql.prepare("INSERT INTO catalog VALUES(?,?)");
    for (const row of rows) insert.run(row.id, JSON.stringify(row));
    sql.exec("COMMIT");
  } finally { sql.close(); }
  const sqliteMs = performance.now() - t;

  const report: Record<string, unknown> = {
    host: { os: platform(), release: release(), arch: arch(), node: process.version },
    fixture: { rows: count, jsonBytes: Buffer.byteLength(JSON.stringify(rows)), pilotRecordsVerified: count, trials, warmReadsPerTrial: warmReads, processAndCache: "warm OS cache, not flushed; VinDB starts child process, SQLite opens in-process, MongoDB connects to running local server" },
    vindb: { importMs: buildMs, fileBytes: await directorySize(generation), ...await measure(async () => {
      const reader = await openVDON(generation);
      return { read: async id => (await reader.findUnique(id) ?? undefined) as Row | undefined, close: () => reader.close() };
    }) },
    sqlite: { version: sqliteVersion, importMs: sqliteMs, fileBytes: (await stat(sqlite)).size, ...await measure(() => {
      const reader = new DatabaseSync(sqlite, { readOnly: true });
      const lookup = reader.prepare("SELECT doc FROM catalog WHERE id = ?");
      return { read: id => { const result = lookup.get(id); return result ? JSON.parse(String(result.doc)) : undefined; }, close: () => reader.close() };
    }) },
    mongodb: { status: "not run", reason: "No dedicated local MongoDB server specified" },
  };

  if (process.env.VINDB_BENCH_MONGO_PORT) {
    const port = Number(process.env.VINDB_BENCH_MONGO_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Expected local MongoDB port");
    const { MongoClient } = createRequire(import.meta.url)("mongodb");
    const url = `mongodb://127.0.0.1:${port}/?directConnection=true`;
    const connect = () => new MongoClient(url, { serverSelectionTimeoutMS: 3000 });
    const name = "vindb_bench_" + randomUUID().replaceAll("-", "");
    const client = await connect().connect();
    const db = client.db(name);
    try {
      t = performance.now();
      const catalog = db.collection("catalog");
      for (let i = 0; i < count; i += 1000) {
        await catalog.insertMany(rows.slice(i, i + 1000).map(row => ({ _id: row.id, doc: row })), { writeConcern: { w: 1, j: true } });
      }
      const importMs = performance.now() - t;
      const info = await db.command({ buildInfo: 1 });
      const sizes = await db.command({ dbStats: 1 });
      report.mongodb = {
        version: info.version,
        importMs,
        storageAndIndexesAllocatedBytes: sizes.totalSize,
        ...await measure(async () => {
          const reader = await connect().connect();
          return {
            read: async id => (await reader.db(name).collection("catalog").findOne({ _id: id }))?.doc,
            close: () => reader.close(),
          };
        }),
      };
    } finally {
      try { await db.dropDatabase(); } finally { await client.close(); }
    }
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true });
}
