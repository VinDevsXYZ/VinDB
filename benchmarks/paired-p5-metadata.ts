import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openLargePagedSync, packLargeJSONL, verifyLargePacked } from "../src/api.ts";

const [oldApi, rowArg = "6000000", trialArg = "3"] = process.argv.slice(2);
const count = Number(rowArg), trials = Number(trialArg), queryCount = 12_000;
if (!oldApi || !Number.isSafeInteger(count) || count < 1 || count > 10_000_000 ||
    !Number.isSafeInteger(trials) || trials < 1 || trials > 9)
    throw Error("Usage: node benchmarks/paired-p5-metadata.ts BASELINE/src/api.ts [rows=6000000] [trials=3]");
const { openLargePagedSync: baseline } = await import(pathToFileURL(oldApi).href);
const dir = mkdtempSync(join(tmpdir(), "p5-manifest-pair-"));
const value = (i:number) => i*48271%2147483647%1000000;
try {
    const input = join(dir,"data.jsonl"), snapshot = join(dir,"data.vindb");
    const fd = openSync(input,"wx");
    try {
        for (let i=0; i<count; i+=10000) {
            let lines = "";
            for (let j=i; j<Math.min(i+10000,count); j++)
                lines += `{"id":${j},"value":${value(j)}}\n`;
            writeSync(fd,lines);
        }
    } finally { closeSync(fd); }
    const compiled = await packLargeJSONL(input,snapshot,{collection:"Records",idField:"id"});
    assert.deepEqual(await verifyLargePacked(snapshot),compiled);
    let seed = 19;
    const ids = Uint32Array.from({length:queryCount},() => {
        seed=(Math.imul(seed,1664525)+1013904223)>>>0;
        return seed%count;
    });
    const results = [];
    for (const cache of [1,2,8]) for (let trial=-1; trial<trials; trial++){
        const order = (trial+cache)%2===0 ? ["baseline","metadata"] : ["metadata","baseline"];
        for (const lane of order) {
            const db = (lane==="baseline"?baseline:openLargePagedSync)(snapshot,{segmentCache:cache});
            try {
                const t = db.collection("Records");
                assert.equal(t.count,count);
                let checksum=0;
                const times=new Float64Array(ids.length);
                for(let i=0;i<ids.length;i++){
                    const id=ids[i],start=performance.now(),row=t.findUnique(id);
                    times[i]=(performance.now()-start)*1000;
                    assert.ok(row?.id===id && row.value===value(id));
                    checksum+=Number(row.value);
                }
                assert.equal(t.findUnique(count),null);
                times.sort();
                const q=(x:number)=>times[Math.ceil(x*times.length)-1];
                if(trial>=0)results.push({lane,trial,cache,p50Us:q(.5),p95Us:q(.95),p99Us:q(.99),checksum,...db.stats()});
            } finally { db.close(); }
        }
    }
    console.log(JSON.stringify({node:process.version,platform:platform(),release:release(),arch:arch(),
        cpu:cpus()[0]?.model,phase:"warm OS cache from native verification; fresh readers per lane",
        compiled,queryCount,trials,results},null,2));
} finally { rmSync(dir,{recursive:true,force:true}); }
