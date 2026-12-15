import assert from "node:assert/strict";
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { compressPagedVDON, packPagedVDON, packIndexedVDON } from "../src/api.ts";
import { openPagedSync } from "../src/packed.ts";

const baselinePath = process.argv[2];
if (!baselinePath) throw Error("Usage: node benchmarks/paged-index-paired.ts BASELINE/src/packed.ts [ROWS] [DICTIONARY_GROUPS] [p3|p4]");
const {openPagedSync: baseline} = await import(pathToFileURL(resolve(baselinePath)).href) as {openPagedSync:typeof openPagedSync};
const n=Number(process.argv[3] ?? 500_000), groups = Number(process.argv[4] ?? 25_000);
const compressed = process.argv[5] === "p3";
if (!Number.isInteger(n) || !Number.isInteger(groups) || n < 64 || groups < 1 || groups > n / 2) throw Error("Invalid size or group count");
const dir = await mkdtemp(join(tmpdir(),"vindb-paged-index-")), source=join(dir,"rows.vdon"), p2=join(dir,"rows.p2"), p3=join(dir,"rows.p3");
const file=compressed?p3:p2;
const experimental = process.argv[5] === "p4", p4=join(dir,"rows.p4");
const paths=[file,experimental?p4:file];
const idFor=(i:number)=>"asset-"+i;
const memoFor=(i:number)=>"registered asset " + (i%groups) + " lookup fixture with a repeated metadata value";
const expected=(i:number)=>({id:idFor(i),memo:memoFor(i),rank:i,use:i%2===0});
const opens=[baseline,openPagedSync];
const percent=(x:number[])=>[50,95,99].map(p=>+x.toSorted((a,b)=>a-b)[Math.ceil(p*x.length/100)-1].toFixed(3));
const counters=()=>[[],[]] as number[][];
function runPair(x:number, fn:(j:number)=>void) { for(const j of x%2?[1,0]:[0,1])fn(j); }
try{
    const fd=openSync(source,"wx",0o600);
    try {
        writeSync(fd,"Assets(id):\n");
        for(let base=0;base<n;base+=2048) {
            let page="";
            for(let i=base;i<Math.min(n,base+2048);i++)
                page+="  -\n    id: '"+idFor(i)+"'\n    memo: '"+memoFor(i)+"'\n    rank: "+i+"\n    use: "+(i%2===0?"True":"False")+"\n";
            writeSync(fd,page);
        }
    } finally { closeSync(fd); }
    await packPagedVDON(source,p2);
    if(compressed) await compressPagedVDON(p2,p3);
    if(experimental) await packIndexedVDON(source,p4);
    const startup=counters(), calls=counters(), startupReadAhead=counters();
    for(let i=0;i<90;i++) runPair(i,j=>{
        const id=(i*31751)%n, t=performance.now(), db=opens[j](paths[j]);
        try {
            const result=db.collection("Assets").findUnique(idFor(id));
            const elapsed=(performance.now()-t)*1000;
            assert.deepEqual(result,expected(id));
            if(i>=20) {
                startup[j].push(elapsed);
                calls[j].push(db.readStats().readCalls);
            }
        } finally { db.close(); }
    });
    for(let i=0;i<90;i++) runPair(i,j=>{
        const id=(i*31751)%n, t=performance.now(), db=opens[j](paths[j],{dictionaryReadAhead:true});
        try {
            const result=db.collection("Assets").findUnique(idFor(id));
            const elapsed=(performance.now()-t)*1000;
            assert.deepEqual(result,expected(id));
            if(i>=20)startupReadAhead[j].push(elapsed);
        } finally { db.close(); }
    });
    const dbs=opens.map((fn,j)=>fn(paths[j]));
    try {
        const tables=dbs.map(db=>db.collection("Assets"));
        const points=counters(), batchInput=counters(), batchIndex=counters();
        const numbers=Array.from({length:8000},(_,i)=>(i*31751)%n);
        // Warm the same keys and pages across all readers before point trials.
        for(const t of tables) for(const i of numbers) assert.deepEqual(t.findUnique(idFor(i)),expected(i));
        for(let i=0;i<numbers.length;i++) runPair(i,j=>{
            const id=numbers[i],key=idFor(id);
            const t=performance.now(), out=tables[j].findUnique(key);
            points[j].push((performance.now()-t)*1000);
            assert.deepEqual(out,expected(id));
        });
        for(let pass=0;pass<150;pass++) {
            const nums=Array.from({length:64},(_,k)=>(pass*157+k*31751)%n);
            const keys=nums.map(idFor), want=nums.map(expected);
            runPair(pass,j=>{
                for(const [option, target] of [["input",batchInput],["index",batchIndex]] as const){
                    const t=performance.now(),out=tables[j].findMany(keys,{strategy:option});
                    const elapsed=(performance.now()-t)*1000;
                    if(pass>=30)target[j].push(elapsed);
                    assert.deepEqual(out,want);
                }
            });
        }
        console.log(JSON.stringify({cpu:cpus()[0]?.model,node:process.version,format:experimental?"P2 to P4 opt-in":compressed?"P3":"P2",rows:n,groups,percentiles:[50,95,99],
            units:"microseconds except readCalls",condition:"single process, OS file cache was not cleared, same generated file and queries, alternating order",
            order:["baseline","candidate"],openAndFirst:startup.map(percent),openCalls:calls.map(percent),openAndFirstReadAhead:startupReadAhead.map(percent),
            warmPoint:points.map(percent),warmBatch64Input:batchInput.map(percent),warmBatch64Index:batchIndex.map(percent)},null,2));
    } finally { for(const db of dbs)db.close(); }
} finally { await rm(dir,{recursive:true,force:true}); }
