import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { compactJournal, createJournal, openJournal, pageJournal, restoreJournal, verifyJournal, type Document, type JournalChange, type JournalRange } from "../src/api.ts";

const schema={collection:"Events",idField:"id",indexes:["time","status","empty"]};
const rows:Document[]=Array.from({length:1100},(_,i)=>({
    id:"evt-"+String(i).padStart(4,"0"),
    time:i<530?5:i<800?10:i<900?20:i<950?null:i<1000?true:i<1050?"20":25,
    status:i%3===0?null:i%3===1?"draft":"reviewed",
    data:"1234567890".repeat(20),
}));
rows.push({id:1,time:10},{id:"1",time:10},{id:"missing"});
const changes:JournalChange[]=[
    {patch:{id:"evt-0002",set:{time:11},unset:["status"]}},
    {patch:{id:"evt-0600",set:{time:null,status:"revised"}}},
    {patch:{id:"evt-0800",unset:["time"]}},
    {delete:"evt-0003"},
    {delete:"unknown"},
    {put:{id:"evt-new",time:5,status:null}},
    {patch:{id:"missing",set:{time:10}}},
    {patch:{id:"1",set:{time:"20"}}},
];
async function fixture(run:(dir:string,plain:string,paged:string)=>Promise<void>){
    const dir=await mkdtemp(join(tmpdir(),"vindb-secondary-"));
    try{
        const source=join(dir,"source.vj"), plain=join(dir,"j3.vj"), paged=join(dir,"j5.vj");
        await createJournal(source,schema);
        const db=await openJournal(source);
        try{await db.commit(0,rows.map(put=>({put})));}finally{await db.close();}
        await compactJournal(source,plain);
        await pageJournal(plain,paged);
        await run(dir,plain,paged);
    }finally{await rm(dir,{force:true,recursive:true});}
}
async function pages(db:Awaited<ReturnType<typeof openJournal>>,field:string,q:JournalRange){
    const items:Document[]=[];
    let after:string|undefined;
    do{
        const page=await db.range(field,{...q,...after&&{after}});
        assert.equal(page.revision,db.startup.revision);
        items.push(...page.records);
        after=page.next??undefined;
    }while(after);
    return items;
}

test("J5 secondary ranges match J3 at the same revisions, across ties, corrections and deletions",()=>fixture(async(dir,plain,paged)=>{
    const bare=await readFile(paged);
    assert.equal(bare.subarray(0,8).toString(),"VINDBJ5\n");
    let a=await openJournal(plain),b=await openJournal(paged);
    try{
        assert.deepEqual(await b.find("time",5,4),await a.find("time",5,4));
        assert.equal((await b.find("time",5,4)).total,530);
        const stale=(await b.range("time",{limit:3})).next!;
        assert.ok(stale);
        await a.commit(1,changes);await b.commit(1,changes);
        await assert.rejects(b.range("time",{after:stale}),/stale/);
        await assert.rejects(b.commit(1,[{delete:"evt-new"}]),/conflict/);
        await assert.rejects(b.commit(2,[{patch:{id:1,set:{time:1.25}}}]),/safe integer/);
        assert.equal((await b.find("time",5)).total,529);
        assert.equal((await b.get("evt-0003")).record,null);
        assert.deepEqual(await b.find("status","revised"),await a.find("status","revised"));
        assert.deepEqual(await b.find("empty",null),{records:[],total:0,revision:2});
        assert.deepEqual(await b.export(),await a.export());
    }finally{await a.close();await b.close();}
    a=await openJournal(plain);b=await openJournal(paged);
    const backup=join(dir,"backup.vj");
    try{
        for(const [field,options] of [
            ["time",{limit:137}],["time",{order:"desc",limit:121}],
            ["time",{gte:5,lt:20,limit:77}],["time",{gt:10,lte:20,order:"desc",limit:67}],
            ["time",{lte:null,limit:25}],["time",{gte:false,limit:20}],["time",{gte:"20",limit:4}],
            ["status",{gte:null,lte:null,limit:90}],["empty",{limit:1}]
        ] as [string,JournalRange][]){
            assert.deepEqual(await pages(b,field,options),await pages(a,field,options));
        }
        const token=(await b.range("time",{limit:2})).next!;
        await assert.rejects(b.range("status",{after:token}),/cursor/);
        await assert.rejects(b.range("time",{after:token,order:"desc"}),/cursor/);
        await assert.rejects(b.range("time",{after:token,gte:null}),/cursor/);
        await b.backup(backup);
    }finally{await a.close();await b.close();}
    const restored=join(dir,"restore.vj"), repaged=join(dir,"repaged.vj"), j3=join(dir,"back-j3.vj");
    await restoreJournal(backup,restored);
    await pageJournal(restored,repaged);
    await compactJournal(restored,j3);
    assert.deepEqual(await verifyJournal(repaged),{revision:2,records:rows.length});
    a=await openJournal(j3);b=await openJournal(repaged);
    try{ assert.deepEqual(await pages(b,"time",{limit:150}),await pages(a,"time",{limit:150})); }
    finally{await a.close();await b.close();}
}));

