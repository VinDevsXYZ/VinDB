import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compactJournal, createJournal, openJournal, verifyJournal } from "../src/api.ts";

test("top-level patches are revision checked, atomic, and stay readable after reopen and compaction",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"vindb-patch-"));
    try {
        const src=join(dir,"source.vj"), copy=join(dir,"copy.vj");
        await createJournal(src,{collection:"Items",idField:"key",indexes:["rank","active"]});
        let db=await openJournal(src);
        try{
            await db.commit(0,[{put:{key:1,rank:1,active:true,nested:{units:4}}},{put:{key:"1",rank:1}}]);
            const before=await readFile(src);
            await assert.rejects(db.commit(0,[{patch:{id:1,set:{rank:2}}}]),/revision conflict/);
            await assert.rejects(db.commit(1,[{patch:{id:1,set:{rank:2}}},{patch:{id:"missing",set:{active:true}}}]),/missing record/);
            await assert.rejects(db.commit(1,[{patch:{id:1,set:{key:2}}}]),/change the ID/);
            await assert.rejects(db.commit(1,[{patch:{id:1,unset:["key"]}}]),/change the ID/);
            await assert.rejects(db.commit(1,[{patch:{id:1,set:{rank:2},unset:["rank"]}}]),/both set and unset/);
            await assert.rejects(db.commit(1,[{patch:{id:1,unset:["rank","rank"]}}]),/repeated/);
            await assert.rejects(db.commit(1,[{patch:{id:1,set:{rank:{not:"scalar"}}}}]),/indexed value/);
            await assert.rejects(db.commit(1,[{patch:{id:1,set:{rank:2}}},{delete:1}]),/duplicate ID/);
            assert.deepEqual(await readFile(src),before);
            assert.equal((await db.find("rank",1)).total,2);
            assert.deepEqual(await db.commit(1,[{patch:{id:1,set:{rank:2},unset:["active"]}},{patch:{id:"1",set:{active:null}}}]),{revision:2});
            assert.deepEqual((await db.get(1)).record,{key:1,rank:2,nested:{units:4}});
            assert.equal((await db.find("active",true)).total,0);
            assert.equal((await db.find("active",null)).total,1);
        }finally{await db.close();}
        assert.deepEqual(await verifyJournal(src),{revision:2,records:2});
        await compactJournal(src,copy);
        db=await openJournal(copy);
        try{
            assert.deepEqual((await db.get(1)).record,{key:1,rank:2,nested:{units:4}});
            assert.deepEqual(await db.commit(2,[{patch:{id:1,set:{rank:3}}}]),{revision:3});
            assert.equal((await db.find("rank",3)).total,1);
        }finally{await db.close();}
    }finally{await rm(dir,{force:true,recursive:true});}
});
