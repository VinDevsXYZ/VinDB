import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildVDON, openVDON } from "../src/api.ts";

test("batched reads match individual reads, preserving duplicates, missing and typed IDs", async()=>{
    const root=await mkdtemp(join(tmpdir(),"vindb-batch-"));
    try {
        const path=join(root,"data");
        const records=[{id:1,price:2},{id:"1",price:3},{id:"other",price:null}];
        await buildVDON(path,{collection:"Items", idField:"id", records});
        const db=await openVDON(path);
        try {
            const ids=["1",1,"missing","1","other"];
            assert.deepEqual(await db.findMany(ids),[records[1],records[0],null,records[1],records[2]]);
            assert.deepEqual(await db.findMany(ids),await Promise.all(ids.map(id=>db.findUnique(id))));
            assert.deepEqual(await db.findMany([]),[]);
            await assert.rejects(db.findMany(Array(257).fill("1")), /256/);
            await assert.rejects(db.findMany(["1",1.5]), /safe integer/);
            assert.deepEqual(await db.findUnique("1"),records[1]);
        }finally{await db.close();}
        await assert.rejects(db.findMany(["1"]), /closed/);
    }finally{await rm(root,{recursive:true,force:true});}
});
