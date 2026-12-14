import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { buildVDON, exportVDON, formatVDONCatalog, openVDON, parseVDONCatalog } from "../src/api.ts";

const shared={category:"hand-painted ceramic studio equipment",material:"kiln-fired high grade ceramic"};
const rows=Array.from({length:12},(_,i)=>({id:i,item:{...shared,price:100+i}}));
const catalog=[{collection:"Inventory",idField:"id",records:rows.slice(0,6)},{collection:"Storefront",idField:"id",records:rows.slice(6)}];
test("manual footnotes work across collections without mutating the base",async()=>{
    const data=await parseVDONCatalog("^2 = {'label': 'Canvas', 'price': 100}\nStore(id):\n  -\n    id: 1\n    item: ^2\nArchive(id):\n  -\n    id: 2\n    item: ^2_delta({'price': None, 'tags': ['sale', 'art']})\n");
    assert.deepEqual(data[0]?.records,[{id:1,item:{label:"Canvas",price:100}}]);
    assert.deepEqual(data[1]?.records,[{id:2,item:{label:"Canvas",price:null,tags:["sale","art"]}}]);
    await assert.rejects(parseVDONCatalog("Store(id):\n  -\n    id: 1\n    item: ^2\n"),/undefined footnote/);
});
test("automatic factoring uses shared bases only where shorter and survives native indexed reads",async()=>{
    const formatted=await formatVDONCatalog(catalog);
    assert.match(formatted,/\^2 = /);
    assert.match(formatted,/\^2_delta\(\{'price': /);
    assert.equal((formatted.match(/hand-painted ceramic/g)??[]).length,1);
    assert.deepEqual(await parseVDONCatalog(formatted),catalog);
    const root=await mkdtemp(join(tmpdir(),"vdon-delta-"));
    try{
        const file=join(root,"generation");
        await buildVDON(file,{collection:"Inventory",idField:"id",records:rows});
        const body=await readFile(join(file,"data.vdon"),"utf8");
        assert.match(body,/\^2_delta/);
        assert.equal((body.match(/hand-painted ceramic/g)??[]).length,1);
        const db=await openVDON(file);
        try{assert.deepEqual(await db.findUnique(9),rows[9]);}finally{await db.close();}
        const f=join(root,"input.vdon"),g=join(root,"dbs"),o=join(root,"output.vdon");
        await writeFile(f,formatted);
        for(const args of [["from-catalog",f,g],["to-catalog",g,o]]){
            const result=spawnSync(process.execPath,["src/cli.ts",...args],{encoding:"utf8"});
            assert.equal(result.status,0,result.stderr);
        }
        assert.deepEqual(await parseVDONCatalog(await readFile(o,"utf8")),catalog);
        assert.equal((await exportVDON(join(g,"Inventory"))).records.length,6);
    } finally {await rm(root,{recursive:true,force:true});}
});
