import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { cpus } from "node:os";
import { formatVDONCatalog, openPagedSync, packPagedJSON, packPagedVDON, verifyPacked, type BuildInput } from "../src/api.ts";

const [old,newer,count="500000",rounds="2"]=process.argv.slice(2);
assert(old && newer,"usage: node benchmarks/packed-direct.ts ORIGINAL_BINARY CANDIDATE_BINARY [ROWS] [ROUNDS]");
const n=Number(count), trials=Number(rounds);
assert(Number.isSafeInteger(n)&&n>0&&n<=1e6&&Number.isSafeInteger(trials)&&trials>0&&trials<=5);
const root=await mkdtemp(join(tmpdir(),"vindb-direct-bench-"));
function hash(data:Buffer){return createHash("sha256").update(data).digest("hex");}
try{
    const input:BuildInput[]=[{collection:"Contacts",idField:"id",records:Array.from({length:n},(_,i)=>({
        id:i, name:"contact "+(i%50000), company:"company "+(i%150), country:"country "+(i%13),
        email:"contact"+i+"@example.test", zip: i%13000, active:i%13!==0,
        joined:"2026-11-"+String(i%28+1).padStart(2,"0"),
    }))}];
    const src=join(root,"source.json"), vdon=join(root,"source.vdon");
    const json=JSON.stringify(input);
    await writeFile(src,json);
    const t=performance.now();
    await writeFile(vdon,await formatVDONCatalog(input,resolve(old)));
    const prepareMs=performance.now()-t;
    const results:{runner:string,compileMs:number,sha256:string,bytes:number}[]=[];
    for(let i=0;i<trials;i++){
        const lane = [
            {name:"baseline-vdon",run:(out:string)=>packPagedVDON(vdon,out,resolve(old))},
            {name:"candidate-vdon",run:(out:string)=>packPagedVDON(vdon,out,resolve(newer))},
            {name:"candidate-json",run:(out:string)=>packPagedJSON(src,out,resolve(newer))},
        ];
        for(const {name,run} of [...lane.slice(i%lane.length),...lane.slice(0,i%lane.length)]){
            const out=join(root,name+".vindb"), start=performance.now();
            await run(out);
            const compileMs=performance.now()-start;
            const bytes=await readFile(out), sha256=hash(bytes);
            if(results.length)assert.equal(sha256,results[0].sha256,"binary changed");
            const snap=openPagedSync(out);
            try{
                for(const k of [0,Math.floor(n/2),n-1]){
                    assert.deepEqual(snap.collection("Contacts").findUnique(k),input[0].records[k]);
                }
            }finally{snap.close();}
            assert.equal((await verifyPacked(out,resolve(newer))).records,n);
            results.push({runner:name,compileMs,sha256,bytes:bytes.length});
            process.stderr.write(JSON.stringify(results.at(-1))+"\n");
            await rm(out);
        }
    }
    console.log(JSON.stringify({n,prepareMs,platform:process.platform,cpu:cpus()[0]?.model,arch:process.arch,results},null,2));
}finally{
    await rm(root,{recursive:true,force:true});
}
