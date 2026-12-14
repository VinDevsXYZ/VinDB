import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactJournal, createJournal, openJournal } from "../src/api.ts";

const commits = Number(process.argv[2] ?? 3000);
if (!Number.isSafeInteger(commits) || commits < 128 || commits > 100000) throw Error("Use 128 to 100000 commits");
const liveRecords=128;
const dir=await mkdtemp(join(tmpdir(),"vindb-bench-checkpoint-"));
try {
    const source=join(dir,"source.vj"), compacted=join(dir,"checkpoint.vj");
    await createJournal(source,{collection:"Records",idField:"id",indexes:["group"]});
    const db=await openJournal(source);
    try {
        for(let revision=0;revision<commits;revision++){
            const id=revision%liveRecords;
            await db.commit(revision,[{put:{id,version:revision+1,group:id%4,data:"abcdefgh".repeat(48)}}]);
        }
    } finally {await db.close();}
    const start=performance.now();
    const sizes=await compactJournal(source,compacted);
    const compactMs=performance.now()-start;
    const samples={source:[] as number[],compacted:[] as number[]};
    for(let pair=0;pair<45;pair++){
        const order=pair%2?["compacted","source"] as const:["source","compacted"] as const;
        for(const name of order){
            const t=performance.now();
            const reader=await openJournal(name==="source"?source:compacted);
            try {
                const found=await reader.get((commits-1)%liveRecords);
                const ms=performance.now()-t;
                assert.equal(reader.startup.revision,commits);
                assert.equal(found.revision,commits);
                assert.equal(found.record?.version,commits);
                if(pair>=5)samples[name].push(ms);
            } finally {await reader.close();}
        }
    }
    function stats(values:number[]){
        const sorted=values.toSorted((a,b)=>a-b);
        const q=(fraction:number)=>Number(sorted[Math.ceil(sorted.length*fraction)-1].toFixed(3));
        return {samples:values.length,p50Ms:q(.5),p95Ms:q(.95)};
    }
    console.log(JSON.stringify({commits,liveRecords,...sizes,compactMs:Number(compactMs.toFixed(3)),openToFirst:{source:stats(samples.source),compacted:stats(samples.compacted)},runtime:{platform:process.platform,arch:process.arch,node:process.version}},null,2));
} finally {await rm(dir,{recursive:true,force:true});}
