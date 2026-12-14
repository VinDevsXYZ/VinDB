import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

import { stat,writeFile,mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPagedSync,packPagedVDON,verifyPacked } from "../src/api.ts";
const [base]=process.argv.slice(2);
const scratch=await mkdtemp(join(tmpdir(),"vindb-k8s-projection-"));
try {
const source=join(base,"referencePreserved.json"), snapshot=join(scratch,"enterprise.p2.vindb"), text=join(base,"referencePreserved.vdon");
const records=JSON.parse(readFileSync(source,"utf8"))[0].records;
const expected=JSON.parse(readFileSync(join(base,"materialized.json"),"utf8"))[0].records;
const byID=new Map(records.map(x=>[x.id,x]));
const selected=expected[0].id;
await packPagedVDON(text,snapshot);
assert.equal((await verifyPacked(snapshot)).records,records.length);
const strip=x=>{assert(x,"unknown schema");const {id,...schema}=x;return schema;};
function closure(read,id){
 const stack=new Set();
 function named(id){
  assert(!stack.has(id),"cycle");
  stack.add(id);
  try{return expand(strip(read(id)));}finally{stack.delete(id);}
 }
 function expand(x){
  if(x===null||typeof x!=="object")return x;
  if(Array.isArray(x))return x.map(expand);
  if(Object.hasOwn(x,"$ref")){
    assert(Object.keys(x).length===1&&x.$ref.startsWith("#/components/schemas/"));
    return named(x.$ref.slice("#/components/schemas/".length));
  }
  return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,expand(v)]));
 }
 return {id,...named(id)};
}
const refs=[
 ["JSON",()=>{const x=JSON.parse(readFileSync(source,"utf8"))[0].records;return {read:id=>x.find(r=>r.id===id),close(){}};}],
 ["VinDB P2",()=>{const d=openPagedSync(snapshot);const t=d.collection("Schemas");return {read:id=>t.findUnique(id),close:()=>d.close()};}],
 ["VinDB P2 memoized",()=>{const d=openPagedSync(snapshot);const t=d.collection("Schemas");const seen=new Map();return {read:id=>{
     if(seen.has(id))return seen.get(id);
     const found=t.findUnique(id);seen.set(id,found);return found;
  },close:()=>{seen.clear();d.close();}};}]

 ];
for(const [name,open] of refs){const r=open();try{for(const d of expected)assert.deepEqual(closure(r.read,d.id),d,name);}finally{r.close();}}
const out={fixture:"Same normalized 141-node reference graph",rows:records.length,snapshotBytes:(await stat(snapshot)).size,method:"Fresh opens, warm filesystem, alternated order, checks outside time. JSON first uses a single find; JSON closure builds a map before following references. VinDB performs direct reads via existing immutable indexed P2. All return the same detached schema and never fetch references over the network. The memoized adapter retains each raw schema node within that request only; the resolver still expands independent copies.",modes:{}};
function statQ(xs){let s=xs.slice().sort((a,b)=>a-b);return{n:s.length,p50Ms:s[Math.ceil(s.length*.5)-1],p95Ms:s[Math.ceil(s.length*.95)-1]};}
for(const [name] of refs)out.modes[name]={first:[],closed:[]};
for(let i=0;i<72;i++)for(let j=0;j<refs.length;j++){
 const [name,open]=refs[(i+j)%refs.length];const t=performance.now();const r=open();try{
  const raw=r.read(selected), a=performance.now()-t;
  assert.deepEqual(raw,byID.get(selected));
  if(i>=12)out.modes[name].first.push(a);
 }finally{r.close();}
 const t2=performance.now();
 if(name==="JSON"){
  const map=new Map(JSON.parse(readFileSync(source,"utf8"))[0].records.map(x=>[x.id,x]));
  const item=closure(id=>map.get(id),selected), b=performance.now()-t2;
  assert.deepEqual(item,expected[0]);if(i>=12)out.modes[name].closed.push(b);
 }else{
  const session=open();
  try{const item=closure(session.read,selected), b=performance.now()-t2;assert.deepEqual(item,expected[0]);if(i>=12)out.modes[name].closed.push(b);}
  finally{session.close();}
 }
}
for(const name in out.modes){const m=out.modes[name];out.modes[name]={firstNamedSchema:statQ(m.first),fullyResolvedDeployment:statQ(m.closed)};}
await writeFile(join(base,"k8s-projection.json"),JSON.stringify(out,null,2)+"\n");
console.log(JSON.stringify(out,null,2));

} finally { await rm(scratch,{force:true,recursive:true}); }
