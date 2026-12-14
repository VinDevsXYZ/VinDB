import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { formatVDONCatalog, openPagedSync, packPagedVDON } from "../src/api.ts";

const baseline = process.argv[2];
if (!baseline) throw Error("Usage: node benchmarks/p2-cache-paired.ts BASELINE/src/packed.ts");
const {openPagedSync: baselineReader} = await import(pathToFileURL(resolve(baseline)).href);
const count=54888, dir=await mkdtemp(join(tmpdir(),"vindb-cache-paired-"));
const ids=Array.from({length:2400},(_,i)=>i*137%count);
const source=join(dir,"catalog.vdon"), packed=join(dir,"catalog.vindb"), sql=join(dir,"catalog.sqlite");
const rows=Array.from({length:count},(_,i)=>({
    id:`asset-${i}`,name:`Asset ${i}`,
    metadata:{kind:["material","mesh","audio"][i%3],license:"synthetic fixture only",tags:["catalog","demo"],version:1},
    published:i%5!==0,price:i%11===0?null:i%2000,
}));
const catalog={collection:"GameCatalog",idField:"id",records:rows};
function percentiles(samples:number[]){
    const a=[...samples].sort((x,y)=>x-y);
    return Object.fromEntries([50,95,99].map(p=>["p"+p,Number(a[Math.ceil(a.length*p/100)-1].toFixed(3))]));
}
function permutations<T>(xs:T[]):T[][]{
    if(!xs.length)return [[]];
    return xs.flatMap((x,i)=>permutations(xs.filter((_,j)=>j!==i)).map(p=>[x,...p]));
}
function fromPacked(open:typeof openPagedSync){
    const db=open(packed), table=db.collection(catalog.collection);
    return {read:table.findUnique,close:db.close};
}
let sqliteVersion;
let mmapBytes=0;
function fromSQLite(mmap:boolean) {
    const db=new DatabaseSync(sql,{readOnly:true});
    if(mmap){
        db.exec("PRAGMA mmap_size=268435456");
        mmapBytes=Number(db.prepare("PRAGMA mmap_size").get()?.mmap_size ?? 0);
    }
    const q=db.prepare("SELECT doc FROM catalog WHERE id=?");
    return {read(id:string){const r=q.get(id);return r?JSON.parse(String(r.doc)):null;},close(){db.close();}};
}
try{
    await writeFile(source,await formatVDONCatalog([catalog]));
    await packPagedVDON(source,packed);
    const build=new DatabaseSync(sql);
    try{
        sqliteVersion=build.prepare("SELECT sqlite_version() AS v").get()?.v;
        build.exec("CREATE TABLE catalog(id TEXT PRIMARY KEY,doc TEXT) WITHOUT ROWID;BEGIN");
        const insert=build.prepare("INSERT INTO catalog VALUES(?,?)");
        for(const row of rows)insert.run(row.id,JSON.stringify(row));
        build.exec("COMMIT");
    }finally{build.close();}
    const methods={
        alpha4:()=>fromPacked(baselineReader),cacheCandidate:()=>fromPacked(openPagedSync),
        sqlite:()=>fromSQLite(false),sqliteMmap:()=>fromSQLite(true),
    };
    const all=Object.keys(methods) as (keyof typeof methods)[];
    const orders=permutations(all);
    const samples=()=>Object.fromEntries(all.map(key=>[key,[] as number[]])) as Record<keyof typeof methods,number[]>;
    const first=samples(),hit=samples(),miss=samples();
    // All 24 orders x 20, plus 96 untimed startup trials per reader.
    for(let i=-96;i<480;i++){
        const ord=orders[(i+96)*5%orders.length];
        const expected=rows[ids[(i+96)*17%ids.length]];
        for(const key of ord){
            const t=performance.now(),reader=methods[key](),got=reader.read(expected.id),elapsed=performance.now()-t;
            try{assert.deepEqual(got,expected);if(i>=0)first[key].push(elapsed);}finally{reader.close();}
        }
    }
    const readers=Object.fromEntries(all.map(key=>[key,methods[key]()])) as Record<keyof typeof methods, ReturnType<typeof fromPacked>>;
    try{
        for(const r of Object.values(readers)){
            for(const row of rows)assert.deepEqual(r.read(row.id),row);
            assert.equal(r.read("missing-id"),null);
        }
        for(let pass=0;pass<8;pass++){
            for(const key of orders[pass*5%orders.length]){
                const r=readers[key];
                for(let i=0;i<ids.length;i++){
                    const expected=rows[ids[i]];
                    const omit=i%5===0,id=omit?"invalid-"+expected.id:expected.id;
                    const t=performance.now(),got=r.read(id),elapsed=(performance.now()-t)*1000;
                    assert.deepEqual(got,omit?null:expected);
                    (omit?miss:hit)[key].push(elapsed);
                }
            }
        }
    }finally{for(const r of Object.values(readers))r.close();}
    const summarize=(set:ReturnType<typeof samples>)=>Object.fromEntries(all.map(key=>[key,percentiles(set[key])]));
    console.log(JSON.stringify({host:`${platform()}-${arch()}`,node:process.version,sqlite:sqliteVersion,
        fixture:count,openTrialsPerReader:480,warmTrialsPerReader:19200,cacheCondition:"OS page cache not flushed; one Node process; opens rotate all orderings; correctness checks outside timing",
        sqliteMmapBytes:mmapBytes,openAndFirstMs:summarize(first),warmHitUs:summarize(hit),warmMissUs:summarize(miss)},null,2));
}finally{await rm(dir,{recursive:true,force:true});}
