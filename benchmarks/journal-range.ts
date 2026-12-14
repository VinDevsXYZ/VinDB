import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal, openJournal } from "../src/api.ts";

const n=Number(process.argv[2]??50000);
if(!Number.isInteger(n)||n<1000||n>500000)throw Error("Use 1000 to 500000 records");
const dir=await mkdtemp(join(tmpdir(),"vindb-range-bench-"));
try{
    const file=join(dir,"records.vj");
    await createJournal(file,{collection:"Items",idField:"id",indexes:["rank"]});
    const db=await openJournal(file);
    try{
        let revision=0;
        for(let base=0;base<n;base+=5000){
            const batch=Array.from({length:Math.min(n-base,5000)},(_,i)=>({put:{id:base+i,rank:base+i}}));
            await db.commit(revision++,batch);
        }
        async function query(i:number){
            const lo=(i*1013)%(n-25), started=performance.now();
            const page=await db.range("rank",{gte:lo,limit:25});
            const ms=performance.now()-started;
            assert.deepEqual(page.records.map(r=>r.id),Array.from({length:25},(_,j)=>lo+j));
            return ms;
        }
        const first=await query(0);
        const samples=[];
        for(let i=1;i<=200;i++)samples.push(await query(i));
        samples.sort((a,b)=>a-b);
        const p=(v:number)=>Number(v.toFixed(3));
        console.log(JSON.stringify({records:n,returned:25,samples:samples.length,firstMs:p(first),warmP50Ms:p(samples[99]),warmP95Ms:p(samples[189]),node:process.version,platform:process.platform,arch:process.arch},null,2));
    }finally{await db.close();}
}finally{await rm(dir,{force:true,recursive:true});}
