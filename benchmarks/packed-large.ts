import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLargePagedSync, packLargeJSONL, verifyLargePacked } from "../src/api.ts";

const rows = Number(process.argv[2] ?? 10_000_000);
const trials = Number(process.argv[3] ?? 3);
if (!Number.isSafeInteger(rows) || rows < 1 || rows > 200_000_000 ||
    !Number.isSafeInteger(trials) || trials < 1 || trials > 9)
    throw Error("Expected 1..200000000 rows and 1..9 trials; ensure scratch disk space first");
const value = (id: number) => id * 48271 % 2147483647 % 1000000;
const dir = mkdtempSync(join(tmpdir(), "vindb-p5-bench-"));
try {
    const input = join(dir, "input.jsonl"), output = join(dir, "out.vindb");
    const fd = openSync(input, "wx");
    try {
        for (let from = 0; from < rows; from += 10_000) {
            let lines = "";
            for (let i = from; i < Math.min(rows, from + 10_000); i++)
                lines += `{"id":${i},"value":${value(i)}}\n`;
            writeSync(fd, lines);
        }
    } finally { closeSync(fd); }
    const start = performance.now();
    const report = await packLargeJSONL(input, output, { collection: "Records", idField: "id" });
    const compileMs = performance.now() - start;
    assert.equal(report.records, rows);
    const verifyStarted = performance.now();
    assert.deepEqual(await verifyLargePacked(output), report);
    const externalVerifyMs = performance.now() - verifyStarted;

    const ids = new Uint32Array(20_000);
    let seed = 19;
    for (let i = 0; i < ids.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        ids[i] = seed % rows;
    }
    const queryRuns = [];
    for (let trial = 0; trial < trials; trial++) {
        for (const cache of trial % 2 ? [16, 8] : [8, 16]) {
            const started = performance.now(), db = openLargePagedSync(output, { segmentCache: cache });
            try {
                const table = db.collection("Records");
                const first = table.findUnique(rows-1);
                const firstMs = performance.now()-started;
                assert.equal(table.count, rows);
                assert.deepEqual(first, { id: rows-1, value: value(rows-1) });
                const times = new Float64Array(ids.length);
                let checksum = 0;
                for (let j = 0; j < ids.length; j++) {
                    const id = ids[j];
                    const before = performance.now();
                    const result = table.findUnique(id);
                    times[j] = (performance.now()-before)*1000;
                    assert.deepEqual(result, {id, value:value(id)});
                    checksum += value(id);
                }
                assert.equal(table.findUnique(rows), null);
                times.sort();
                const at = (q: number) => times[Math.ceil(q*times.length)-1];
                queryRuns.push({trial, cache, firstMs, p50Us:at(.5), p95Us:at(.95), p99Us:at(.99),
                    checksum, ...db.stats()});
            } finally { db.close(); }
        }
    }
    console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,
        goThreads:process.env.GOMAXPROCS??null, ...report, compileMs, externalVerifyMs,
        osCache:"warm after full verification; each lane reopens its own reader", queryRuns},null,2));
} finally { rmSync(dir,{recursive:true,force:true}); }