test("J5 checks index pages and recovers an acknowledged edit across process death",()=>fixture(async(dir,_,paged)=>{
    const clean=await readFile(paged);
    const m=Number(clean.readBigUInt64BE(8)), n=Number(clean.readBigUInt64BE(16));
    const manifest=JSON.parse(clean.subarray(m,m+n).toString());
    assert.ok(manifest.secondary[0].pages.length>2);
    const copy=join(dir,"damaged.vj");
    const damaged=Buffer.from(clean);
    damaged[manifest.secondary[0].pages[0].offset]^=1;
    await writeFile(copy,damaged);
    let db=await openJournal(copy);
    try{
        assert.equal((await db.get("evt-0002")).record?.time,5);
        await assert.rejects(db.range("time",{limit:1}),/secondary page checksum/);
        await assert.rejects(db.backup(join(dir,"bad-backup.vj")),/secondary page checksum/);
    }finally{await db.close();}
    await assert.rejects(verifyJournal(copy),/secondary page checksum/);
    await assert.rejects(pageJournal(copy,join(dir,"bad-output.vj")),/secondary page checksum/);
    assert.deepEqual(await readFile(copy),damaged);
    const child=spawn(resolve(process.env.VINDB_BINARY??"bin/vindb"),["journal-serve",paged],{stdio:["pipe","pipe","pipe"]});
    const done=once(child,"close");
    const stream=createInterface({input:child.stdout});
    const iter=stream[Symbol.asyncIterator]();
    try{
        assert.equal(JSON.parse((await iter.next()).value!).revision,1);
        child.stdin.write(JSON.stringify({op:"commit",expectedRevision:1,changes})+"\n");
        assert.deepEqual(JSON.parse((await iter.next()).value!),{revision:2});
    }finally{child.kill("SIGKILL");await done;stream.close();}
    db=await openJournal(paged);
    try{
        assert.equal(db.startup.revision,2);
        assert.equal((await db.find("time",11)).total,1);
        assert.equal((await db.find("time",5)).total,529);
    }finally{await db.close();}
    const tail=(await readFile(paged)).subarray(clean.length);
    await writeFile(copy,clean);
    await appendFile(copy,tail.subarray(0,-1));
    db=await openJournal(copy);
    try{
        assert.equal(db.startup.recoveredTailBytes,tail.length-1);
        assert.equal((await db.find("time",5)).total,530);
    }finally{await db.close();}
    assert.equal((await stat(copy)).size,clean.length);
    const corrupt=Buffer.from(tail);corrupt[corrupt.length-1]^=1;
    await appendFile(copy,corrupt);
    await assert.rejects(openJournal(copy),/checksum/);
    assert.equal((await stat(copy)).size,clean.length+corrupt.length);
}));

test("J5 cursor resumes across oversized keys and cannot be reused by another owner",()=>fixture(async(_,plain,paged)=>{
    let a=await openJournal(plain), b=await openJournal(paged);
    const large="z".repeat(1500);
    const more:JournalChange[]=[
        {put:{id:"small-a",time:"Y"}}, {put:{id:large,time:"Y"}},
        {put:{id:"large-value",time:large}}, {put:{id:"small-z",time:"z"}},
    ];
    let token:string;
    try {
        await a.commit(1,more); await b.commit(1,more);
        await a.close(); await b.close();
        a=await openJournal(plain); b=await openJournal(paged);
        for(const order of ["asc","desc"] as const){
            const q={order,gte:"20",limit:1};
            assert.deepEqual(await pages(b,"time",q),await pages(a,"time",q));
        }
        token=(await b.range("time",{limit:4})).next!;
        const invalid=token.slice(0,10)+(token[10]==="A"?"B":"A")+token.slice(11);
        await assert.rejects(b.range("time",{after:invalid}),/cursor/);
        const changedLimit=await b.range("time",{limit:7,after:token});
        const reference=await b.range("time",{limit:11});
        assert.deepEqual(changedLimit.records,reference.records.slice(4));
    } finally { await a.close(); await b.close(); }
    const reopened=await openJournal(paged);
    try{ await assert.rejects(reopened.range("time",{after:token}),/cursor/); }
    finally{ await reopened.close(); }
}));
