import {performance} from "node:perf_hooks";
import {mkdtemp,rm,stat} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {buildVDON,openVDON} from "../src/api.ts";
const n=Number(process.argv[2]??"10000");
if (!Number.isSafeInteger(n)||n<1||n>1000000) throw Error("invalid row count");
const dir=await mkdtemp(join(tmpdir(),"vindb-bench-"));
const gen=join(dir,"generation");
const rows=Array.from({length:n},(_,i)=>({id:String(i),displayName:"Player "+i,role:"environment developer",locale:"en-international",active:i%5!==0,profile:{bio:"Synthetic fixture for benchmarking VinDB; no live data."}}));
try{
 await buildVDON(gen,{collection:"Profile",idField:"id",records:rows});
 const fresh=[],warm=[];
 for(let i=0;i<30;i++){
  const start=performance.now(), db=await openVDON(gen);
  try{
   const id=String((i*773)%n);
   if((await db.findUnique(id))?.id!==id)throw Error("incorrect read");
   fresh.push(performance.now()-start);
   for(let j=0;j<20;j++) await db.findUnique(String((i*773+j)%n));
   for(let j=0;j<20;j++){
    const t=performance.now();
    if(!(await db.findUnique(String((i*773+j)%n))))throw Error("missing read");
    warm.push(performance.now()-t);
   }
  }finally{await db.close();}
 }
 const p=(a:number[],q:number)=>a.sort((x,y)=>x-y)[Math.ceil(a.length*q)-1]!.toFixed(3);
 const data=(await stat(join(gen,"data.vdon"))).size,index=(await stat(join(gen,"index"))).size+(await stat(join(gen,"offsets"))).size;
 console.log({rows:n,rawJSONBytes:Buffer.byteLength(JSON.stringify(rows)),vdonBytes:data,indexBytes:index,totalBytes:data+index,firstMs:{p50:p(fresh,.5),p99:p(fresh,.99)},warmMs:{p50:p(warm,.5),p99:p(warm,.99)}});
}finally{await rm(dir,{recursive:true,force:true});}
