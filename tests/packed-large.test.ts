import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,openSync,closeSync,readFileSync,writeFileSync,writeSync,rmSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {SegmentSlots} from "../src/packed-pages.ts";
import {openLargePagedSync,packLargeJSONL,verifyLargePacked} from "../src/api.ts";

test("single-file large snapshot compiles, verifies, and reads typed IDs and intact fields", async () => {
    const dir=mkdtempSync(join(tmpdir(),"vin-large-"));
    try {
        const file=join(dir,"rows.jsonl"), out=join(dir,"data.vindb");
        writeFileSync(file,'{"id":1,"name":null}\n{"id":"1","name":"literal"}\n{"id":"á😀"}\n{"id":0,"child":{"list":[null,42]}}\n');
        const report=await packLargeJSONL(file,out,{collection:"Items",idField:"id"});
        assert.deepEqual(await verifyLargePacked(out),report);
        assert.equal(report.records,4);
        assert.equal(report.segments,1);
        const db=openLargePagedSync(out,{segmentCache:1});
        const col=db.collection("Items");
        assert.equal(db.stats().segmentOpens,0);
        assert.equal(col.count,4);
        assert.deepEqual(col.findMany([1,"1","á😀",0,999]),
            [{id:1,name:null},{id:"1",name:"literal"},{id:"á😀"},{id:0,child:{list:[null,42]}},null]);
        assert.equal(db.stats().segmentOpens,1);
        assert.equal(db.stats().cachedManifests,0);
        assert.equal([...col.iterateRecords()].length,4);
        db.close();db.close();
        assert.throws(()=>col.findUnique(1),/closed/);

        const good=readFileSync(out);
        const manifestBytes=24+good.readUInt32LE(12)+48+32;
        // A valid outer checksum does not launder a different embedded root.
        const wrongRoot=Buffer.from(good);
        wrongRoot[manifestBytes-32-32]^=1;
        createHash("sha256").update(wrongRoot.subarray(0,manifestBytes-32)).digest().copy(wrongRoot,manifestBytes-32);
        const tamper=join(dir,"tamper.vindb");
        writeFileSync(tamper,wrongRoot);
        const broken=openLargePagedSync(tamper);
        try{assert.throws(()=>broken.collection("Items").findUnique(1),/segment manifest mismatch/);}
        finally {broken.close();}
        await assert.rejects(verifyLargePacked(tamper),/segment .*manifest mismatch/);
        const wrongPage=Buffer.from(good);
        wrongPage[wrongPage.length-1]^=1;
        writeFileSync(tamper,wrongPage);
        const damaged=openLargePagedSync(tamper);
        try{assert.throws(()=>damaged.collection("Items").findUnique(1),/checksum mismatch/);}
        finally{damaged.close();}
        await assert.rejects(verifyLargePacked(tamper),/checksum mismatch/);
        writeFileSync(tamper,good.subarray(0,good.length-1));
        assert.throws(()=>openLargePagedSync(tamper),/bounds|coverage/);
        writeFileSync(tamper,good);
        await assert.rejects(packLargeJSONL(file,out,{collection:"Items",idField:"id"}),/file exists/i);
        assert.deepEqual(readFileSync(out),good);
        const dupe=join(dir,"dup.vindb");
        writeFileSync(file,'{"id":1}\n{"id":1}\n');
        await assert.rejects(packLargeJSONL(file,dupe,{collection:"Items",idField:"id"}),/duplicate record ID/);
        assert.equal(existsSync(dupe),false);
    } finally {rmSync(dir,{recursive:true,force:true});}
});

test("large reader accepts an empty logical collection",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"vin-large-empty-"));
    try{
        const file=join(dir,"rows.jsonl"), out=join(dir,"data.vindb");
        writeFileSync(file,"\n");
        const report=await packLargeJSONL(file,out,{collection:"Empty",idField:"id"});
        assert.equal(report.records,0);
        assert.deepEqual(await verifyLargePacked(out),report);
        const db=openLargePagedSync(out);
        try{
            assert.equal(db.collection("Empty").count,0);
            assert.equal(db.collection("Empty").findUnique(1),null);
        }finally{db.close();}
    }finally{rmSync(dir,{recursive:true,force:true});}
});

