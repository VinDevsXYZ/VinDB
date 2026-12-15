import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal, openJournal, pageJournal } from "../src/api.ts";

const dir=await mkdtemp(join(tmpdir(),"vindb-auto-compact-bench-"));
try{
    const seed=join(dir,"seed.vj");
    await createJournal(seed,{collection:"Rows",idField:"id",indexes:["rank"]});
    const init=await openJournal(seed);
    try {
        await init.commit(0,Array.from({length:500},(_,i)=>({put:{id:String(i),rank:i}})));
    } finally { await init.close(); }
    const output=[];
    const pad="x".repeat(1500<<10);
    for(let rep=0;rep<7;rep++){
        const path=join(dir,"trial-"+rep+".vj");
        await pageJournal(seed,path);
        const j=await openJournal(path,undefined,{autoCompact:true});
        try {
            const ordinary=[];
            for(let rev=1;rev<=5;rev++) {
                const mark=performance.now();
                await j.commit(rev,[{patch:{id:"0",set:{pad,rank:rev+500}}}]);
                ordinary.push(performance.now()-mark);
            }
            const before=await stat(path);
            const mark=performance.now();
            const commit=await j.commit(6,[{patch:{id:"0",set:{pad,rank:1_000}}}]);
            const rotating=performance.now()-mark;
            const after=await stat(path);
            assert.equal(commit.revision,7);
            assert.notEqual(after.ino,before.ino);
            assert.equal((await j.find("rank",1_000)).total,1);
            assert.equal((await j.get("0")).record?.pad,pad);
            output.push({ordinaryMs:ordinary,rotatingMs:rotating,beforeBytes:before.size,afterBytes:after.size});
        } finally{await j.close();}
    }
    console.log(JSON.stringify({platform:process.platform,arch:process.arch,node:process.version,rows:500,output},null,2));
}finally{await rm(dir,{recursive:true,force:true});}
