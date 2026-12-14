// Compare two P2 readers against the exact same snapshot bytes.
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { formatVDONCatalog, openPagedSync, packPagedVDON, verifyPacked, type Document } from "../src/api.ts";

const [baselineFile, fixtureFile] = process.argv.slice(2);
if (!baselineFile || !fixtureFile)
    throw Error("Usage: node benchmarks/p2-dictionary-paired.ts BASELINE/src/packed.ts SYNTHETIC-DOCUMENTS.json");
const {openPagedSync: baselineReader}: {openPagedSync: typeof openPagedSync} = await import(pathToFileURL(resolve(baselineFile)).href);
const input = await readFile(fixtureFile);
const rows: (Document & {id:string | number})[] = JSON.parse(input.toString("utf8"));
assert.ok(Array.isArray(rows) && rows.length);
const collection = "Benchmark", rounds = 600, untimed = 80, warmPasses = 6;
const ids = Array.from({length: Math.min(rows.length, 4000)}, (_, i) => i * 137 % rows.length);
const temp = await mkdtemp(join(tmpdir(), "vindb-dictionary-"));
const source = join(temp,"fixture.vdon"), packed = join(temp,"fixture.vindb");
const paths = {baseline:baselineReader, lazy:openPagedSync};
type Path = keyof typeof paths;
function order(round: number): Path[] { return round % 2 ? ["lazy","baseline"] : ["baseline","lazy"]; }
function percentiles(values: number[]) {
    const sorted = [...values].sort((a,b)=>a-b);
    return Object.fromEntries([50,95,99].map(p=>[`p${p}`, Number(sorted[Math.ceil(p*sorted.length/100)-1].toFixed(4))]));
}
const samples = () => ({baseline: [] as number[], lazy: [] as number[]});
const onlyOpen = samples(), first = samples(), warm = samples();
function summarize(stats: ReturnType<typeof samples>) {
    return {baseline: percentiles(stats.baseline), lazy: percentiles(stats.lazy)};
}

try {
    await writeFile(source, await formatVDONCatalog([{collection, idField:"id", records:rows}]));
    await packPagedVDON(source,packed);
    assert.equal((await verifyPacked(packed)).records, rows.length);
    const bytes = await readFile(packed), bodySize = bytes.readUInt32LE(8);
    const body = bytes.length - bodySize, anchorCount = bytes.readUInt32LE(body + 4);
    let dictionaryEnd = body + 8;
    for (let i = 0; i < anchorCount; i++) dictionaryEnd += 4 + bytes.readUInt32LE(dictionaryEnd);
    const dataRead = {baseline:0, lazy:0};
    for (const name of order(0)) {
        const db = paths[name](packed);
        try { dataRead[name] = db.readStats().bytesRead; }
        finally { db.close(); }
    }
    for (let i = 0; i < untimed + rounds; i++) {
        const expected = rows[ids[i * 31 % ids.length]];
        for (const path of order(i)) {
            const start = performance.now(), db = paths[path](packed), opened = performance.now();
            try {
                const got = db.collection(collection).findUnique(expected.id);
                const read = performance.now();
                assert.deepEqual(got,expected);
                if (i >= untimed) {
                    onlyOpen[path].push(opened - start);
                    first[path].push(read - start);
                }
            } finally { db.close(); }
        }
    }

    const a = baselineReader(packed), b = openPagedSync(packed);
    try {
        const tables = {baseline: a.collection(collection), lazy: b.collection(collection)};
        for (const name of order(0)) {
            for (const row of rows) assert.deepEqual(tables[name].findUnique(row.id), row);
            assert.equal(tables[name].findUnique("not-present!"), null);
        }
        for (let pass = 0; pass < warmPasses; pass++) {
            for (const name of order(pass)) {
                for (const i of ids) {
                    const expected = rows[i], start = performance.now();
                    const got = tables[name].findUnique(expected.id);
                    warm[name].push((performance.now() - start) * 1000);
                    assert.deepEqual(got,expected);
                }
            }
        }
    } finally { a.close(); b.close(); }

    console.log(JSON.stringify({
        host: `${process.platform}-${process.arch}`, processor: cpus()[0]?.model, node: process.version,
        workload: {records: rows.length, fixtureSha256: hash("sha256", input), snapshotSha256: hash("sha256", bytes),
            snapshotBytes: bytes.length, anchorCount, encodedDictionaryBytes: dictionaryEnd - body - 8,
            bytesReadAtOpen: dataRead, openTrialsPerPath: rounds, warmLookupsPerPath: ids.length * warmPasses,
            checkedEveryID: true,
            conditions: "Same snapshot path, same Node process, pairs alternate order, OS page cache not purged. Both readers check the manifest and all touched pages; one materializes the full shared dictionary at open, the other bounds-checks offsets at open, decodes each shared value on its first use. Close and assertions excluded from timings."},
        openMs: summarize(onlyOpen), openAndFirstMs: summarize(first), warmLookupUs: summarize(warm),
    }, null, 2));
} finally { await rm(temp,{recursive:true,force:true}); }
