import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildVDON, formatVDONCatalog, openPacked, openVDON, packVDON, protectFile, verifyPacked } from "../src/api.ts";

const count = 54888;
const ids = Array.from({length:2400}, (_,i) => i*137 % count);
const root = await mkdtemp(join(tmpdir(), "vindb-packed-bench-"));
const [text, packed, db, json, generation] = ["catalog.vdon","catalog.vindb","catalog.sqlite","catalog.json","generation"].map(s => join(root,s));
const rows = Array.from({length:count}, (_,i)=>({
    id:`asset-${i}`,name:`Asset ${i}`,
    metadata:{kind:["material","mesh","audio"][i%3],license:"synthetic fixture only",tags:["catalog","demo"],version:1},
    published:i%5!==0,price:i%11===0?null:i%2000,
}));
const input = {collection:"GameCatalog",idField:"id",records:rows};
function stats(values:number[]) {
    const sorted=[...values].sort((a,b)=>a-b);
    return Object.fromEntries([50,95,99].map(p=>[`p${p}`,Number(sorted[Math.ceil(p*sorted.length/100)-1].toFixed(3))]));
}
try {
    await writeFile(text,await formatVDONCatalog([input]));
    await writeFile(json,JSON.stringify(rows));
    const start=performance.now();
    await packVDON(text,packed);
    const compileMs=performance.now()-start;
    const verified=await verifyPacked(packed);
    const protection=await protectFile(packed,join(root,"protected.vdr"));
    assert.equal(verified.records,count);
    await buildVDON(generation,input);
    const builder=new DatabaseSync(db);
    const sqliteVersion=builder.prepare("SELECT sqlite_version() AS version").get()?.version;
    try {
        builder.exec("PRAGMA synchronous=FULL; CREATE TABLE catalog(id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID; BEGIN");
        const insert=builder.prepare("INSERT INTO catalog VALUES(?,?)");
        for(const row of rows) insert.run(row.id,JSON.stringify(row));
        builder.exec("COMMIT");
    }finally{builder.close();}

    const first = { packed:[] as number[], sqlite:[] as number[], jsonMap:[] as number[], legacyGeneration:[] as number[] };
    for(let trial=0;trial<10;trial++){
        const expected=rows[ids[trial]];
        let t=performance.now();
        const snapshot=await openPacked(packed);
        const got=snapshot.collection(input.collection).findUnique(expected.id);
        first.packed.push(performance.now()-t);
        assert.deepEqual(got,expected);snapshot.close();
        t=performance.now();
        const sqlite=new DatabaseSync(db,{readOnly:true});
        const found=JSON.parse(String(sqlite.prepare("SELECT doc FROM catalog WHERE id=?").get(expected.id)?.doc));
        first.sqlite.push(performance.now()-t);
        assert.deepEqual(found,expected);sqlite.close();
        t=performance.now();
        const raw: typeof rows = JSON.parse(await readFile(json,"utf8"));
        const loaded=new Map(raw.map(r=>[r.id,r]));
        const fromMap=loaded.get(expected.id);
        first.jsonMap.push(performance.now()-t);
        assert.deepEqual(fromMap,expected);
        t=performance.now();
        const gen=await openVDON(generation);
        const old=await gen.findUnique(expected.id);
        first.legacyGeneration.push(performance.now()-t);
        assert.deepEqual(old,expected);await gen.close();
    }
    const snapshot=await openPacked(packed), table=snapshot.collection(input.collection);
    for(const row of rows) assert.deepEqual(table.findUnique(row.id),row);
    const legacy=await openVDON(generation);
    const sqlite=new DatabaseSync(db,{readOnly:true});
    try {
        const q=sqlite.prepare("SELECT doc FROM catalog WHERE id=?");
        const raw: typeof rows = JSON.parse(await readFile(json,"utf8"));
        // Both JSON comparators pay the cost of first building an index. The
        // shared-object map has no isolation and is not a database comparison.
        const parsed=new Map(raw.map(r=>[r.id,r]));
        const indexed=new Map(raw.map(r=>[r.id,JSON.stringify(r)]));
        const paths = {
            packed: (id:string) => table.findUnique(id),
            sqlite: (id:string) => JSON.parse(String(q.get(id)?.doc)),
            jsonIndexedFresh: (id:string) => JSON.parse(indexed.get(id)!),
            jsonMapShared: (id:string) => parsed.get(id),
        };
        const samples:Record<string,number[]> = {legacyGeneration:[]};
        const methods=Object.entries(paths);
        for(const [name,get] of methods) {
            samples[name]=[];
            for(const i of ids) assert.deepEqual(get(rows[i].id),rows[i]);
        }
        for(const i of ids) await legacy.findUnique(rows[i].id);
        for(let round=0;round<5;round++){
            for(let j=0;j<methods.length;j++){
                const [name,get]=methods[(round+j)%methods.length];
                for(const i of ids) {
                    const expected=rows[i];
                    const t=performance.now();const got=get(expected.id);const us=(performance.now()-t)*1000;
                    samples[name].push(us);assert.deepEqual(got,expected);
                }
            }
            for(const i of ids) {
                const expected=rows[i];
                const t=performance.now();const got=await legacy.findUnique(expected.id);const us=(performance.now()-t)*1000;
                samples.legacyGeneration.push(us);assert.deepEqual(got,expected);
            }
        }
        console.log(JSON.stringify({
            host:{platform:platform(),arch:arch(),node:process.version,sqlite:sqliteVersion},
            workload:{documents:count,distinctWarmIDs:ids.length,lookupsPerPath:ids.length*5,openTrials:10,allPackedDocumentsVerified:true,
                conditions:"Synthetic catalog. OS cache not purged. Verified immutable packed buffer vs SQLite primary-key statement, existing generation and prebuilt JSON indexes. Only jsonMapShared returns a shared object."},
            bytes:{vdonText:(await stat(text)).size,packedSnapshot:verified.bytes,packedProtectedCopy:protection.archiveBytes,
                sqlite:(await stat(db)).size,minifiedJSON:(await stat(json)).size},
            packFromVDONMs:Number(compileMs.toFixed(3)),
            openAndFirstMs:Object.fromEntries(Object.entries(first).map(([k,n])=>[k,stats(n)])),
            warmedSingleMicroseconds:Object.fromEntries(Object.entries(samples).map(([k,n])=>[k,stats(n)])),
        },null,2));
    }finally{ snapshot.close();sqlite.close();await legacy.close(); }
}finally{ await rm(root,{recursive:true,force:true}); }