test("large snapshot stores and verifies more than one million real rows in one file",
    {skip:process.env.VINDB_LARGE_SCALE!=="1"},async()=>{
    const n=1_000_003;
    const dir=mkdtempSync(join(tmpdir(),"vin-large-million-"));
    try{
        const file=join(dir,"rows.jsonl"),out=join(dir,"data.vindb");
        const f=openSync(file,"wx");
        try{
            for(let first=0;first<n;first+=12000){
                let batch="";
                for(let i=first;i<Math.min(first+12000,n);i++)
                    batch+=i%3 ? `{"id":${i}}\n` : `{"id":${i},"v":null}\n`;
                writeSync(f,batch);
            }
        }finally{closeSync(f);}
        const start=performance.now();
        const report=await packLargeJSONL(file,out,{collection:"Million",idField:"id"});
        const packedMs=performance.now()-start;
        assert.equal(report.records,n);
        assert.ok(report.segments>1);
        assert.deepEqual(await verifyLargePacked(out),report);
        const opened=performance.now();
        const db=openLargePagedSync(out,{segmentCache:1});
        try{
            const c=db.collection("Million");
            const first=c.findUnique(n-1);
            const openAndFirstMs=performance.now()-opened;
            assert.deepEqual(first,{id:n-1,v:null});
            assert.equal(c.count,n);
            const ids=Array.from({length:128},(_,x)=>x*7919% n);
            ids[0]=0;ids[1]=n;ids[2]=0;ids[3]=n-1;ids[4]=1_000_000;
            const expected=ids.map(id=>id>=n?null:id%3?{id}:{id,v:null});
            assert.deepEqual(c.findMany(ids,{strategy:"index"}),expected);
            assert.deepEqual(c.findMany(ids),expected);
            assert.ok(db.stats().cachedSegments<=1);
            console.log(JSON.stringify({...report,packedMs,openAndFirstMs}));
        }finally{db.close();}
    }finally{rmSync(dir,{recursive:true,force:true});}
});

// The prefix is intentionally a sparse hole. These placeholder segments are
// not valid snapshots and must never be opened; only the requested final
// segment is a real, verified P4 payload. This checks actual seek arithmetic,
// not full-file verification or benchmarking a multi-gigabyte dataset.
test("point reads cross signed and unsigned 32-bit file positions",async()=>{
    function bucket(id:number){
        let h=2166136261;
        for(const b of Buffer.from("i:"+id)) h=Math.imul(h^b,16777619);
        h^=h>>>16;h=Math.imul(h,0x7feb352d);h^=h>>>15;h=Math.imul(h,0x846ca68b);h^=h>>>16;
        return h>>>27;
    }
    let id=0;
    while(bucket(id)!==31) id++;
    const dir=mkdtempSync(join(tmpdir(),"vin-large-offset-"));
    try{
        const file=join(dir,"rows.jsonl"),orig=join(dir,"small.vindb"),sparse=join(dir,"sparse.vindb");
        writeFileSync(file,JSON.stringify({id,v:"past 32 bits"})+"\n");
        await packLargeJSONL(file,orig,{collection:"T",idField:"id"});
        const src=readFileSync(orig),meta=src.readUInt32LE(12),start=24+meta+48+32;
        const real=src.subarray(start),root=src.subarray(start-64,start-32);
        const count=32, header=Buffer.alloc(24+meta+48*count+32);
        src.copy(header,0,0,24+meta);
        header.writeUInt32LE(count,8);
        let offset=header.length;
        for(let i=0;i<count;i++){
            const at=24+meta+48*i;
            header.writeBigUInt64LE(BigInt(offset),at);
            if(i<count-1){header.writeUInt32LE(256*1024*1024,at+8);header.writeUInt32LE(1,at+12);offset+=256*1024*1024;}
            else {header.writeUInt32LE(real.length,at+8);header.writeUInt32LE(1,at+12);root.copy(header,at+16);}
        }
        header.writeBigUInt64LE(BigInt(count),16);
        assert.ok(offset>2**32);
        createHash("sha256").update(header.subarray(0,header.length-32)).digest().copy(header,header.length-32);
        const fd=openSync(sparse,"wx");
        try{
            writeSync(fd,header,0,header.length,0);
            writeSync(fd,real,0,real.length,offset);
        }finally{closeSync(fd);}
        const db=openLargePagedSync(sparse);
        try{assert.deepEqual(db.collection("T").findUnique(id),{id,v:"past 32 bits"});assert.equal(db.stats().segmentOpens,1);}
        finally{db.close();}
    }finally{rmSync(dir,{recursive:true,force:true});}
});

