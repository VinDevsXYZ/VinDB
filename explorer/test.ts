import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serve, load, portable, readSource } from "./server.ts";
import { createJournal,openJournal,buildVDON } from "../src/api.ts";

const model=(globalThis as any).VinDBModel;
test("typed and nested filtering, literal dotted keys, statistics, missing vs null",()=>{
  const docs=JSON.parse('[{"key":"1","a":{"b":3},"a.b":42},{"key":1,"a":{"b":2}},{"key":null},{}]');
  for(const [op,value,ids] of [["missing",undefined,[3]],["exists",undefined,[0,1,2]],["eq",null,[2]],["eq","1",[0]],["eq",1,[1]]]){
    assert.deepEqual(model.select(docs,[{path:["key"],op,value}],"",null),(ids as number[]).map(i=>docs[i]));
  }
  assert.equal(model.at(docs[0],["a.b"]),42);
  assert.equal(model.at(docs[0],["a","b"]),3);
  assert.deepEqual(model.select(docs,[{path:["a","b"],op:"gte",value:1}],"",{path:["a","b"],dir:1}),[docs[1],docs[0]]);
  assert.equal(model.stats(docs,{path:["key"]}).present,3);
  assert.equal(model.fields(docs).filter(x=>x.path.length===2).length,1);
  assert.equal(model.at({},["constructor"]),undefined);
  assert.throws(()=>model.parseJSON('[{"id":9007199254740999}]'),/safe JSON/);
  assert.throws(()=>model.parseJSON('[null]'),/JSON object/);
  assert.equal(model.parseJSON('{"One":[],"Two":[{"id":3}]}').length,2);
});

test("VDON text, literal SQL, immutable generation and verified journal read through real engine",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vin-explorer-test-"));
  try{
    const sample={collection:"Assets",idField:"id",records:[{id:1,name:"Forest"}]};
    const gen=join(dir,"catalog"),journal=join(dir,"test.vj");
    await buildVDON(gen,sample);
    assert.deepEqual(await load(gen),[sample]);
    assert.deepEqual(await readSource("assets.vdon",Buffer.from("Assets(id):\n  -\n    id: 1\n    name: 'Forest'\n")),[sample]);
    assert.deepEqual(await readSource("assets.sql",Buffer.from("INSERT INTO Assets (id, name) VALUES (1,'Forest');")),[sample]);
    await createJournal(journal,{collection:"Assets",idField:"id"});
    const db=await openJournal(journal);
    try {await db.commit(0,[{put:sample.records[0]}]);}finally{await db.close();}
    const before=await readFile(journal);
    assert.deepEqual(await load(journal),[sample]);
    assert.deepEqual(before,await readFile(journal));
    await writeFile(journal,before.subarray(0,-1));
    await assert.rejects(load(journal),/incomplete/);
    assert.deepEqual(before.subarray(0,-1),await readFile(journal));
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("server rejects other origins, missing capabilities and unlisted paths",async()=>{
  const {server,url}=await serve();
  try{
    const origin=new URL(url).origin;
    assert.equal((await fetch(origin+"/source")).status,404);
    assert.equal((await fetch(url+"source",{headers:{Origin:"https://example.org"}})).status,404);
    assert.equal((await fetch(url+"unlisted")).status,404);
    assert.equal((await fetch(url+"source")).headers.get("cache-control"),"no-store");
    const post={method:"POST",headers:{"Content-Type":"application/octet-stream"},body:"A(id):\n  -\n    id: 1"};
    assert.equal((await fetch(url+"read.vdon",post)).status,404);
    const res=await fetch(url+"read.vdon",{...post,headers:{...post.headers,Origin:origin}});
    assert.equal(res.status,200);
    assert.equal((await res.json())[0].records[0].id,1);
    const offline=await portable();
    assert.doesNotMatch(offline,/<script[^>]+src=/);
    assert.match(offline,/data-portable="true"/);
  }finally{server.close();}
});
