import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildVDON, migrateV1, openVDON } from "../src/api.ts";
import { createVindbCollectionFile, encodeVindbFile } from "../src/index.ts";
import { VinDB } from "../src/legacy.ts";

test("production format migration preserves missing, null, Unicode, escapes, nested values and typed tags", async () => {
    const root = await mkdtemp(join(tmpdir(),"vindb-test-"));
    try {
        const rows = Array.from({length:40},(_,i)=>({id:String(i),role:"environment developer",nested:[true,false,{"x":"Bob's 🪐 \"studio\" \t \\ '\\", n:3.14}],...(i===0?{}:{value:null}),long:{$bigint:"9007199254740993"}}));
        const input = join(root,"original.vindb");
        const output = join(root,"v2");
        const orig = encodeVindbFile(createVindbCollectionFile({collection:"Profiles",records:rows}));
        await writeFile(input,orig);
        assert.equal(await migrateV1({input,output}),40);
        assert.equal(await readFile(input,"utf8"),orig);
        const data=await readFile(join(output,"data.vdon"),"utf8");
        assert.match(data,/Profiles\(id, long, nested, role, value\)/);
        assert.match(data,/\^2 =/);
        assert.match(data,/\?/);
        const db=await openVDON(output);
        try {
            assert.deepEqual(await Promise.all([db.findUnique("0"),db.findUnique("1"),db.findUnique("404")]),[rows[0],rows[1],null]);
        } finally { await db.close(); }
        const fresh=await openVDON(output);
        try {assert.deepEqual(await fresh.findUnique("39"),rows[39]);} finally {await fresh.close();}
        await assert.rejects(buildVDON(output,{collection:"Profiles",idField:"id",records:[]}));
        const edited=data.replace("(\'0\'","(\'9\'");
        assert.notEqual(edited,data);
        await writeFile(join(output,"data.vdon"),edited);
        const corrupt=await openVDON(output);
        try {await assert.rejects(corrupt.findUnique("0"),/checksum mismatch/);} finally {await corrupt.close();}
    } finally {await rm(root,{recursive:true,force:true});}
});

test("extracted v1 query engine writes and reads the original sharded data on reopen", async () => {
    const root=await mkdtemp(join(tmpdir(),"vindb-legacy-"));
    try {
        const options={rootDir:root,models:[{name:"Profile",fields:[{name:"id",kind:"scalar" as const,type:"String",isId:true,isUnique:true,isList:false,isRequired:true,hasDefaultValue:false},{name:"displayName",kind:"scalar" as const,type:"String",isId:false,isUnique:false,isList:false,isRequired:true,hasDefaultValue:false}]}]};
        const db=new VinDB(options);
        const row={id:"x",displayName:"Synthetic Profile"};
        assert.deepEqual((await db.execute("Profile","create",{data:row})).result,row);
        await db.flushPendingPersists();
        const reopened=new VinDB(options);
        assert.deepEqual((await reopened.execute("Profile","findUnique",{where:{id:"x"}})).result,row);
        const output=join(root,"converted");
        assert.equal(await migrateV1({input:join(root,"live","Profile"),output,sharded:true}),1);
        const reader=await openVDON(output);
        try {assert.deepEqual(await reader.findUnique("x"),row);}finally{await reader.close();}
    } finally {await rm(root,{recursive:true,force:true});}
});
