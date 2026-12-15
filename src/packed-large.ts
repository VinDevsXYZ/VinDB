import { hash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { Document } from "./api.ts";
import { LIMIT, MAX_ROWS, fail } from "./packed-pages.ts";

const HEADER = 24, SLOT = 48, DIGEST = 32, MAX_SEGMENTS = 8192;
type ID = string | number;
type Segment = { offset:number; size:number; rows:number; root:Buffer };
type Strategy = {strategy?: "input" | "index"};
type Resource = {
    collections: readonly string[];
    collection(name:string): {
        idField:string;
        count:number;
        findUnique(id:ID): Document | null;
        findMany(ids: readonly ID[], options?: Strategy): (Document | null)[];
        records(): Document[];
    };
    close():void;
};

function readAt(fd:number, bytes:Buffer, position:number) {
    for(let pos=0;pos<bytes.length;){
        const n=readSync(fd,bytes,pos,bytes.length-pos,position+pos);
        if(!n) fail("truncated large snapshot");
        pos+=n;
    }
}

function readManifest(fd: number) {
    const st=fstatSync(fd);
    if(!st.isFile()||!Number.isSafeInteger(st.size)||st.size<HEADER) fail("expected a regular large snapshot");
    const h=Buffer.allocUnsafe(HEADER);
    readAt(fd,h,0);
    if(h.toString("latin1",0,8)!=="VINDBP5\n") fail("expected VINDBP5");
    const n=h.readUInt32LE(8),meta=h.readUInt32LE(12),count=h.readBigUInt64LE(16);
    if(!n||n>MAX_SEGMENTS||(n&(n-1))!==0||meta<10||meta>2056||count>BigInt(n*MAX_ROWS))
        fail("invalid large manifest bounds");
    const manifestBytes=HEADER+meta+n*SLOT+DIGEST;
    if(st.size<manifestBytes) fail("truncated large manifest");
    const m=Buffer.allocUnsafeSlow(manifestBytes);
    readAt(fd,m,0);
    if(!h.equals(m.subarray(0,HEADER))) fail("large manifest header changed");
    const root=manifestBytes-DIGEST;
    if(!hash("sha256",m.subarray(0,root),"buffer").equals(m.subarray(root))) fail("large manifest checksum mismatch");
    let cur=HEADER;
    function name(){
        if(cur+4>HEADER+meta) fail("invalid large field length");
        const len=m.readUInt32LE(cur);
        cur+=4;
        if(!len||len>1024||cur+len>HEADER+meta) fail("invalid large field name");
        const bytes=m.subarray(cur,cur+len);
        cur+=len;
        if(!isUtf8(bytes)) fail("invalid large schema UTF-8");
        return bytes.toString("utf8");
    }
    const collection=name(), idField=name();
    if(cur!==HEADER+meta||!/^[A-Za-z_][A-Za-z_0-9]*$/.test(collection)) fail("invalid large schema");
    let pos=manifestBytes,rows=0;
    const parts:Segment[]=[];
    for(let i=0;i<n;i++,cur+=SLOT){
        const offset=m.readBigUInt64LE(cur),size=m.readUInt32LE(cur+8),records=m.readUInt32LE(cur+12);
        const root=m.subarray(cur+16,cur+48);
        if(offset!==BigInt(pos)||size>LIMIT||records>MAX_ROWS||size&&(!records||size<64)||
            !size&&(records||root.some(n=>n!==0))||size>st.size-pos) fail("invalid large segment bounds");
        parts.push({offset:pos,size,rows:records,root});
        pos+=size;
        rows+=records;
    }
    if(pos!==st.size||BigInt(rows)!==count) fail("large snapshot coverage mismatch");
    return {collection,idField,parts,rows,bytes:st.size,bits:Math.log2(n)};
}
function route(h:number,bits:number){
    if(!bits) return 0;
    h^=h>>>16; h=Math.imul(h,0x7feb352d); h^=h>>>15; h=Math.imul(h,0x846ca68b); h^=h>>>16;
    return h >>> (32-bits);
}

export function openLargeReader(path:string, limit=8, fingerprint:(id:ID)=>number,
                                openPart:(fd:number,start:number,size:number,root:Buffer)=>Resource){
    if(!Number.isInteger(limit)||limit<1||limit>16) throw RangeError("segmentCache must be between 1 and 16");
    const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK);
    try {
        const manifest=readManifest(fd);
        const cache=new Map<number,{reader:Resource; table:ReturnType<Resource["collection"]>}>();
        let closed=false,segmentOpens=0;
        const check=()=>{if(closed)throw Error("VinDB large snapshot reader closed");};
        function part(i:number){
            check();
            let h=cache.get(i);
            if(h){
                cache.delete(i);
                cache.set(i,h);
                return h.table;
            }
            const meta=manifest.parts[i];
            if(!meta.size) return undefined;
            const reader=openPart(fd,meta.offset,meta.size,meta.root);
            try {
                if(reader.collections.length!==1||reader.collections[0]!==manifest.collection) fail("large segment collection mismatch");
                const table=reader.collection(manifest.collection);
                if(table.idField!==manifest.idField||table.count!==meta.rows) fail("large segment schema or row count mismatch");
                h={reader,table};
            }catch(e){reader.close();throw e;}
            segmentOpens++;
            cache.set(i,h);
            if(cache.size>limit){
                const earliest=cache.keys().next().value!;
                cache.get(earliest)!.reader.close();
                cache.delete(earliest);
            }
            return h.table;
        }
        function findUnique(id:ID){
            check();
            const i=route(fingerprint(id),manifest.bits);
            return part(i)?.findUnique(id)??null;
        }
        function findMany(ids: readonly ID[],options?:Strategy){
            check();
            if(!Array.isArray(ids)||ids.length>256)throw RangeError("Expected at most 256 IDs");
            if(options?.strategy!==undefined&&options.strategy!=="input"&&options.strategy!=="index")
                throw TypeError("Unknown batch strategy");
            if(ids.length<16||options?.strategy!=="index")return Array.from(ids,findUnique);
            const grouped=new Map<number,{ids:ID[];slots:number[]}>();
            for(let slot=0;slot<ids.length;slot++){
                const id=ids[slot],i=route(fingerprint(id),manifest.bits);
                let group=grouped.get(i);
                if(!group){group={ids:[],slots:[]};grouped.set(i,group);}
                group.ids.push(id);group.slots.push(slot);
            }
            const output=new Array<Document|null>(ids.length).fill(null);
            for(const [i,group] of grouped){
                const found=part(i)?.findMany(group.ids,options);
                if(found) for(let j=0;j<found.length;j++) output[group.slots[j]]=found[j];
            }
            return output;
        }
        function* iterateRecords():Generator<Document>{
            for(let i=0;i<manifest.parts.length;i++){
                const segment=part(i);
                if(!segment)continue;
                for(const record of segment.records()){
                    check();
                    if(route(fingerprint(record[manifest.idField] as ID),manifest.bits)!==i)
                        fail("record routed outside large segment");
                    yield record;
                }
            }
        }
        return {
            collections:Object.freeze([manifest.collection]),
            collection(name:string) {
                check(); if(name!==manifest.collection) throw Error("No such collection: "+name);
                return {name,idField:manifest.idField,count:manifest.rows, findUnique, findMany, iterateRecords};
            },
            stats() {return {snapshotBytes:manifest.bytes,segments:manifest.parts.length,segmentOpens,cachedSegments:cache.size};},
            close(){
                if(closed)return;
                closed=true;
                try { for(const h of cache.values()) h.reader.close(); }
                finally { cache.clear();closeSync(fd); }
            },
        };
    } catch(e) { closeSync(fd);throw e; }
}
