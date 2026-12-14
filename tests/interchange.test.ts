import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromSQL, toSQL, openVDON, exportVDON, parseVDONText, formatVDONText } from "../src/api.ts";
const records=[{id:1,name:"O'Neill",active:true,meta:{tags:["one",""],version:2}},{id:"1",name:"Text ID",active:false,meta:null},{id:2,name:"None\0",active:false}];
const input={collection:"Profile",idField:"id",records};
test("portable SQL output executes in SQLite and reimports with types and missing fields intact",()=>{
    const sql=toSQL(input);
    const actual=new DatabaseSync(":memory:");
    try{
        actual.exec(sql);
        const result=actual.prepare('SELECT typeof(id) AS type, count(*) AS total FROM Profile GROUP BY typeof(id) ORDER BY type').all();
        assert.deepEqual(result.map(r=>[r.type,r.total]),[["integer",2],["text",1]]);
    }finally{actual.close();}
    assert.deepEqual(fromSQL(sql),input);
    assert.throws(()=>fromSQL('CREATE TABLE A (id INT); SELECT * FROM A;'),/only literal/i);
    assert.throws(()=>fromSQL("INSERT INTO A (id) VALUES (9007199254740993);"),/safe JSON range/);
    assert.deepEqual(fromSQL("CREATE TABLE Event (id INT PRIMARY KEY, label TEXT); INSERT INTO Event VALUES (1, NULL), (2, 'note');").records,[{id:1,label:null},{id:2,label:"note"}]);
});
test("handwritten indented VDON imports using only literals",async()=>{
    assert.deepEqual(await parseVDONText("Profile(id):\n  -\n    id: 3\n    name: 'Maya'\n    active: True\n    extra: None\n"),{collection:"Profile",idField:"id",records:[{id:3,name:"Maya",active:true,extra:null}]});
    assert.deepEqual(await parseVDONText(await formatVDONText(input)),input);
    await assert.rejects(parseVDONText("Profile(id):\n  -\n    id: 1\n    id: 2\n"),/duplicate field/);
});
test("all six CLI directions preserve documents end to end",async()=>{
    const root=await mkdtemp(join(tmpdir(),"vdon-cli-"));
    try {
        const run=(...args:string[])=>{const result=spawnSync(process.execPath,["src/cli.ts",...args],{encoding:"utf8"});assert.equal(result.status,0,result.stderr);};
        const f=(name:string)=>join(root,name);
        await writeFile(f("profiles.json"),JSON.stringify(records));
        run("from-json",f("profiles.json"),f("gen1"),"Profile");
        run("to-sql",f("gen1"),f("profiles.sql"));
        run("from-sql",f("profiles.sql"),f("gen2"));
        run("to-text",f("gen2"),f("profiles.vdon"));
        run("from-text",f("profiles.vdon"),f("gen3"));
        run("to-json",f("gen3"),f("roundtrip.json"));
        const exported=JSON.parse(await readFile(f("roundtrip.json"),"utf8"));
        assert.equal(exported.length,records.length);
        for(const row of exported) assert.deepEqual(row,records.find(r=>r.id===row.id));
        assert.equal((await exportVDON(f("gen3"))).collection,"Profile");
        const db=await openVDON(f("gen3"));
        try { assert.deepEqual(await db.findUnique(1),records[0]);assert.deepEqual(await db.findUnique("1"),records[1]); }
        finally {await db.close();}
    } finally {await rm(root,{recursive:true,force:true});}
});
