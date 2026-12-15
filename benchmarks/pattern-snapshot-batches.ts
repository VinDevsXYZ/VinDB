// From the repository root, build the matching engine, then run:
// GOMAXPROCS=2 node benchmarks/pattern-snapshot-batches.ts
// The recorded Linux x64 sample used Node 24.24.0 and Go 1.24.11 on a
// shared AMD EPYC 9V74 host. Times are end-to-end for sets of 256 IDs.
// P5 stays in-process; pattern calls use one warm child. Amortized per-ID
// times describe throughput, not an individual request's latency.
import assert from "node:assert/strict";
import {writeFile,mkdtemp,rm} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {performance} from "node:perf_hooks";
import {packPatternJSONL,packLargeJSONL,openPatternPacked,openLargePagedSync} from "../src/api.ts";

const dir=await mkdtemp(join(tmpdir(),"vindb-pattern-batch-"));
const engine=resolve(process.env.VINDB_BINARY ?? "bin/vindb");
const objectAt=(i)=>{
  const id=i%3===0?i:"sensor/"+i;
  return {id,score:i*i*3-i+11,region:i%3===1?"east":"north",href:"https://data.example.org/sensors/region-08/"+i+"/summary.json",...(i%17===0?{note:null}:{})};
};
const data=Array.from({length:12288},(_,i)=>objectAt(i));
const lookup=new Map(data.map(d=>[d.id,d]));
const fieldFrom=row=>row?{found:true,present:true,value:row.score}:{found:false};
const expected=ids=>ids.map(id=>lookup.get(id)??null);
const sample=(k)=>Array.from({length:256},(_,j)=>j%31===0?"missing/"+k:j%23===0?data[(k*241)&8191].id:data[(k*7829+j*4001)%data.length].id);
const stats=a=>{
  a=a.slice().sort((x,y)=>x-y);
  return {p50_ms:a[Math.floor(a.length*.50)],p95_ms:a[Math.ceil(a.length*.95)-1],p50_amortized_us:a[Math.floor(a.length*.50)]*1000/256};
};
try{
  const input=join(dir,"rows.ndjson"), patternPath=join(dir,"pattern.vindb"),p5Path=join(dir,"p5.vindb");
  await writeFile(input,data.map(row=>JSON.stringify(row)).join("\n")+"\n");
  const [patternReport,p5Report]=await Promise.all([
    packPatternJSONL(input,patternPath,{collection:"S",idField:"id"},engine),
    packLargeJSONL(input,p5Path,{collection:"S",idField:"id"},engine)
  ]);
  const pattern=await openPatternPacked(patternPath,engine);
  const p5=openLargePagedSync(p5Path);
  const p5Col=p5.collection("S");
  const fieldSingles=async ids=>{let out=[];for(const id of ids)out.push(await pattern.findField(id,"score"));return out;};
  const rowSingles=async ids=>{let out=[];for(const id of ids)out.push(await pattern.findUnique(id));return out;};
  const ops={
    fieldSingles, fieldBatch:ids=>pattern.findFields(ids,"score"), p5FieldProjection:ids=>p5Col.findMany(ids,{strategy:"index"}).map(fieldFrom),
    rowSingles, rowBatch:ids=>pattern.findMany(ids), p5Rows:ids=>p5Col.findMany(ids,{strategy:"index"}),
  };
  try{
    for(let r=0;r<5;r++){
      const ids=sample(r), want=expected(ids);
      for(const [name,op] of Object.entries(ops))
        assert.deepEqual(await op(ids),name.toLowerCase().includes("field")?want.map(fieldFrom):want,name);
    }
    const output=[];
    for(let i=0;i<3;i++){
      const times=Object.fromEntries(Object.keys(ops).map(k=>[k,[]]));
      const names=Object.keys(ops);
      for(let j=0;j<32;j++){
        const ids=sample(5+i*32+j), want=expected(ids);
        for(let k=0;k<names.length;k++){
          const name=names[(k+j)%names.length];
          const start=performance.now();
          const got=await ops[name](ids);
          times[name].push(performance.now()-start);
          assert.deepEqual(got,name.toLowerCase().includes("field")?want.map(fieldFrom):want,name);
        }
      }
      output.push(Object.fromEntries(Object.entries(times).map(([name,a])=>[name,stats(a)])));
    }
    console.log(JSON.stringify({rows:data.length,cohort:256,roundsPerRun:32,runs:3,patternReport,p5Report,output},null,2));
  }finally{
    p5.close();
    await pattern.close();
  }
}finally{await rm(dir,{recursive:true,force:true});}
