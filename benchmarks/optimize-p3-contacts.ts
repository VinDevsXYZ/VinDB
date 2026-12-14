import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {gzipSync} from "node:zlib";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { formatVDONCatalog, openPagedSync, packPagedVDON, verifyPacked, compressPagedVDON, expandPagedVDON } from "../src/api.ts";
const [input,baseline,resultPath,ns="5000,50000,200000,500000"]=process.argv.slice(2);
const old=(await import(pathToFileURL(resolve(baseline)).href)).openPagedSync;
const raw=await readFile(input), original=JSON.parse(raw.toString());
assert.equal(original.length,50000);
const root=await mkdtemp(join(tmpdir(),"vindb-opt-paired-"));
const report={fixtureSha256:createHash("sha256").update(raw).digest("hex"),node:process.version,platform:platform(),arch:arch(),baseline:"de41388",growth:"preserve 50k original documents, replace extra contact emails and phone strings deterministically",method:"Single process, same immutable file for both readers, warmed filesystem, exact deep checks outside timers, rotating interleaved order. SQLite read-only with requested mmap=256MiB, INTEGER PRIMARY KEY; one prepared query for point or batch. Candidate batch timings use opt-in findMany strategy index; baseline uses input order.",results:[]};
const q=raw=>{const v=raw.slice().sort((a,b)=>a-b);return {n:v.length,p50:v[Math.ceil(v.length*.5)-1],p95:v[Math.ceil(v.length*.95)-1],p99:v[Math.ceil(v.length*.99)-1]}};
function seq(n){let x=n^0x49537a2d;return m=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)%m;};}
try{
for (const n of ns.split(",").map(Number)){
 const rows=Array.from({length:n},(_,i)=>{
  if(i<original.length)return original[i];
  const id=i+1, source=original[i%original.length];
  const tag=createHash("sha256").update(report.fixtureSha256+":"+id).digest("hex");
  const phone=(BigInt("0x"+tag.slice(0,16))%10000000000n).toString().padStart(10,"0");
  return {...source,id,email:tag.slice(0,18)+"@example.com",phone:"("+phone.slice(0,3)+") "+phone.slice(3,6)+"-"+phone.slice(6)};
 });
 const oracle=new Map(rows.map(r=>[r.id,r]));
 const txt=join(root,"data.vdon"), packed=join(root,"data.vindb"), sql=join(root,"data.sqlite"), p3=join(root,"small.vindb"), recovered=join(root,"recovered.vindb");
 await writeFile(txt,await formatVDONCatalog([{collection:"Contacts",idField:"id",records:rows}]));
 await packPagedVDON(txt,packed); assert.equal((await verifyPacked(packed)).records,n);
 await compressPagedVDON(packed,p3);assert.equal((await verifyPacked(p3)).records,n);
 await expandPagedVDON(p3,recovered);
 const rawP2=await readFile(packed);assert(rawP2.equals(await readFile(recovered)),"exact P2 recovery");
 const writeDB=new DatabaseSync(sql);writeDB.exec("CREATE TABLE contacts(id INTEGER PRIMARY KEY,doc TEXT NOT NULL);BEGIN");
 const insert=writeDB.prepare("INSERT INTO contacts VALUES(?,?)");for(const r of rows)insert.run(r.id,JSON.stringify(r));writeDB.exec("COMMIT");writeDB.close();
 const wrap=(open, file=packed, indexed=false)=>()=>{const db=open(file),table=db.collection("Contacts");
   return{point:id=>table.findUnique(id),batch:ids=>indexed?table.findMany(ids,{strategy:"index"}):table.findMany(ids),close:()=>db.close(),stats:()=>db.readStats()};};
 function sqlOpen(){const s=new DatabaseSync(sql,{readOnly:true});const mmap=s.prepare("PRAGMA mmap_size=268435456").get().mmap_size;assert(mmap>0);const point=s.prepare("select doc from contacts where id=?");
  return{point:id=>{const r=point.get(id);return r?JSON.parse(r.doc):null;},batch:ids=>{throw Error("prepare batch before timings");},bprep:size=>{const query=s.prepare("select id,doc from contacts where id in ("+Array(size).fill("?").join(",")+")");return ids=>{const m=new Map(query.all(...ids).map(r=>[r.id,JSON.parse(r.doc)]));return ids.map(id=>m.get(id)??null);};},close:()=>s.close()};
 }
 const methods=[["baseline",wrap(old)],["candidate",wrap(openPagedSync,packed,true)],["P3",wrap(openPagedSync,p3,true)],["SQLite mmap",sqlOpen]].map(([k,open])=>({k,open,ms:[],us:[],b:{32:[],64:[],256:[]}}));
 const rng=seq(n), pick=()=>rows[rng(n)].id; const opening=Array.from({length:100},pick);
 const order=i=>methods.map((_,j)=>methods[(i+j)%methods.length]);
 for(const [i,id]of opening.entries())for(const m of order(i)){
   const start=performance.now();const r=m.open();try{const x=r.point(id);m.ms.push(performance.now()-start);assert.deepEqual(x,oracle.get(id));}finally{r.close()}
 }
 const diag=Object.fromEntries(methods.filter(m=>m.k!=="SQLite mmap").map(m=>{const r=m.open();try{return[m.k,r.stats()]}finally{r.close()}}));
 for(const m of methods){m.r=m.open();m.batch=Object.fromEntries([32,64,256].map(k=>[k,m.r.bprep?m.r.bprep(k):m.r.batch]));}
 try{
  for(let i=0;i<3200;i++){const id=(i%10<8)?pick():-i-1;for(const m of order(i)){const start=performance.now();const x=m.r.point(id);const elapsed=(performance.now()-start)*1000;assert.deepEqual(x,oracle.get(id)??null);if(i>=500)m.us.push(elapsed);}}
  for(const k of [32,64,256])for(let i=0;i<170;i++){
    const ids=Array.from({length:k},(_,j)=>j%20===0?-j-1:pick()), expected=ids.map(id=>oracle.get(id)??null);
    for(const m of order(i)){const start=performance.now();const x=m.batch[k](ids);const elapsed=(performance.now()-start)*1000;assert.deepEqual(x,expected);if(i>=30)m.b[k].push(elapsed);}
  }
 }finally{for(const m of methods)m.r.close();}
 const result={rows:n,snapshotBytes:(await stat(packed)).size,p3Bytes:(await stat(p3)).size,packedGzipOnlyBytes:gzipSync(rawP2,{level:9}).length,sqliteBytes:(await stat(sql)).size,openStats:diag,engines:Object.fromEntries(methods.map(m=>[m.k,{firstMs:q(m.ms),pointUs:q(m.us),batchesUs:Object.fromEntries(Object.entries(m.b).map(([k,v])=>[k,q(v)]))}]))};
 report.results.push(result); await writeFile(resultPath,JSON.stringify(report,null,2)+"\n"); console.log(JSON.stringify(result));
 for(const f of [txt,packed,sql,p3,recovered])await rm(f);
}
}finally{await rm(root,{recursive:true,force:true});}

