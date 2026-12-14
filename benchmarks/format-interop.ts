import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {readFile,writeFile} from "node:fs/promises";
import {cpus} from "node:os";
import {gzipSync} from "node:zlib";
import {parseVDONCatalog,formatVDONCatalog} from "../src/api.ts";
const require=createRequire(import.meta.url);
const yaml=require("yaml"),toml=require("@iarna/toml");
const mp=require("@msgpack/msgpack"),{Encoder,Decoder}=require("cbor-x");
const ce=new Encoder({useRecords:false,structuredClone:false,tagUint8Array:false});
const cd=new Decoder({useRecords:false,mapsAsObjects:true});
const input=await readFile(process.argv[2]);
const source=JSON.parse(input);
assert.equal(source.length,50000);
const exact=await readFile(process.argv[3],"utf8");
const payload=(collection,records)=>({collections:[{collection,idField:"id",records}]});
const bytes=x=>Buffer.isBuffer(x)?x:typeof x==="string"?Buffer.from(x):Buffer.from(x);
const get=(name,key)=>require(name+"/package.json")[key];
const catalog={collections:await parseVDONCatalog(exact)};
const fixture=[
 ["Original catalog (exact hand-written VDON)",catalog,exact],
 ["Mock contacts, original 50k",payload("Contacts",source),null],
 ["Enterprise policies, synthetic 10k",payload("Policies",Array.from({length:10000},(_,i)=>({
   id:i+1,region:["apac","emea","amer"][i%3],
   policy:{version:3, tier:i%12?"standard":"elevated",audited:true,
      access:{read:true,write:false,export:false,expiresAfterDays:90},
      telemetry:{enabled:true,retentionDays:30,endpoint:"https://telemetry.example.com/v1/audit"},
      checks:["identity","signature","quota","network"],support:{queue:"enterprise",slaHours:4}}}))),null],
];
const custom=[];
const encs=[
 {name:"JSON minified",enc:x=>JSON.stringify(x),dec:x=>JSON.parse(x.toString())},
 {name:"JSON pretty",enc:x=>JSON.stringify(x,null,2)+"\n",dec:x=>JSON.parse(x.toString())},
 {name:"VDON",enc:x=>formatVDONCatalog(x.collections),dec:async x=>({collections:await parseVDONCatalog(x.toString())})},
 {name:"YAML",enc:x=>yaml.stringify(x,{aliasDuplicateObjects:false,lineWidth:0}),dec:x=>yaml.parse(x.toString())},
 {name:"TOML",enc:x=>toml.stringify(x),dec:x=>toml.parse(x.toString())},
 {name:"MessagePack",enc:x=>mp.encode(x),dec:x=>mp.decode(x)},
 {name:"CBOR",enc:x=>ce.encode(x),dec:x=>cd.decode(x)},
];
function q(v){const a=v.slice().sort((x,y)=>x-y);return {n:a.length,p50:+a[Math.ceil(a.length/2)-1].toFixed(3),p95:+a[Math.ceil(a.length*.95)-1].toFixed(3)};}
function canonical(x){if(Array.isArray(x))return x.map(canonical);if(x!==null&&typeof x==="object")return Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,canonical(v)]));return x;}
function verify(x,y){assert.deepEqual(canonical(x),canonical(y));}
const out={node:process.version,cpu:cpus()[0]?.model,arch:process.arch,os:process.platform,sourceSha256:createHash("sha256").update(input).digest("hex"),exactCatalogSha256:createHash("sha256").update(exact).digest("hex"),versions:{yaml:get("yaml","version"),toml:get("@iarna/toml","version"),messagepack:"3.1.2",cbor:"1.6.0"},method:"In-memory full materialization into independent JS document values. VDON elapsed includes starting existing Go CLI, expanding, crossing stdout as JSON and JS materialization. Do not call that parser-only. gzip level 6. Catalog size uses exact user source; catalog encoder timings use current auto-generation. Contacts and policy all use same normalized collection metadata.",datasets:[]};
for (const [dataset,obj,manual] of fixture){
 const rows=obj.collections.reduce((a,c)=>a+c.records.length,0), formats={};
 for (const e of encs) {
  const b=bytes(manual&&e.name==="VDON"?manual:await e.enc(obj)); const decoded=await e.dec(b); verify(decoded,obj);
  formats[e.name]={payload:b,bytes:b.length,gzipBytes:gzipSync(b,{level:6}).length,enc:[],dec:[]};
 }
 if(rows<100){const regenerated=bytes(await formatVDONCatalog(obj.collections)); verify({collections:await parseVDONCatalog(regenerated.toString())},obj);out.catalogAutoBytes=regenerated.length;}
 for(let i=0;i<7;i++)for (let j=0;j<encs.length;j++){
  const e=encs[(i+j)%encs.length],f=formats[e.name];
  let a=performance.now();const b=bytes(await e.enc(obj));const enc=performance.now()-a;
  a=performance.now();const d=await e.dec(f.payload);const dec=performance.now()-a;
  assert(b.length>0);assert.equal(d.collections[0].records.length,obj.collections[0].records.length);
  if(i>=2){f.enc.push(enc);f.dec.push(dec);}
 }
 const entry={dataset,rows,formats:Object.fromEntries(Object.entries(formats).map(([k,f])=>[k,{bytes:f.bytes,gzipBytes:f.gzipBytes,writeMs:q(f.enc),readMs:q(f.dec)}]))};
 out.datasets.push(entry);
 await writeFile(process.env.FORMAT_RESULTS,JSON.stringify(out,null,2)+"\n");
 console.log(JSON.stringify(entry));
}

