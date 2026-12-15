import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactJournal, createJournal, openJournal, pageJournal, type Document, type JournalChange } from "../src/api.ts";

const cap=8<<20;
const source=process.argv[2];
const raw=source?await readFile(source):null;
const digest=raw?createHash("sha256").update(raw).digest("hex"):null;
if(process.argv[3] && process.argv[3]!==digest)throw Error("GeoJSON fixture SHA-256 mismatch");
const docs:Document[]=raw?JSON.parse(raw.toString()).features
    .filter((x:any)=>typeof x.id==="string" && Number.isSafeInteger(x.properties?.time) && Number.isSafeInteger(x.properties?.updated))
    .map((x:any)=>({id:x.id,time:x.properties.time,updated:x.properties.updated,mag:x.properties.mag,place:x.properties.place})):
    Array.from({length:1500},(_,i)=>({id:"event-"+i,time:1704067200000+i*1000,updated:1704067210000+i*1000,mag:2.4,place:"Synthetic fixture"}));
docs.sort((a,b)=>Number(a.time)-Number(b.time));
const normalizedSha256=createHash("sha256").update(JSON.stringify(docs)).digest("hex");
if(process.argv[4]&&process.argv[4]!==normalizedSha256)throw Error("Normalized records SHA-256 mismatch");
assert.ok(docs.length>=128);
assert.equal(new Set(docs.map(x=>x.id)).size,docs.length);
const anchor=Number(docs[docs.length>>1].time);
const q={gte:anchor,limit:25};
const dir=await mkdtemp(join(tmpdir(),"vindb-secondary-bench-"));
const files=[join(dir,"j3.vj"),join(dir,"j5.vj")];
const timings=(values:number[])=>{
    const v=values.toSorted((a,b)=>a-b);
    const p=(n:number)=>Number(v[Math.ceil(v.length*n)-1].toFixed(3));
    return {n:v.length,p50:p(.5),p95:p(.95)};
};
try{
    const input=join(dir,"j2.vj");
    await createJournal(input,{collection:"Events",idField:"id",indexes:["time","updated"]});
    let owner=await openJournal(input);
    try{
        let r=0;
        for(let i=0;i<docs.length;i+=500)await owner.commit(r++,docs.slice(i,i+500).map(put=>({put})));
    }finally{await owner.close();}
    await compactJournal(input,files[0]);await pageJournal(input,files[1]);
    const base=(await stat(files[1])).size;
    const baseSizes=await Promise.all(files.map(async f=>(await stat(f)).size));
    const output=[];
    let edits=0;
    for(const target of [0,.5,.95]){
        const owners=await Promise.all(files.map(f=>openJournal(f)));
        let reference;
        try{
            let r=owners[0].startup.revision;
            assert.equal(owners[1].startup.revision,r);
            if(target>0){
                for(;;){
                    const used=(await stat(files[1])).size-base;
                    if(target*cap-used<2048)break;
                    const chunk=Math.min(240<<10,Math.floor(target*cap-used)-512);
                    const ix=10+(edits*13)%(docs.length-11);
                    const id=String(docs[ix].id);
                    const fields={time:anchor-(edits%2===0?1000:2000),updated:2000000000000+edits,pad:"x".repeat(chunk)};
                    const changes:JournalChange[]=[{patch:{id,set:fields}}];
                    if(edits===0){
                        changes.push({delete:String(docs[0].id)});
                        changes.push({patch:{id:String(docs[1].id),set:{time:anchor+1000}}});
                    }
                    const commits=await Promise.all(owners.map(d=>d.commit(r,changes)));
                    assert.deepEqual(commits[0],commits[1]);r=commits[0].revision;edits++;
                }
            }
            reference=await owners[0].range("time",q);
            const lookup=await owners[1].range("time",q);
            assert.deepEqual(lookup.records,reference.records);
            assert.equal(lookup.revision,reference.revision);
        }finally{await Promise.all(owners.map(d=>d.close()));}
        const used=(await stat(files[1])).size-base;
        const opens=[[] as number[],[] as number[]];
        const warm=[[] as number[],[] as number[]];
        for(let rep=0;rep<9;rep++){
            for(const k of rep%2?[1,0]:[0,1]){
                const now=performance.now();
                const db=await openJournal(files[k]);
                try{
                    const first=await db.range("time",q);
                    const elapsed=performance.now()-now;
                    assert.deepEqual(first.records,reference.records);
                    assert.equal(first.revision,reference.revision);
                    if(rep>0)opens[k].push(elapsed);
                    for(let iter=0;iter<10;iter++){
                        const start=performance.now();
                        const reply=await db.range("time",q);
                        const ms=performance.now()-start;
                        assert.equal(reply.records.length,reference.records.length);
                        if(rep>0)warm[k].push(ms);
                    }
                }finally{await db.close();}
            }
        }
        const again=await Promise.all(files.map(f=>openJournal(f)));
        const patch=[[] as number[],[] as number[]];
        const mixedRead=[[] as number[],[] as number[]];
        try{
            let r=again[0].startup.revision;
            for(let i=0;i<40;i++){
                let expected:Document[]|undefined;
                for(const k of i%2?[1,0]:[0,1]){
                    const start=performance.now();
                    if(i%10===0){
                        const x=await again[k].commit(r,[{patch:{id:String(docs[2].id),set:{updated:1900000000000+r}}}]);
                        const ms=performance.now()-start;
                        assert.equal(x.revision,r+1);
                        patch[k].push(ms);
                    }else{
                        const x=await again[k].range("time",q);
                        const ms=performance.now()-start;
                        if(expected)assert.deepEqual(x.records,expected);else expected=x.records;
                        mixedRead[k].push(ms);
                    }
                }
                if(i%10===0)r++;
            }
        }finally{await Promise.all(again.map(d=>d.close()));}
        output.push({target,tailBytes:used,revision:reference.revision,openAndFirstMs:opens.map(timings),warmRangeMs:warm.map(timings),mixedReadMs:mixedRead.map(timings),mixedPatchMs:patch.map(timings)});
    }
    const db=await openJournal(files[1]);
    try{
        const before=(await stat(files[1])).size;
        await assert.rejects(db.commit(db.startup.revision,[{put:{id:"overflow",pad:"x".repeat(1<<20)}}]),/tail is full/);
        assert.equal((await stat(files[1])).size,before);
    }finally{await db.close();}
    console.log(JSON.stringify({rows:docs.length,fixtureSha256:digest,normalizedSha256,order:["J3","J5"],baseSizes,cap,syntheticEdits:edits,tiers:output,platform:process.platform,arch:process.arch,node:process.version},null,2));
}finally{await rm(dir,{force:true,recursive:true});}