test("evicted segment reuses only its verified manifest and rechecks changed body bytes",async()=>{
    function bucket(id:number){
        let h=2166136261;
        for(const b of Buffer.from("i:"+id)) h=Math.imul(h^b,16777619);
        h^=h>>>16;h=Math.imul(h,0x7feb352d);h^=h>>>15;h=Math.imul(h,0x846ca68b);h^=h>>>16;
        return h>>>31;
    }
    const ids=[0,0];
    for (let i=0;i<ids.length;i++) while(bucket(ids[i])!==i) ids[i]++;
    const dir=mkdtempSync(join(tmpdir(),"vin-large-cache-"));
    try{
        const source=join(dir,"data.jsonl"), output=join(dir,"both.vindb");
        const singles=[];
        for(const id of ids){
            const part=join(dir,String(id)+".vindb");
            writeFileSync(source,JSON.stringify({id,name:"row-"+id})+"\n");
            await packLargeJSONL(source,part,{collection:"Items",idField:"id"});
            singles.push(readFileSync(part));
        }
        const meta=singles[0].readUInt32LE(12), slots=24+meta;
        const header=Buffer.alloc(slots+2*48+32);
        singles[0].copy(header,0,0,slots);
        header.writeUInt32LE(2,8);
        header.writeBigUInt64LE(2n,16);
        let pos=header.length;
        const parts=singles.map((b,i)=>{
            const row=slots+i*48;
            b.copy(header,row,slots,slots+48);
            header.writeBigUInt64LE(BigInt(pos),row);
            const payload=b.subarray(slots+48+32);
            pos+=payload.length;
            return payload;
        });
        createHash("sha256").update(header.subarray(0,header.length-32)).digest().copy(header,header.length-32);
        writeFileSync(output,Buffer.concat([header,...parts]));
        await verifyLargePacked(output);
        const db=openLargePagedSync(output,{segmentCache:1});
        try{
            const items=db.collection("Items"), id=ids[0], other=ids[1];
            assert.equal(db.stats().manifestReads,0);
            assert.deepEqual(items.findUnique(id),{id,name:"row-"+id});
            assert.deepEqual(items.findUnique(other),{id:other,name:"row-"+other});
            assert.deepEqual(items.findUnique(id),{id,name:"row-"+id});
            assert.deepEqual(items.findUnique(other),{id:other,name:"row-"+other});
            assert.equal(db.stats().segmentOpens,4);
            assert.equal(db.stats().manifestReads,2);
            assert.equal(db.stats().cachedSegments,1);
            assert.equal(db.stats().cachedManifests,2);
            const fd=openSync(output,"r+");
            try{
                const last=parts[0].at(-1)!;
                writeSync(fd,Buffer.from([last^1]),0,1,header.length+parts[0].length-1);
            }finally{closeSync(fd);}
            assert.throws(()=>items.findUnique(id),/checksum mismatch/);
            assert.equal(db.stats().manifestReads,2);
        }finally{db.close();}
        assert.equal(db.stats().cachedManifests,0);
        assert.equal(db.stats().manifestCacheBytes,0);
    }finally{rmSync(dir,{recursive:true,force:true});}
});

