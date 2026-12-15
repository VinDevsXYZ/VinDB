import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { packIndexedJSON, formatVDONPositionalCatalog, openPagedSync, openPacked, openPackedBytes, packVDON, packPagedVDON, packPagedJSON, parseVDONCatalog, unpackVDON, verifyPacked, protectFile, recoverFile } from "../src/api.ts";

async function fixture(fn:(dir:string)=>Promise<void>){
    const root=await mkdtemp(join(tmpdir(),"vindb-packed-"));
    try{await fn(root);}finally{await rm(root,{recursive:true,force:true});}
}
const source=`^2 = {'label': 'Material item', 'tags': ['catalog', 'demo'], 'price': 50}

Items(id):
  -
    id: 1
    item: ^2
    optional: None
    value: False
    '__proto__': {'safe': True}
  -
    id: '1'
    item: ^2
    value: True
    answer: -123.456
  -
    id: 'صوت🎵'
    item: ^2_delta({'price': 42})
    answer: 5432100123
    badChar: '�'

Another(slug):
  -
    slug: 'hello'
    item: ^2
  -
    slug: -3
    value: [True, False, None, -1.5e-5, '', {'nested': 98}]

Empty(id):
`;

test("CLI and native TypeScript: editable VDON -> one non-JSON VinDB binary -> indented VDON",()=>fixture(async root=>{
    const input=join(root,"items.vdon"),packed=join(root,"items.vindb"),output=join(root,"new.vdon");
    await writeFile(input,source);
    function cli(...args:string[]){
        const r=spawnSync(process.execPath,["src/cli.ts",...args],{encoding:"utf8"});
        assert.equal(r.status,0,r.stderr);return r.stdout;
    }
    cli("pack",input,packed);
    const raw=await readFile(packed);
    assert.equal(raw.toString("utf8",0,8),"VINDBP1\n");
    assert.equal(raw.includes('"label"'),false);
    assert.equal(raw.includes("Material item"),true);
    assert.deepEqual(JSON.parse(cli("verify-packed",packed)),{records:5,collections:3,bytes:raw.length});
    const snap=await openPacked(packed);
    const data=await parseVDONCatalog(source);
    assert.deepEqual(snap.collections,["Items","Another","Empty"]);
    assert.deepEqual(snap.export(),data);
    const items=snap.collection("Items");
    assert.deepEqual(items.findMany([1,"1","none",1,"صوت🎵"]),[data[0].records[0],data[0].records[1],null,data[0].records[0],data[0].records[2]]);
    assert.deepEqual(snap.collection("Empty").records(),[]);
    assert.equal(snap.collection("Another").findUnique(-3)?.slug,-3);
    assert.throws(()=>items.findUnique(1.5),/safe integer/);
    assert.throws(()=>snap.collection("absent"),/No such collection/);
    assert.equal(Object.hasOwn(items.findUnique(1)!,"__proto__"),true);
    assert.equal(Object.getPrototypeOf(items.findUnique(1)!),Object.prototype);
    const v=items.findUnique("1")!.item as {tags:string[]};v.tags[0]="changed";
    assert.deepEqual(items.findUnique("1"),data[0].records[1]);
    assert.deepEqual(snap.collection("Another").findUnique("hello"),data[1].records[0]);
    snap.close();
    assert.throws(()=>items.findUnique(1),/closed/);
    cli("unpack",packed,output);
    const restored=await readFile(output,"utf8");
    assert.match(restored,/Items\(id\):\n  -\n    id: 1/);
    assert.deepEqual(await parseVDONCatalog(restored),data);
    await assert.rejects(packVDON(input,packed),/file exists/);
    await assert.rejects(unpackVDON(packed,input),/file exists/);
    assert.equal(await readFile(input,"utf8"),source);
    const owned=openPackedBytes(raw);raw.fill(0);
    assert.deepEqual(owned.export(),data);
    owned.close();
}));

