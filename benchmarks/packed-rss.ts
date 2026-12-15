import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { formatVDONCatalog, openPagedSync, verifyPacked } from "../src/api.ts";

const exec = promisify(execFile);
const [oldPath,newPath,nArg="500000",roundArg="3"] = process.argv.slice(2);
assert(oldPath && newPath,"usage: node benchmarks/packed-rss.ts OLD_BINARY NEW_BINARY [ROWS] [ROUNDS]");
const n=Number(nArg), rounds=Number(roundArg);
assert(Number.isSafeInteger(n) && n>0 && n<=1_000_000 && Number.isSafeInteger(rounds) && rounds>0 && rounds<=5);
assert(process.platform==="darwin" || process.platform==="linux","requires macOS time -l or Linux GNU time");
const old=resolve(oldPath), newer=resolve(newPath);
const root=await mkdtemp(join(tmpdir(),"vindb-rss-bench-"));
const json=join(root,"source.json"),vdon=join(root,"source.vdon");
function contact(i:number){
    return {id:i,name:"contact "+(i%50000), company:"company "+(i%150), country:"country "+(i%13),
        email:"contact"+i+"@example.test", zip:i%13000, active:i%13!==0,
        joined:"2026-11-"+String(i%28+1).padStart(2,"0")};
}
async function fixtures(){
    const input=[{collection:"Contacts",idField:"id",records:Array.from({length:n},(_,i)=>contact(i))}];
    await writeFile(json,JSON.stringify(input));
    await writeFile(vdon,await formatVDONCatalog(input,old));
}
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const mbytes=(n:number)=>n/1048576;
const timeArgs=process.platform==="darwin"?["-l"]:["-f","RSS_KIB=%M"];
function rss(stderr:string){
    const m=process.platform==="darwin"?stderr.match(/(\d+)\s+maximum resident set size/):stderr.match(/RSS_KIB=(\d+)/);
    assert(m,"native peak RSS not available from /usr/bin/time");
    return Number(m[1])*(process.platform==="darwin"?1:1024);
}

const lanes=[
    {name:"old-vdon-p2",bin:old,op:"pack-paged",input:vdon,gc:"100"},
    {name:"new-vdon-p2",bin:newer,op:"pack-paged",input:vdon,gc:"100"},
    {name:"new-json-p2",bin:newer,op:"pack-json-paged",input:json,gc:"100"},
    {name:"new-json-p4",bin:newer,op:"pack-json-indexed",input:json,gc:"100"},
    {name:"new-json-p4-gc60",bin:newer,op:"pack-json-indexed",input:json,gc:"60"},
];
const results:{name:string;trial:number;ms:number;rssBytes:number;bytes:number;bodySHA256:string;fileSHA256:string}[]=[];
try{
    await fixtures();
    let expectedBody:string|undefined;
    const hashes=new Map<string,string>();
    for(let trial=0;trial<rounds;trial++){
        for(const {name,bin,op,input,gc} of [...lanes.slice(trial%lanes.length),...lanes.slice(0,trial%lanes.length)]){
            const out=join(root,name+".vindb");
            const t=performance.now();
            const {stderr}=await exec("/usr/bin/time",[...timeArgs,bin,op,input,out],{
                env:{...process.env,GOGC:gc,GOMEMLIMIT:"off",GOMAXPROCS:"2"},maxBuffer:1<<20,
            });
            const ms=performance.now()-t;
            const raw=await readFile(out),bodyLen=raw.readUInt32LE(8),kind=raw.subarray(0,8).toString();
            assert(kind==="VINDBP2\n" || kind==="VINDBP4\n");
            assert(bodyLen>0 && bodyLen<raw.length);
            const bodySHA256=sha(raw.subarray(raw.length-bodyLen)),fileSHA256=sha(raw);
            expectedBody ??= bodySHA256;
            assert.equal(bodySHA256,expectedBody,"typed snapshot body changed");
            if(hashes.has(kind))assert.equal(fileSHA256,hashes.get(kind),"snapshot bytes changed within a format");
            hashes.set(kind,fileSHA256);
            assert.equal((await verifyPacked(out,newer)).records,n);
            const view=openPagedSync(out);
            try{
                for(const id of [0,Math.floor(n/2),n-1])
                    assert.deepEqual(view.collection("Contacts").findUnique(id),contact(id));
            }finally{view.close();}
            const result={name,trial,ms,rssBytes:rss(stderr),bytes:raw.length,bodySHA256,fileSHA256};
            results.push(result);
            process.stderr.write(JSON.stringify(result)+"\n");
            await rm(out);
        }
    }
    function median(values:number[]){
        const v=[...values].sort((a,b)=>a-b), m=Math.floor(v.length/2);
        return v.length%2===1?v[m]:(v[m-1]+v[m])/2;
    }
    console.log(JSON.stringify({
        rows:n,rounds,cpu:cpus()[0]?.model,platform:process.platform,node:process.version,
        summary:lanes.map(({name})=>{
            const runs=results.filter(x=>x.name===name);
            return {name,medianMs:median(runs.map(x=>x.ms)),medianPeakMiB:mbytes(median(runs.map(x=>x.rssBytes)))};
        }),results,
    },null,2));
}finally{
    await rm(root,{recursive:true,force:true});
}
