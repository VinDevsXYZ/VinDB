import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJournal, openJournal } from "../src/api.ts";

async function fixture(run:(path:string)=>Promise<void>){
    const dir=await mkdtemp(join(tmpdir(),"vindb-range-"));
    try{
        const path=join(dir,"journal.vj");
        await createJournal(path,{collection:"Items",idField:"id",indexes:["rank","tag"]});
        await run(path);
    }finally{await rm(dir,{recursive:true,force:true});}
}

test("journal ranges sort typed values, exclude missing fields and use stable ties",()=>fixture(async path=>{
    const db=await openJournal(path);
    const fixtureRows=[
        {id:3,rank:10},{id:"num-2",rank:2},{id:"num-neg",rank:-1},
        {id:1,rank:2},{id:"1",rank:2},{id:"text-10",rank:"10"},
        {id:"text-2",rank:"2"},{id:"a",rank:"a"},{id:"amp",rank:"&"},
        {id:"null",rank:null},{id:"false",rank:false},{id:"true",rank:true},
        {id:"missing"},
    ];
    try{
        await db.commit(0,fixtureRows.map(put=>({put})));
        const all=await db.range("rank");
        assert.deepEqual(all.records.map(r=>r.id),["null","false","true","num-neg",1,"1","num-2",3,"amp","text-10","text-2","a"]);
        assert.equal(all.next,null);
        const desc=(await db.range("rank",{order:"desc"})).records.map(r=>r.id);
        assert.deepEqual(desc,all.records.map(r=>r.id).reverse());
        assert.deepEqual((await db.range("rank",{gte:2,lt:10})).records.map(r=>r.id),[1,"1","num-2"]);
        assert.deepEqual((await db.range("rank",{gt:2,lte:10})).records.map(r=>r.id),[3]);
        assert.deepEqual((await db.range("rank",{gt:10})).records,[]);
        assert.deepEqual((await db.range("rank",{gte:10,lt:2})).records,[]);
        assert.deepEqual((await db.range("rank",{lt:2})).records.map(r=>r.id),["num-neg"]);
        assert.deepEqual((await db.range("rank",{gte:"&",lt:"2"})).records.map(r=>r.id),["amp","text-10"]);
        assert.deepEqual((await db.range("rank",{gte:null,lte:null})).records.map(r=>r.id),["null"]);
        assert.deepEqual((await db.range("rank",{gt:false})).records.map(r=>r.id),["true"]);
        await assert.rejects(db.range("other"),/index not found/);
        await assert.rejects(db.range("rank",{gte:2,lte:"2"}),/same type/);
        await assert.rejects(db.range("rank",{gt:2,gte:2}),/one bound/);
        await assert.rejects(db.range("rank",{limit:0}),/limit/);
    }finally{await db.close();}
}));

test("range pages preserve ties and reject modified, stale, cross-query and reopened cursors",()=>fixture(async path=>{
    let db=await openJournal(path);
    let closedToken:string;
    try{
        await db.commit(0,Array.from({length:9},(_,i)=>({put:{id:"x"+i,rank:i%2,tag:"a"}})));
        for(const order of ["asc","desc"] as const){
            const full=(await db.range("rank",{gte:0,order})).records;
            const seen=[];
            let after:string|undefined;
            do{
                const page=await db.range("rank",{gte:0,order,limit:2,...after&&{after}});
                assert.equal(page.revision,1);
                seen.push(...page.records);
                after=page.next??undefined;
            }while(after);
            assert.deepEqual(seen,full);
        }
        const token=(await db.range("rank",{limit:2})).next!;
        assert.ok(token);
        const bad= (token.startsWith("A")?"B":"A")+token.slice(1);
        await assert.rejects(db.range("rank",{after:bad}),/cursor/);
        await assert.rejects(db.range("rank",{after:token,order:"desc"}),/cursor/);
        await assert.rejects(db.range("rank",{after:token,gte:null}),/cursor/);
        await assert.rejects(db.range("tag",{after:token}),/cursor/);
        assert.equal((await db.range("rank",{after:token,limit:3})).records.length,3);
        await db.commit(1,[{patch:{id:"x0",set:{rank:5}}}]);
        await assert.rejects(db.range("rank",{after:token}),/stale/);
        assert.deepEqual((await db.range("rank",{gte:4})).records.map(r=>r.id),["x0"]);
        closedToken=(await db.range("rank",{limit:2})).next!;
    }finally{await db.close();}
    db=await openJournal(path);
    try{
        await assert.rejects(db.range("rank",{after:closedToken!}),/cursor/);
        assert.deepEqual((await db.range("rank",{gte:4})).records.map(r=>r.id),["x0"]);
    }finally{await db.close();}
}));