test("positional VDON crosses the public compiler without merging missing and null",()=>fixture(async root=>{
    const input=join(root,"typed.vdon"),packed=join(root,"typed.vindb");
    const original=await parseVDONCatalog(source);
    const text=await formatVDONPositionalCatalog(original);
    assert.match(text,/  @columns\(/);
    assert.deepEqual(await parseVDONCatalog(text),original);
    await writeFile(input,text);
    await packPagedVDON(input,packed);
    await verifyPacked(packed);
    const reader=openPagedSync(packed);
    try {
        const items=reader.collection("Items");
        const [numeric,string,absent]=items.findMany([1,"1","absent"]);
        assert.equal(numeric?.optional,null);
        assert.equal(Object.hasOwn(string!,"optional"),false);
        assert.equal(absent,null);
        assert.equal(Object.hasOwn(numeric!,"__proto__"),true);
        assert.deepEqual(reader.export(),original);
    } finally { reader.close(); }
}));

test("two actual FNV32 collisions return exact documents; missing IDs stay missing",()=>fixture(async root=>{
    const a=join(root,"x.vdon"),b=join(root,"x.vindb");
    // Both s:id89533 and s:id488899 have 32-bit fingerprint 2152951883.
    const first="Items(id):\n  -\n    id: 'id89533'\n    x: 1\n";
    await writeFile(a,first+"  -\n    id: 'id488899'\n    x: 2\n");
    await packVDON(a,b);
    const snap=await openPacked(b),c=snap.collection("Items");
    assert.equal(c.findUnique("id89533")?.x,1);
    assert.equal(c.findUnique("id488899")?.x,2);
    snap.close();
    await writeFile(a,first);
    await packVDON(a,b+"2");
    const second=await openPacked(b+"2");
    assert.equal(second.collection("Items").findUnique("id488899"),null);
    second.close();
}));

test("checksum, invalid index and corruption prevent bad export; protected recovery restores exact snapshot",()=>fixture(async root=>{
    const input=join(root,"a.vdon"),packed=join(root,"a.vindb"),bad=join(root,"bad.vindb");
    await writeFile(input,"X(id):\n  -\n    id: 1\n");
    await packVDON(input,packed);
    const b=await readFile(packed),output=join(root,"should-not-exist.vdon");
    const archive=join(root,"a.vdr");
    await protectFile(packed,archive);
    const protectedBytes=await readFile(archive);
    const at=protectedBytes.lastIndexOf(b);
    assert.notEqual(at,-1);protectedBytes[at+8]^=8;
    await writeFile(archive,protectedBytes);
    const recovered=join(root,"recovered.vindb");
    await recoverFile(archive,recovered);
    assert.deepEqual(await readFile(recovered),b);
    for(const offset of [0,12,35,b.length-33,b.length-1]){
        const corrupt=Buffer.from(b);corrupt[offset]^=1;
        await writeFile(bad,corrupt);
        await assert.rejects(openPacked(bad),/packed VinDB/);
        await assert.rejects(verifyPacked(bad));
        await assert.rejects(unpackVDON(bad,output));
        await assert.rejects(stat(output),/ENOENT/);
    }
    // Re-seal a structurally broken index: the checksum alone is not enough.
    // Header 16; collection name 5; field count 4; key name 6; counts 8.
    const index=39;
    b.writeUInt32LE(0xffffffff,index+4);
    createHash("sha256").update(b.subarray(0,-32)).digest().copy(b,b.length-32);
    await writeFile(bad,b);
    await assert.rejects(verifyPacked(bad),/invalid packed row address/);
    await assert.rejects(openPacked(bad),/Invalid packed/);
}));

test("ambiguous or unsafe input never publishes",()=>fixture(async root=>{
    const input=join(root,"bad.vdon"),packed=join(root,"absent.vindb");
    for(const text of ["X(id):\n  -\n    id: 1\n  -\n    id: 1\n","X(id):\n  -\n    id: 1\n    amount: 9007199254740992\n","X(id):\n  -\n    id: 1\n    x: ^8\n"]){
        await writeFile(input,text);
        await assert.rejects(packVDON(input,packed));
        await assert.rejects(stat(packed),/ENOENT/);
    }
}));

test("direct JSON-to-P2 compilation preserves contents and exact input spellings",()=>fixture(async root=>{
    const vdon=join(root,"catalog.vdon"), json=join(root,"catalog.json");
    const legacy=join(root,"legacy.vindb"), direct=join(root,"direct.vindb");
    await writeFile(vdon,source);
    const data=await parseVDONCatalog(source);
    // P2 keeps a decimal's lexical spelling. Match the source's exponent
    // spelling for the byte comparison; separately exercise ordinary JSON.
    await writeFile(json,JSON.stringify(data).replace("-0.000015","-1.5e-5"));
    await packPagedVDON(vdon,legacy);
    await packPagedJSON(json,direct);
    const a=await readFile(legacy), b=await readFile(direct);
    assert.equal(a.subarray(0,8).toString(),"VINDBP2\n");
    assert.deepEqual(b,a);
    const snap=await openPacked(direct);
    try{assert.deepEqual(snap.export(),data);}finally{snap.close();}
    await assert.rejects(packPagedJSON(json,direct),/file exists/);
    const rewritten=join(root,"rewritten.vindb");
    await writeFile(json,JSON.stringify(data));
    await packPagedJSON(json,rewritten);
    const equivalent=await openPacked(rewritten);
    try{assert.deepEqual(equivalent.export(),data);}finally{equivalent.close();}
    await writeFile(json,'[{"collection":"Empty","idField":"id"}]');
    const bad=join(root,"bad.vindb");
    await assert.rejects(packPagedJSON(json,bad),/records array/);
    await assert.rejects(stat(bad),/ENOENT/);
    await writeFile(json,'[{"collection":"Duplicate","idField":"id","records":[{"id":1},{"id":1}]}]');
    await assert.rejects(packPagedJSON(json,bad),/duplicate record ID/);
    await assert.rejects(stat(bad),/ENOENT/);
}));


test("direct JSON compiler publishes verified opt-in P4 without intermediate text",()=>fixture(async root=>{
    const data=[
        {collection:"Points",idField:"id",records:[
            {id:7, payload:"long shared payload",value:[null,1]},
            {id:"7",payload:"long shared payload",value:{"nested":false}},
        ]},
    ];
    const json=join(root,"input.json"),snapshot=join(root,"index.vindb");
    await writeFile(json,JSON.stringify(data));
    await packIndexedJSON(json,snapshot);
    assert.equal((await readFile(snapshot)).subarray(0,8).toString(),"VINDBP4\n");
    assert.equal((await verifyPacked(snapshot)).records,2);
    const view=openPagedSync(snapshot);
    try {
        assert.deepEqual(view.collection("Points").findMany(["7",7,"missing"]),[data[0].records[1],data[0].records[0],null]);
    } finally { view.close(); }
    await assert.rejects(packIndexedJSON(json,snapshot),/file exists/);
}));