test("large segment accepts equal block fences for colliding IDs, rejects reordered fences even if resealed",async()=>{
    // Put this real FNV32 collision at slots 255 and 256. Both blocks must
    // have the same maximum fingerprint, but the IDs are not interchangeable.
    const left="id89533", right="id488899", collision=2152951883;
    const fingerprint=(id:string)=>{
        let h=2166136261;
        for(const byte of Buffer.from("s:"+id)) h=Math.imul(h^byte,16777619);
        return h>>>0;
    };
    assert.equal(fingerprint(left),collision);
    assert.equal(fingerprint(right),collision);
    const ids:string[]=[];
    for(let i=0;ids.length<255;i++){
        const id="filler-"+i;
        if(fingerprint(id)<collision)ids.push(id);
    }
    ids.push(left,right);
    const dir=mkdtempSync(join(tmpdir(),"vin-large-fences-"));
    try{
        const file=join(dir,"rows.jsonl"), out=join(dir,"data.vindb");
        writeFileSync(file,ids.map(id=>JSON.stringify({id})).join("\n")+"\n");
        const report=await packLargeJSONL(file,out,{collection:"Items",idField:"id"});
        assert.equal(report.segments,1);
        assert.deepEqual(await verifyLargePacked(out),report);
        const db=openLargePagedSync(out,{segmentCache:1});
        try{
            const items=db.collection("Items");
            const keys=[right,left,...ids.slice(0,20),right,"missing"];
            assert.deepEqual(items.findMany(keys,{strategy:"index"}),keys.map(id=>id==="missing"?null:{id}));
            for(const id of ids)assert.deepEqual(items.findUnique(id),{id});
            assert.equal(db.stats().segmentOpens,1);
        }finally{db.close();}

        const bytes=readFileSync(out), slot=24+bytes.readUInt32LE(12), start=slot+48+32;
        const pages=Math.ceil(bytes.readUInt32LE(start+8)/8192);
        const fences=start+24+pages*32;
        assert.equal(bytes.readUInt32LE(start+12),2);
        assert.equal(bytes.readUInt32LE(fences),collision);
        assert.equal(bytes.readUInt32LE(fences+4),collision);
        bytes.writeUInt32LE(collision-1,fences+4);
        const jumps=Math.ceil(bytes.readUInt32LE(start+16)/64), root=fences+8+jumps*4;
        const digest=createHash("sha256").update(bytes.subarray(start,root)).digest();
        digest.copy(bytes,root);
        digest.copy(bytes,slot+16);
        createHash("sha256").update(bytes.subarray(0,start-32)).digest().copy(bytes,start-32);
        writeFileSync(out,bytes);
        const broken=openLargePagedSync(out);
        try{assert.throws(()=>broken.collection("Items").findUnique(right),/unordered index directory/);}
        finally{broken.close();}
    }finally{rmSync(dir,{recursive:true,force:true});}
});

test("short-lived segment slots promote without dropping hits or changing FIFO limits",()=>{
    for(const compact of [true,false])for(const limit of [96,128] as const){
        const cache=new SegmentSlots<number>(8192,limit,compact);
        const keys=Array.from({length:limit+3},(_,i)=>i*61%8192);
        for(const [i,key] of keys.entries()){
            assert.equal(cache.get(key),undefined);
            cache.insert(key,i);
            // Read every retained slot, including the oldest one. Hits
            // must not refresh its FIFO position, even after promotion.
            for(let j=0;j<=i;j++)
                assert.equal(cache.get(keys[j]),j<=i-limit?undefined:j);
        }
        cache.clear();
        for(const key of keys)assert.equal(cache.get(key),undefined);
    }
});
