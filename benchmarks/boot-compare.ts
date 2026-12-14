import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir, cpus } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { formatVDONCatalog, openPagedSync, packPagedVDON, verifyPacked, compressPagedVDON } from "../src/api.ts";
const [input, baseline, output, sizes="5000,50000,200000,500000,500000d"] = process.argv.slice(2);
const old = (await import(pathToFileURL(resolve(baseline)).href)).openPagedSync;
const raw=await readFile(input), records=JSON.parse(raw.toString());
assert.equal(records.length,50000);
const digest=createHash("sha256").update(raw).digest("hex");
const root=await mkdtemp(join(tmpdir(),"vindb-boot-lab-"));
const report={fixtureSha256:digest,cpu:cpus()[0]?.model,node:process.version,platform:process.platform,
  method:"Local x64, warm filesystem, same files for each reader; 12 discarded warmups and 72 alternating timed opens. Compare entire first document outside measurement. Data grows with repeated values under new IDs; diversified 500k has deterministic new email/phone values for additional rows. SQLite uses the same JSON contents and an integer primary key, read-only mmap. VinDB stats count successful physical read calls, not OS disk I/O.",results:[]};
const q=x=>{const a=x.slice().sort((a,b)=>a-b);return{n:a.length,p50:a[Math.ceil(a.length*.5)-1],p95:a[Math.ceil(a.length*.95)-1],p99:a.at(-1)}};
try{
for(const spec of sizes.split(",")){
 const diverse=spec.endsWith("d");
 const n=Number(spec.replace("d",""));
 const docs=Array.from({length:n},(_,i)=>{
  if(i<records.length)return records[i];
  const v=records[i%records.length], id=i+1;
  if(!diverse)return {...v,id};
  const token=createHash("sha256").update(digest+":"+id).digest("hex");
  const p=(BigInt("0x"+token.slice(0,16))%10000000000n).toString().padStart(10,"0");
  return {...v,id,email:token.slice(0,18)+"@example.com",phone:"("+p.slice(0,3)+") "+p.slice(3,6)+"-"+p.slice(6)};
 });
 const text=join(root,"data.vdon"), p2=join(root,"data.vindb"), p3=join(root,"small.vindb"), sf=join(root,"data.sqlite");
 await writeFile(text,await formatVDONCatalog([{collection:"Contacts",idField:"id",records:docs}]));
 await packPagedVDON(text,p2); assert.equal((await verifyPacked(p2)).records,n);
 await compressPagedVDON(p2,p3); assert.equal((await verifyPacked(p3)).records,n);
 const w=new DatabaseSync(sf);
 try{w.exec("CREATE TABLE contacts (id INTEGER PRIMARY KEY, doc TEXT NOT NULL); BEGIN"); const put=w.prepare("INSERT INTO contacts VALUES(?,?)"); for(const d of docs)put.run(d.id,JSON.stringify(d));w.exec("COMMIT");}finally{w.close();}
 const v=(f,path,mode)=>()=>{const d=mode?f(path,{dictionaryReadAhead:true}):f(path);return {read:id=>d.collection("Contacts").findUnique(id),metrics:()=>d.readStats(),close:()=>d.close()};};
 const s=()=>{const d=new DatabaseSync(sf,{readOnly:true});d.exec("PRAGMA mmap_size=268435456");const q=d.prepare("SELECT doc FROM contacts WHERE id=?");
  return {read:id=>JSON.parse(q.get(id).doc),metrics:()=>null,close:()=>d.close()};};
 const readers=Object.entries({oldP2:v(old,p2),boundedP2:v(openPagedSync,p2),aheadP2:v(openPagedSync,p2,true),
  oldP3:v(old,p3),boundedP3:v(openPagedSync,p3),aheadP3:v(openPagedSync,p3,true),sqliteMmap:s})
     .map(([name,open])=>({name,open,first:[],opening:[],init:[],full:[]}));
 for(let i=0;i<84;i++){
  const desired=docs[(i*74759+4711)%docs.length];
  for(let j=0;j<readers.length;j++){
   const m=readers[(j+i)%readers.length], t=performance.now(), r=m.open();
   const a=performance.now()-t;
   try{
    const metric=r.metrics();
    const val=r.read(desired.id), b=performance.now()-t;
    assert.deepEqual(val,desired,m.name);
    if(i>=12){m.first.push(b);m.opening.push(a);m.init.push(metric);m.full.push(r.metrics());}
   }finally{r.close();}
  }
 }
 const modes=Object.fromEntries(readers.map(m=>[m.name,{openMs:q(m.opening),openAndFirstMs:q(m.first),
  openMetrics:m.init[0],medianFirstReadCalls:m.full[0]?.readCalls===undefined?null:q(m.full.map(x=>x.readCalls)).p50}]));
 report.results.push({rows:n,diverse,modes,p2Bytes:(await stat(p2)).size,p3Bytes:(await stat(p3)).size});
 await writeFile(output,JSON.stringify(report,null,2)+"\n");
 console.log(n,diverse,JSON.stringify(Object.fromEntries(Object.entries(modes).map(([k,v])=>[k,[+v.openAndFirstMs.p50.toFixed(4),v.openMetrics?.readCalls,v.openMetrics?.verifiedPages,+v.openAndFirstMs.p95.toFixed(4)]]))));
 for(const path of [text,p2,p3,sf])await rm(path);
}
}finally{await rm(root,{recursive:true,force:true});}

