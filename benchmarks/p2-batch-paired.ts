import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {performance} from "node:perf_hooks";
import {formatVDONCatalog,packPagedVDON,openPagedSync} from "../src/api.ts";
const {openPagedSync: baseline}=await import(pathToFileURL(resolve(process.argv[2])).href);
const n=54888;
const rows=Array.from({length:n},(_,i)=>({id:`asset-${i}`,name:`Asset ${i}`,metadata:{kind:["material","mesh","audio"][i%3],license:"synthetic fixture only",tags:["catalog","demo"],version:1},published:i%5!==0,price:i%11===0?null:i%2000}));
const dir=await mkdtemp(join(tmpdir(),"p2-batch-")), src=join(dir,"catalog.vdon"), packed=join(dir,"catalog.vindb");
try {
    await writeFile(src,await formatVDONCatalog([{collection:"GameCatalog",idField:"id",records:rows}]));
    await packPagedVDON(src,packed);
    const fixture=Array.from({length:800},(_,i)=>Array.from({length:256},(_,j)=>j%29===0?null:rows[(i*173+(j%37===0?j-1:j)*137)%n]));
    const benchmarks=[];
    for(const size of [32,64,128,256]){
        const dbs=[baseline(packed),openPagedSync(packed)];
        try{
            const readers=dbs.map(db=>db.collection("GameCatalog")), out=[[] as number[],[] as number[]];
            for(let i=0;i<fixture.length;i++){
                const expected=fixture[i].slice(0,size), ids=expected.map((r,j)=>r?.id??`missing-${j}`);
                for(const j of i%2?[1,0]:[0,1]){
                    const t=performance.now();
                    const docs=j===0?readers[j].findMany(ids):readers[j].findMany(ids,{strategy:"index"});
                    const elapsed=(performance.now()-t)*1000;
                    assert.deepEqual(docs,expected);
                    if(i>=200)out[j].push(elapsed);
                }
            }
            const p=(list:number[])=>{list.sort((a,b)=>a-b);return [0.5,0.95,0.99].map(p=>Number(list[Math.ceil(list.length*p)-1].toFixed(2)));};
            benchmarks.push({size,baselineUs:p(out[0]),candidateUs:p(out[1])});
        }finally{for(const db of dbs)db.close();}
    }
    console.log(JSON.stringify({rows:n,unit:"microseconds per batch; p50, p95, p99",untimedPerReader:200,timedPerReader:600,benchmarks},null,2));
}finally{await rm(dir,{recursive:true,force:true});}
