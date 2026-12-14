import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { compactJournal, createJournal, openJournal, pageJournal } from "../src/api.ts";

const rows=Number(process.argv[2]??50000);
if(!Number.isSafeInteger(rows)||rows<1000||rows>500000)throw Error("Use 1000 to 500000 rows");
const dir=await mkdtemp(join(tmpdir(),"vindb-paged-bench-"));
const binary=resolve(process.env.VINDB_BINARY??"bin/vindb");
const exec=promisify(execFile);
const payload="0123456789abcdef".repeat(16);
const document=(i:number)=>({id:i,version:0,note:payload});

async function timed<T>(fn:()=>Promise<T>){
    const a=performance.now();
    const value=await fn();
    return {value,ms:performance.now()-a};
}
async function session(path:string,i:number,readRSS:boolean){
    const begin=performance.now();
    const child=spawn(binary,["journal-serve",path],{stdio:["pipe","pipe","pipe"]});
    const done=once(child,"close");
    const read=createInterface({input:child.stdout});
    const iter=read[Symbol.asyncIterator]();
    let diagnostic="";
    child.stderr.on("data",b=>{diagnostic+=String(b);});
    const next=async()=>{
        const line=(await iter.next()).value;
        if(line===undefined)throw Error(diagnostic||"Journal owner stopped");
        const reply=JSON.parse(line);
        if(reply.error)throw Error(reply.error);
        return reply;
    };
    try{
        const init=await next();
        child.stdin.write(JSON.stringify({op:"get",id:i})+"\n");
        assert.deepEqual((await next()).record,document(i));
        const ms=performance.now()-begin;
        let rssKiB:number|null=null;
        if(readRSS){
            const result=await exec("ps",["-o","rss=","-p",String(child.pid)]).catch(()=>null);
            const rss=Number(result?.stdout.trim());
            if(Number.isFinite(rss)&&rss>0)rssKiB=rss;
        }
        return {ms,rssKiB,revision:init.revision};
    }finally{
        child.stdin.end();
        await done;
        read.close();
    }
}

function quantiles(input:number[]){
    const a=input.toSorted((x,y)=>x-y);
    function p(f:number){return Number(a[Math.ceil(a.length*f)-1].toFixed(3));}
    return input.length?{p50:p(.5),p95:p(.95),count:input.length}:null;
}

async function mixed(path:string){
    const db=await openJournal(path);
    const data={read:[] as number[],patch:[] as number[]};
    try{
        let revision=db.startup.revision;
        const expected=new Map<number,number>();
        for(let i=0;i<200;i++){
            const id=(i*104729)%rows;
            if(i%10===0){
                const version=i+1;
                const t=await timed(()=>db.commit(revision,[{patch:{id,set:{version}}}]));
                revision=t.value.revision;
                expected.set(id,version);
                data.patch.push(t.ms);
            }else{
                const t=await timed(()=>db.get(id));
                assert.equal(t.value.record?.version,expected.get(id)??0);
                data.read.push(t.ms);
            }
        }
        return {readMs:quantiles(data.read),patchMs:quantiles(data.patch)};
    }finally{await db.close();}
}

try{
    const raw=join(dir,"raw.vj"), checkpoint=join(dir,"j3.vj"), paged=join(dir,"j4.vj");
    await createJournal(raw,{collection:"Items",idField:"id"});
    const db=await openJournal(raw);
    try{
        let revision=0;
        for(let start=0;start<rows;start+=2000){
            await db.commit(revision++,Array.from({length:Math.min(2000,rows-start)},(_,i)=>({put:document(start+i)})));
        }
    }finally{await db.close();}
    const j3=await timed(()=>compactJournal(raw,checkpoint));
    const j4=await timed(()=>pageJournal(checkpoint,paged));
    const samples={j3:[] as number[],j4:[] as number[]};
    const rss={j3:[] as number[],j4:[] as number[]};
    for(let round=0;round<18;round++){
        const order=round%2?["j3","j4"] as const:["j4","j3"] as const;
        for(const format of order){
            const result=await session(format==="j3"?checkpoint:paged,(round*104729)%rows,round>=3 && round<8);
            assert.equal(result.revision,j3.value.revision);
            if(round>=3)samples[format].push(result.ms);
            if(result.rssKiB!==null)rss[format].push(result.rssKiB);
        }
    }
    const sizes={j3:(await stat(checkpoint)).size,j4:(await stat(paged)).size};
    console.log(JSON.stringify({
        rows,sizes,nativeOpenAndFirstMs:{j3:quantiles(samples.j3),j4:quantiles(samples.j4)},
        idleOwnerRSSKiB:{j3:quantiles(rss.j3),j4:quantiles(rss.j4)},
        conversionMs:{j2ToJ3:j3.ms,j3ToJ4:j4.ms},
        mixed:{j3:await mixed(checkpoint),j4:await mixed(paged)},
        platform:process.platform,arch:process.arch,node:process.version
    },null,2));
}finally{await rm(dir,{force:true,recursive:true});}
