import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir, platform, arch } from "node:os";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { buildVDON, openVDON } from "../src/api.ts";

const count=54888, sample=2400, group=40;
const dir=await mkdtemp(join(tmpdir(),"vindb-read-path-"));
const path=join(dir,"catalog");
const binary=resolve(process.env.VINDB_BINARY ?? "bin/vindb");
const rows=Array.from({length:count},(_,i)=>({
    id:`asset-${i}`,name:`Asset ${i}`,
    metadata:{kind:["material","mesh","audio"][i%3],license:"synthetic fixture only",tags:["catalog","demo"],version:1},
    published:i%5!==0,price:i%11===0?null:i%2000,
}));
const expected=Array.from({length:sample},(_,i)=>rows[(i*137)%count]);
const ids=expected.map(r=>r.id);
function stats(samples:number[]){
    const s=[...samples].sort((a,b)=>a-b);
    return Object.fromEntries([50,95,99].map(p=>[`p${p}`,Number(s[Math.ceil(p*s.length/100)-1].toFixed(3))]));
}
try {
    await buildVDON(path,{idField:"id",collection:"GameCatalog",records:rows},binary);
    const native=spawnSync(binary,["profile-reads",path],{input:JSON.stringify(ids),encoding:"utf8"});
    assert.equal(native.status,0,native.stderr);
    const core=JSON.parse(native.stdout);
    assert.equal(core.found,sample);
    const reader=await openVDON(path,binary);
    const one:number[]=[],batch:number[]=[];
    try {
        for(let i=0;i<sample;i+=group) await reader.findMany(ids.slice(i,i+group));
        for(let i=0;i<sample;i++){
            const t=performance.now();
            const got=await reader.findUnique(ids[i]);
            one.push((performance.now()-t)*1000);
            assert.deepEqual(got,expected[i]);
        }
        for(let i=0;i<sample;i+=group){
            const t=performance.now();
            const got=await reader.findMany(ids.slice(i,i+group));
            batch.push((performance.now()-t)*1000);
            assert.deepEqual(got,expected.slice(i,i+group));
        }
    }finally{await reader.close();}
    const sqlite=new DatabaseSync(join(dir,"catalog.sqlite"));
    const sql:number[]=[];
    try{
        sqlite.exec("CREATE TABLE catalog(id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID; BEGIN");
        const insert=sqlite.prepare("INSERT INTO catalog VALUES(?,?)");
        for(const r of rows) insert.run(r.id,JSON.stringify(r));
        sqlite.exec("COMMIT");
        const q=sqlite.prepare("SELECT doc FROM catalog WHERE id=?");
        for(const id of ids) q.get(id);
        for(let i=0;i<sample;i++){
            const t=performance.now();
            const got=JSON.parse(String(q.get(ids[i])?.doc));
            sql.push((performance.now()-t)*1000);
            assert.deepEqual(got,expected[i]);
        }
    }finally{sqlite.close();}
    console.log(JSON.stringify({
        host:`${platform()}-${arch()}`,node:process.version,documents:count,measuredIDs:sample,
        units:"microseconds",conditions:"one long-lived handle per engine; warm partition and OS cache; no startup included",
        vindbNativeSingle:{p50:core.p50_ns/1000,p95:core.p95_ns/1000,p99:core.p99_ns/1000},
        vindbTypeScriptSingle:stats(one),vindbTypeScriptBatchOf40:{wholeBatch:stats(batch),amortizedPerDocument:stats(batch.map(t=>t/group))},
        sqliteTypeScriptSingle:stats(sql),
    },null,2));
}finally{await rm(dir,{recursive:true,force:true});}
