import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { compactCatalogJournal, createCatalogJournal, openCatalogJournal } from "../src/api.ts";
const rows = 10_000;
const dir = await mkdtemp(join(tmpdir(),"vindb-catalog-checkpoint-bench-"));
const schema = [{collection:"Contacts",idField:"id",indexes:["epoch"]},{collection:"Devices",idField:"id",indexes:["epoch"]}];
const source = join(dir,"source.vj"), compact = join(dir,"compact.vj");
try {
    await createCatalogJournal(source,schema);
    const db=await openCatalogJournal(source);
    let rev=0;
    try {
        for(let start=0;start<rows;start+=500){
            await db.commit(rev++,schema.map(({collection})=>({collection,changes:Array.from({length:500},(_,i)=>({put:{id:start+i,epoch:0,label:collection+" item "+(start+i)}}))})));
        }
        for(let epoch=1;epoch<=500;epoch++){
            const start=(epoch*197)%(rows-100);
            await db.commit(rev++,schema.map(({collection})=>({collection,changes:Array.from({length:100},(_,i)=>({patch:{id:start+i,set:{epoch}}}))})));
        }
    } finally { await db.close(); }
    const t=performance.now();
    const report=await compactCatalogJournal(source,compact);
    const compactMs=performance.now()-t;
    assert.equal(report.revision,rev);
    assert.equal(report.records,rows*2);
    const times: number[][]=[[],[]];
    for(let trial=0;trial<7;trial++){
        for(const i of trial%2===0?[0,1]:[1,0]){
            const t=performance.now();
            const opened=await openCatalogJournal([source,compact][i]);
            try {
                const result=await opened.getMany(schema.map(({collection})=>({collection,id:(500*197)%(rows-100)})));
                times[i].push(performance.now()-t);
                assert.equal(result.revision,rev);
                assert.ok(result.records.every(row=>row?.epoch===500));
            } finally { await opened.close(); }
        }
    }
    console.log(JSON.stringify({report,compactMs,historyOpenMs:times[0],checkpointOpenMs:times[1]},null,2));
} finally { await rm(dir,{recursive:true,force:true}); }
