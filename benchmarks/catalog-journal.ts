import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { createCatalogJournal, createJournal, openCatalogJournal, openJournal } from "../src/api.ts";

const schema = [{collection:"Contacts",idField:"id"},{collection:"Devices",idField:"id"}];
const rows = 5_000;
const diverse = process.argv.includes("--diverse");
const sizing = async (files:string[]) => (await Promise.all(files.map(async p=>(await stat(p)).size))).reduce((a,b)=>a+b,0);
const summary = (times:number[]) => {
    times.sort((a,b)=>a-b);
    return {p50:times[Math.floor(times.length*0.5)],p95:times[Math.floor(times.length*0.95)]};
};
const measure = async (count:number,work:(i:number)=>Promise<void>)=>{
    const times:number[] = [];
    for(let i=0;i<count;i++){
        const t = performance.now();
        await work(i);
        times.push((performance.now()-t)*1000);
    }
    return summary(times);
};
const dir = await mkdtemp(join(tmpdir(),"vindb-catalog-bench-"));
const catalogPath = join(dir,"catalog.vj");
const legacyPaths = [join(dir,"contacts.vj"),join(dir,"devices.vj")];
const shared = {provider:"industry".repeat(10),policy:"contact ".repeat(20),terms:["common","valid",true,7]};
try {
    await createCatalogJournal(catalogPath,schema);
    await Promise.all(schema.map((s,i)=>createJournal(legacyPaths[i],s)));
    const db = await openCatalogJournal(catalogPath);
    const baseline = await Promise.all(legacyPaths.map(path=>openJournal(path)));
    const catalog = schema.map(s=>db.collection(s.collection));
    let rev=0;
    try {
        for(let o=0;o<rows;o+=500){
            const groups = schema.map((s,slot)=>({
                collection:s.collection,
                changes:Array.from({length:500},(_,i)=>({put:{id:i+o,code:`${s.collection}-${i+o}`,level:slot,policy:diverse ? {...shared,deviceSerial:`${s.collection}:${i+o}`} : shared}})),
            }));
            await db.commit(rev,groups);
            for (let s=0;s<schema.length;s++) await baseline[s].commit(rev,groups[s].changes);
            rev++;
        }
        const baseBytes = [await sizing([catalogPath]),await sizing(legacyPaths)];
        for(let i=0;i<32;i++){
            const groups = schema.map(s=>({collection:s.collection,changes:Array.from({length:4},(_,j)=>({patch:{id:i*4+j,set:{level:i+2}}}))}));
            await db.commit(rev,groups);
            for (let s=0;s<schema.length;s++) await baseline[s].commit(rev,groups[s].changes);
            rev++;
        }
        const endBytes = [await sizing([catalogPath]),await sizing(legacyPaths)];
        const key = (i:number)=>i*173%rows;
        for(let i=0;i<300;i++){
            await catalog[i%2].get(key(i));
            await baseline[i%2].get(key(i));
        }
        const warmCatalog = await measure(1800,async i=>{
            if ((await catalog[i%2].get(key(i))).record?.id !== key(i)) throw new Error("catalog lookup mismatch");
        });
        const warmLegacy = await measure(1800,async i=>{
            if ((await baseline[i%2].get(key(i))).record?.id !== key(i)) throw new Error("legacy lookup mismatch");
        });
        const batch64 = await measure(120,async i=>{
            const keys = Array.from({length:64},(_,j)=>({collection:schema[j%2].collection,id:key(i*64+j)}));
            const r=await db.getMany(keys);
            if(r.revision!==rev || r.records.some((row,j)=>row?.id!==keys[j].id)) throw new Error("batch lookup mismatch");
        });
        console.log(JSON.stringify({rows:rows*2,diverse,revisions:rev,baseBytes,endBytes,patchTailBytes:endBytes.map((n,i)=>n-baseBytes[i]),warmCatalog,warmLegacy,batch64},null,2));
    } finally {
        await db.close();
        await Promise.all(baseline.map(b=>b.close()));
    }
} finally { await rm(dir,{recursive:true,force:true}); }
