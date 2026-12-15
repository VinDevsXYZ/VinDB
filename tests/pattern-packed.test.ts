import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportPatternJSONL, getPatternPackedRaw, openPatternPacked, packPatternJSONL, verifyPatternPacked } from "../src/api.ts";

test("opt-in pattern snapshot keeps typed IDs and separate null, absence and exact tokens", async () => {
    const temp=await mkdtemp(join(tmpdir(),"vindb-pattern-api-"));
    try {
        const source=join(temp,"input.ndjson"), snapshot=join(temp,"readings.vindb"), exported=join(temp,"back.ndjson");
        await writeFile(source,'{"key":1,"value":null,"exact":-0}\n{"key":"1","exact":3.200e+1}\n{"key":2,"number":9007199254740999}\n');
        const report=await packPatternJSONL(source,snapshot,{collection:"Readings",idField:"key"});
        assert.equal(report.records,3);
        assert.deepEqual(await verifyPatternPacked(snapshot),report);
        await assert.rejects(packPatternJSONL(source,snapshot,{collection:"Readings",idField:"key"}),/already exists/);
        const db=await openPatternPacked(snapshot);
        try {
            assert.equal(db.collection,"Readings");
            assert.equal(db.idField,"key");
            assert.deepEqual(await Promise.all([db.findField(1,"value"),db.findField("1","value"),db.findField(0,"value"),db.findUnique("1")]),
                [{found:true,present:true,value:null},{found:true,present:false},{found:false},{key:"1",exact:32}]);
            assert.deepEqual(await db.findFields([0,1,"1",1],"value"),[{found:false},{found:true,present:true,value:null},{found:true,present:false},{found:true,present:true,value:null}]);
            assert.deepEqual(await db.findMany(["1",0,"1"]),[{key:"1",exact:32},null,{key:"1",exact:32}]);
            assert.deepEqual(await db.findFields([],"value"),[]);
            assert.deepEqual(await db.findFields(new Array(256).fill(0),"value"),new Array(256).fill({found:false}));
            assert.match(await db.readRawBatch([1,2],"number"),/"value":9007199254740999/);
            await assert.rejects(db.findMany(new Array(257).fill(0)),/256/);
            await assert.rejects(db.findMany(new Array(2)),/valid|256/);
            assert.match(await db.readRaw(1,"exact"),/"value":-0/);
            assert.match(await db.readRaw(2,"number"),/"value":9007199254740999/);
            await assert.rejects(db.findField(2,"number"),/safe number range/);
            assert.match(await getPatternPackedRaw(snapshot,'"1"',"exact"),/"value":3.200e\+1/);
        } finally { await db.close(); }
        await assert.rejects(db.findUnique(1),/closed/);
        await exportPatternJSONL(snapshot,exported);
        const ndjson=await readFile(exported,"utf8");
        assert.match(ndjson,/"exact":-0/);
        assert.match(ndjson,/"exact":3.200e\+1/);
        assert.match(ndjson,/"number":9007199254740999/);
        assert.deepEqual(ndjson.trim().split("\n").map(x=>JSON.parse(x).key),[1,"1",2]);
        await assert.rejects(exportPatternJSONL(snapshot,exported),/already exists/);
    } finally { await rm(temp,{recursive:true,force:true}); }
});
