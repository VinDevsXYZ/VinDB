const assert=require("node:assert/strict"), {spawnSync}=require("node:child_process"),fs=require("node:fs"),zlib=require("node:zlib");
const yaml=require("yaml");
const bin=process.env.VINDB_TOOL, input=fs.readFileSync(process.env.FORMAT_EXACT_CATALOG,"utf8");
function cli(cmd,text) { return spawnSync(bin,[cmd],{input:text,encoding:"utf8"}); }
function decode(s) { const x=cli("decode-catalog",s); assert.equal(x.status,0,x.stderr);return JSON.parse(x.stdout); }
const actual=decode(input);
const simple=Object.fromEntries(actual.map(c=>[c.Collection,c.Records]));
assert.equal(simple.Assets[0].item.rarity,"common");
assert.equal(simple.Assets[1].item.rarity,"rare");
assert.equal(simple.Templates[0].item.kind,"prefab");
assert.equal(simple.Templates[0].item.rarity,"common");
simple.Assets[0].item.stats.weight=999;
assert.equal(simple.Assets[1].item.stats.weight,4);
assert.equal(simple.Templates[0].item.stats.weight,4);
const negative=[
 input.replace("item: ^2\n","item: ^99\n"),
 input.replace("'common', 'stats'","'common', 'stats'").replace("^2 = {","^2 = ^3\n^4 = {"),
 "^2 = ^3\n^3 = ^2\n\nDocs(id):\n  -\n    id: 'x'\n    v: ^2\n",
 input.replace("name: 'Harbor crane'","name: 'Harbor crane'\n    name: 'Duplicate'"),
];
for(const x of negative) assert.notEqual(cli("decode-catalog",x).status,0);
const a=cli("encode-catalog",JSON.stringify(actual));assert.equal(a.status,0,a.stderr);
const b=cli("encode-catalog",JSON.stringify(actual));assert.equal(b.status,0,b.stderr);
assert.equal(a.stdout,b.stdout);
const ytext=`Assets:
  - id: harbor-crane
    name: Harbor crane
    item: &base {kind: mesh, rarity: common, stats: {weight: 4, durability: 100}}
    maker: &maker {name: VinDevs Studio, verified: true}
  - id: steel-crane
    name: Steel crane
    item: {<<: *base, rarity: rare}
    maker: *maker
Templates:
  - id: sandbox
    name: Sandbox
    item: {<<: *base, kind: prefab}
    maker: *maker
`;
const grouped=Object.fromEntries(decode(input).map(c=>[c.Collection,c.Records]));
assert.deepEqual(yaml.parse(ytext,{merge:true}),grouped);
const sizes=(x)=>({bytes:Buffer.byteLength(x),gzip:zlib.gzipSync(x).length});
const out={sameData:true,threeIndependentItems:true,failedNegativeTestCount:negative.length,serializerDeterministicOnExample:true,collectionKeyedWithoutKeyDeclaration:{VDON:sizes(input),"JSON minified":sizes(JSON.stringify(grouped)),"JSON pretty":sizes(JSON.stringify(grouped,null,2)+"\n"),"YAML anchors with merge enabled":sizes(ytext)}};
fs.writeFileSync(process.env.FORMAT_CONFORMANCE,JSON.stringify(out,null,2)+"\n");
console.log(out);
