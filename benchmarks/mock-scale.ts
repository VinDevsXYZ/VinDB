import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {readFile,mkdtemp,rm,writeFile,stat} from "node:fs/promises";
import {cpus,tmpdir,release} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {createRequire} from "node:module";
import {formatVDONCatalog,packPagedVDON,verifyPacked,openPagedSync} from "../src/api.ts";

const require=createRequire(import.meta.url);
const distinctContacts=process.env.DISTINCT_CONTACTS==="1";
const raw=await readFile(process.argv[2]);
const original=JSON.parse(raw.toString());
assert(Array.isArray(original) && original.length>=1000);
assert.equal(new Set(original.map(r=>r.id)).size,original.length);
assert(original.every(r=>Number.isSafeInteger(r.id)&&r.id>0&&r.id<=2147483647));
const baseMax=Math.max(...original.map(r=>r.id));
const sizes=(process.argv[3]??"5000,50000,200000,500000").split(",").map(Number);
const root=await mkdtemp(join(tmpdir(),"vindb-scale-run-"));
const fixtureSha256=createHash("sha256").update(raw).digest("hex");
const tag="bench_"+randomBytes(6).toString("hex");
const pgURL={host:"127.0.0.1",port:35432,user:"vindb",database:"vindb_bench",password:"local-matrix-only",ssl:false,connectionTimeoutMillis:5000,statement_timeout:90000};
for (const k of Object.keys(process.env)) if(k.startsWith("PG")) delete process.env[k];
const skipPg=process.env.SKIP_PG==='1';
const skipMongo=process.env.SKIP_MONGO==='1';
const pg=()=>new (require("pg").Client)(pgURL);
const mongo=()=>new (require("mongodb").MongoClient)("mongodb://127.0.0.1:37017/vindb_bench",{directConnection:true,maxPoolSize:1,serverSelectionTimeoutMS:5000,socketTimeoutMS:90000});
const pa=pg(),ma=mongo();
function q(xs){let s=xs.slice().sort((a,b)=>a-b);return {n:s.length,...Object.fromEntries([50,95,99].map(p=>["p"+p,+s[Math.ceil(s.length*p/100)-1].toFixed(4)]))};}
function makeRng(seed){let x=seed;return m=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)%m;};}
const report={variant:distinctContacts?"diverse synthetic expansion":"original and repeated-payload scale",readerCommit:"de41388dfa1c0c4415b58ce153dc6cc846b8bd53",nativeCompilerSha256:"44f505ceeb67164df715e940e8458fff8ad4bb18e4189b25d1d9b5cc43659303",fixtureSha256,originalBytes:raw.length,originalRows:original.length,sizes,results:[],platform:process.platform,arch:process.arch,cpu:cpus()[0]?.model,os:release(),node:process.version,method:{growth:distinctContacts?"Keep 50,000 originals. For each extra ID, synthesize a deterministic distinct email and hash-derived phone, reuse original name/company/city/date distributions. No real new people.":"Original order: prefix up to original size. After original size, cycle original payloads assigning unique numeric IDs only. Repetition can favor compression; not generative diversity.",timing:"Warm OS cache, already-running loopback services, one persistent connection for warm single and 32-document batches. Fresh opens are new DB handle or network client, not server startup. Assertions outside timings. P2 read-only snapshot vs indexed general-purpose databases. Default storage durability, standalone servers.",size:"Logical embedded file bytes and allocated server relation/collection including indexes, excluding service logs. Build/import and verification are distinct, not equivalent transaction semantics."}};
try{
 if(!skipPg)await pa.connect(); if(!skipMongo)await ma.connect();
 if(!skipPg)report.postgres=(await pa.query("show server_version")).rows[0].server_version;
 const mdb=ma.db(); if(!skipMongo)report.mongo=(await mdb.command({buildInfo:1})).version;
 report.pgDriver=require("pg/package.json").version; report.mongoDriver=require("mongodb/package.json").version;
 for(let n of sizes){
  assert(Number.isInteger(n)&&n>0&&n<=1e6&&baseMax+n<2147483647);
  const rows=Array.from({length:n},(_,i)=>{
      if(i<original.length) return original[i];
      const src=original[i%original.length], id=baseMax+i-original.length+1;
      if(!distinctContacts)return {...src,id};
      const tag=createHash("sha256").update(fixtureSha256+":"+id).digest("hex");
      const number=(BigInt("0x"+tag.slice(0,16))%10000000000n).toString().padStart(10,"0");
      return {...src,id,email:tag.slice(0,18)+"@example.com",phone:"("+number.slice(0,3)+") "+number.slice(3,6)+"-"+number.slice(6)};
  });
  const oracle=new Map(rows.map(x=>[x.id,x]));
  const fname=join(root,n+".v1.vdon"), vp=join(root,n+".vindb"), sq=join(root,n+".sqlite");
  const table=tag+"_"+n;
  const result={rows:n,originalPayloads:Math.min(n,original.length),bytes:{json:Buffer.byteLength(JSON.stringify(rows))},buildMs:{},checks:{},engines:{}};
  let t=performance.now(); await writeFile(fname,await formatVDONCatalog([{collection:"Contacts",idField:"id",records:rows}])); await packPagedVDON(fname,vp); result.buildMs.VinDB=performance.now()-t;
  t=performance.now(); assert.equal((await verifyPacked(vp)).records,n); result.checks.vinDBFullNativeVerifyMs=performance.now()-t;
  result.bytes.VDON=(await stat(fname)).size; result.bytes.VinDB=(await stat(vp)).size;
  const diagnostic=openPagedSync(vp); result.vinDBPageStatsAfterOpen=diagnostic.readStats(); diagnostic.close();
  t=performance.now();
  const sql=new DatabaseSync(sq);
  try {report.sqlite=sql.prepare("select sqlite_version() as v").get().v; sql.exec("CREATE TABLE contacts(id INTEGER PRIMARY KEY,doc TEXT NOT NULL); BEGIN");
   const ins=sql.prepare("INSERT INTO contacts VALUES (?,?)");
   for(const row of rows) ins.run(row.id,JSON.stringify(row));
   sql.exec("COMMIT");assert.equal(sql.prepare("select count(*) as n from contacts").get().n,n);
  } finally {sql.close();}
  result.buildMs.SQLite=performance.now()-t; result.bytes.SQLite=(await stat(sq)).size;
  t=performance.now();
  if(!skipPg){
  await pa.query("CREATE TABLE "+table+" (id integer PRIMARY KEY, doc jsonb NOT NULL)");
  await pa.query("BEGIN");
  try{for(let i=0;i<n;i+=1500){const b=rows.slice(i,i+1500); assert.equal((await pa.query("INSERT INTO "+table+" SELECT (doc->>'id')::integer, doc FROM jsonb_array_elements($1::jsonb) AS r(doc)",[JSON.stringify(b)])).rowCount,b.length);}await pa.query("COMMIT");}catch(e){await pa.query("ROLLBACK");throw e;}
  result.buildMs.PostgreSQL=performance.now()-t;
  await pa.query("ANALYZE "+table);
  assert.equal(Number((await pa.query("SELECT count(*) AS n FROM "+table)).rows[0].n),n);
  result.bytes.PostgreSQL=Number((await pa.query("select pg_total_relation_size($1::regclass) as n",[table])).rows[0].n);
  }
  t=performance.now();
  const c=skipMongo?null:await mdb.createCollection(table);
  if(c){
  for(let i=0;i<n;i+=1500){const b=rows.slice(i,i+1500).map(({id,...rest})=>({_id:id,...rest}));assert.equal((await c.insertMany(b,{writeConcern:{w:1,j:true}})).insertedCount,b.length);}
  result.buildMs.MongoDB=performance.now()-t;
  assert.equal(await c.countDocuments({}),n);
  await mdb.admin().command({fsync:1});
  const st=await mdb.command({collStats:table,scale:1}); result.bytes.MongoDB=st.storageSize+st.totalIndexSize;
  }
  const unMongo=r=>{if(r==null)return undefined;const {_id,...rest}=r;return {id:_id,...rest};};
  const adapters=[
   ["VinDB",()=>{const s=openPagedSync(vp),a=s.collection("Contacts");return{one:id=>a.findUnique(id)??undefined,many:ids=>ids.map(id=>a.findUnique(id)).filter(x=>x!=null),close:()=>s.close()};}],
   ...[["SQLite",false],["SQLite mmap",true]].map(([name,mapped])=>[name,()=>{const s=new DatabaseSync(sq,{readOnly:true});if(mapped){report.sqliteMmapBytes=Number(s.prepare("PRAGMA mmap_size=268435456").get().mmap_size);}
        const a=s.prepare("select doc from contacts where id=?"); const b=s.prepare("select doc from contacts where id in ("+Array(32).fill("?").join(",")+")");
        return{one:id=>{const r=a.get(id);return r?JSON.parse(r.doc):undefined;},many:ids=>b.all(...ids).map(r=>JSON.parse(r.doc)),close:()=>s.close()};}]),
   ["PostgreSQL",async()=>{const s=pg();try{await s.connect();}catch(e){await s.end();throw e;}return{one:async id=>(await s.query({name:"byid",text:"select doc from "+table+" where id=$1",values:[id]})).rows[0]?.doc,many:async ids=>(await s.query({name:"batch32",text:"select doc from "+table+" where id=any($1::integer[])",values:[ids]})).rows.map(r=>r.doc),close:()=>s.end()};}],
   ["MongoDB",async()=>{const s=mongo();try{await s.connect();}catch(e){await s.close();throw e;}const cc=s.db().collection(table);return{one:async id=>unMongo(await cc.findOne({_id:id})),many:async ids=>(await cc.find({_id:{$in:ids}}).toArray()).map(unMongo),close:()=>s.close()};}]
  ];
  const rand=makeRng(0x7943ab12+n), pick=()=>rows[rand(n)].id;
  const opening=Array.from({length:100},pick);
  const hits=Array.from({length:3000},pick);
  const misses=Array.from({length:400},(_,i)=>-i-1);
  const batches=Array.from({length:220},()=>{const ids=new Set();while(ids.size<32)ids.add(pick());return [...ids];});
  const data=adapters.filter(([name])=>(!skipMongo||name!=="MongoDB")&&(!skipPg||name!=="PostgreSQL")).map(([name,open])=>({name,open,first:[],hit:[],miss:[],batch:[]}));
  const order=i=>data.map((_,j)=>data[(i+j)%data.length]);
  for(const [i,id] of opening.entries())for(const a of order(i)){
   const t0=performance.now();const r=await a.open();try {const got=await r.one(id);a.first.push(performance.now()-t0);assert.deepEqual(got,oracle.get(id),a.name);}finally{await r.close();}
  }
  const batchVerify=(got,ids,name)=>{assert.equal(got.length,ids.length,name);assert.equal(new Set(got.map(d=>d.id)).size,ids.length,name);for(const d of got){assert(ids.includes(d.id),name);assert.deepEqual(d,oracle.get(d.id),name);}};
  for(const a of data){a.reader=await a.open();}
  try{
   for(const a of data){for(const id of hits.slice(0,450))assert.deepEqual(await a.reader.one(id),oracle.get(id),a.name);for(const ids of batches.slice(0,20))batchVerify(await a.reader.many(ids),ids,a.name);}
   for(let round=0;round<5;round++)for(const a of order(round)){
    for(const id of hits.slice(round*600,(round+1)*600)){const t0=performance.now();const got=await a.reader.one(id);a.hit.push((performance.now()-t0)*1000);assert.deepEqual(got,oracle.get(id),a.name);}
    for(const id of misses.slice(round*80,(round+1)*80)){const t0=performance.now();const got=await a.reader.one(id);a.miss.push((performance.now()-t0)*1000);assert.equal(got,undefined,a.name);}
    for(const ids of batches.slice(20+round*40,20+(round+1)*40)){const t0=performance.now();const got=await a.reader.many(ids);a.batch.push((performance.now()-t0)*1000);batchVerify(got,ids,a.name);}
   }
  }finally{for(const a of data)await a.reader?.close();}
  for(const a of data)result.engines[a.name]={openToFirstMs:q(a.first),warmHitUs:q(a.hit),warmMissUs:q(a.miss),batch32Us:q(a.batch)};
  report.results.push(result);
  await writeFile(process.env.RESULTS,JSON.stringify(report,null,2)+"\n");
  console.log(JSON.stringify(result));
  if(c)await c.drop(); if(!skipPg)await pa.query("DROP TABLE "+table);
  for(const f of [fname,vp,sq])await rm(f,{force:true});
 }
}finally{await Promise.allSettled([pa.end(),ma.close()]);await rm(root,{force:true,recursive:true});}

