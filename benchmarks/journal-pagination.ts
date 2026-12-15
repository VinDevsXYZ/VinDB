import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal, openJournal, pageJournal, type JournalChange, type JournalRange } from "../src/api.ts";

const baseline=process.argv[2], candidate=process.argv[3];
assert.ok(baseline && candidate,"pass baseline and candidate binary paths");
const rows=50_000;
const key=(i:number)=>"id-"+String(i).padStart(5,"0");
const dir=await mkdtemp(join(tmpdir(),"vindb-deep-page-"));
const summary=(xs:number[])=>{
    const x=xs.toSorted((a,b)=>a-b);
    return {n:x.length,p50:+x[Math.ceil(x.length*.5)-1].toFixed(3),p95:+x[Math.ceil(x.length*.95)-1].toFixed(3)};
};
try {
    const source=join(dir,"source.vj");
    await createJournal(source,{collection:"Items",idField:"id",indexes:["rank"]},candidate);
    const db=await openJournal(source,candidate);
    try {
        for(let start=0;start<rows;start+=500) {
            const changes:JournalChange[]=Array.from({length:500},(_,k)=>{
                const i=start+k;
                return {put:{id:key(i),rank:Math.floor((i*7919%rows)/5)}};
            });
            await db.commit(start/500,changes);
        }
    } finally { await db.close(); }
    const snapshots=[join(dir,"old.vj"),join(dir,"new.vj")];
    for(const path of snapshots)await pageJournal(source,path,candidate);
    const owners=await Promise.all([baseline,candidate].map((binary,i)=>openJournal(snapshots[i],binary)));
    try {
        const corrections:JournalChange[]=[{patch:{id:key(2),set:{rank:9995}}},{delete:key(3)},{put:{id:7,rank:9998}}];
        await Promise.all(owners.map(x=>x.commit(100,corrections)));
        const results=[];
        for(const order of ["asc","desc"] as const){
            const q={order,limit:25};
            const offsets=[0,24_000,48_000];
            let walked=0;
            const cursors:(string|undefined)[]=[undefined,undefined];
            for(const offset of offsets){
                while(walked<offset){
                    const step=Math.min(offset-walked,1000);
                    const pages=await Promise.all(owners.map((x,i)=>x.range("rank",{order,limit:step,...cursors[i]&&{after:cursors[i]}})));
                    assert.deepEqual(pages[0].records,pages[1].records);
                    assert.equal(pages[0].records.length,step);
                    for(let i=0;i<2;i++){assert.ok(pages[i].next);cursors[i]=pages[i].next!;}
                    walked+=step;
                }
                const opts:JournalRange[]=cursors.map(after=>after?{...q,after}:q);
                const expected=await owners[0].range("rank",opts[0]);
                const ms=[[] as number[],[] as number[]];
                for(let rep=0;rep<42;rep++) {
                    for(const i of rep%2?[1,0]:[0,1]) {
                        const start=performance.now(), reply=await owners[i].range("rank",opts[i]), elapsed=performance.now()-start;
                        assert.equal(reply.revision,101);
                        assert.deepEqual(reply.records,expected.records);
                        if(rep>=2)ms[i].push(elapsed);
                    }
                }
                results.push({order,offset,baseline:summary(ms[0]),candidate:summary(ms[1])});
            }
        }
        console.log(JSON.stringify({rows,fixture:"synthetic",unit:"ms",platform:process.platform,arch:process.arch,node:process.version,results},null,2));
    }finally{await Promise.all(owners.map(o=>o.close()));}
}finally{await rm(dir,{recursive:true,force:true});}
