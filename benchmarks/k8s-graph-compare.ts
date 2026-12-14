import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { formatVDONCatalog, parseVDONCatalog } from "../src/api.ts";
const [source,destination]=process.argv.slice(2);
const raw=await readFile(source);
const input=JSON.parse(raw.toString());
assert.equal(input.openapi,"3.0.0");
const all=input.components.schemas, prefix="#/components/schemas/";
const roots=["Deployment","DaemonSet","StatefulSet","ReplicaSet"].map(x=>"io.k8s.api.apps.v1."+x);
const atomic=x=>x===null||typeof x!=="object";
function ref(x) {
 if (atomic(x)||Array.isArray(x)||!Object.hasOwn(x,"$ref"))return null;
 assert.equal(Object.keys(x).length,1,"No siblings on a $ref; expansion would alter them");
 assert(typeof x.$ref==="string"&&x.$ref.startsWith(prefix));
 const name=x.$ref.slice(prefix.length);
 assert(Object.hasOwn(all,name),"Only references to this file are supported");
 return name;
}
const nodes=new Set(),usedRefs=new Set();let referenced=0;
function visitName(name,ancestry){
 assert(!ancestry.has(name),"Cycle in selected workload: "+name);
 if(nodes.has(name))return;
 const parents=new Set(ancestry).add(name);
 function visit(x){
  if(atomic(x))return;
  const to=ref(x);
  if(to!==null){referenced++;usedRefs.add(to);visitName(to,parents);}
  else for(const v of Object.values(x))visit(v);
 }
 visit(all[name]);nodes.add(name);
}
for(const name of roots)visitName(name,new Set());
const graph=[{collection:"Schemas",idField:"id",records:[...nodes].sort().map(id=>{
 assert(!Object.hasOwn(all[id],"id"));return{id,...all[id]};
})}];
let left=2_000_000;
function expand(x,ancestors=new Set()){
 if(--left<0)throw Error("expansion refused: node budget");
 if(atomic(x))return x;
 const to=ref(x);
 if(to!==null){
  assert(!ancestors.has(to),"Cycle in expansion");
  return expand(all[to],new Set(ancestors).add(to));
 }
 if(Array.isArray(x))return x.map(v=>expand(v,ancestors));
 return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,expand(v,ancestors)]));
}
const expanded=[{collection:"Schemas",idField:"id",records:roots.map(id=>({id,...expand(all[id],new Set([id]))}))}];
function size(x){return {bytes:Buffer.byteLength(x),gzipBytes:gzipSync(x,{level:6}).length};}
const canonical=x=>atomic(x)?x:Array.isArray(x)?x.map(canonical):Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])]));
const output={source:"https://github.com/kubernetes/kubernetes/blob/v1.34.0/api/openapi-spec/v3/apis__apps__v1_openapi.json",fixtureSha256:createHash("sha256").update(raw).digest("hex"),originalBytes:raw.length,
  nodesInDocument:Object.keys(all).length,rootSchemas:roots,reachableNodes:nodes.size,referenceEdges:referenced,distinctReferenceTargets:usedRefs.size,
  method:"One normalized collection with named schema nodes for every reachable reference. Both JSON and VDON preserve identical standard OpenAPI $ref edges. Expanded variant contains four fully inlined detached top-level schemas in both formats. No external fetch or cycle resolution. Scope excludes OpenAPI paths, parameters outside the named schemas, and unselected definitions."};
for(const [name,fixture] of [["referencePreserved",graph],["materialized",expanded]]){
 const j=JSON.stringify(fixture), v=await formatVDONCatalog(fixture);
 const restored=await parseVDONCatalog(v);
 assert.deepEqual(canonical(restored),canonical(fixture));
 output[name]={rows:fixture[0].records.length,json:size(j),vdon:size(v),textAnchors:v.split("\n").filter(l=>/^\^[1-9]\d* = /.test(l)).length};
 await writeFile(join(destination,name+".json"),j);await writeFile(join(destination,name+".vdon"),v);
}
await writeFile(join(destination,"k8s-format-results.json"),JSON.stringify(output,null,2)+"\n");
console.log(JSON.stringify(output,null,2));

