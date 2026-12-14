import assert from "node:assert/strict";
import {createHash, hash} from "node:crypto";
import {mkdtemp, readFile, rm, writeFile, stat} from "node:fs/promises";
import {platform, arch, tmpdir} from "node:os";
import {join} from "node:path";
import {gzipSync} from "node:zlib";
import {compressPagedVDON, expandPagedVDON, formatVDONCatalog, openPagedSync, packPagedVDON} from "../src/api.ts";

const root=await mkdtemp(join(tmpdir(),"vindb-compression-bench-"));
const count=54888, trials=30, warmIds=2400, repeats=5;
const ids=Array.from({length:warmIds},(_,i)=>i*137%count);
const stats=(samples:number[]) => {
    const sorted=samples.sort((a,b)=>a-b), at=(n:number) => +sorted[Math.ceil(n*sorted.length)-1].toFixed(3);
    return {n:sorted.length,p50:at(.5),p95:at(.95),p99:at(.99)};
};
async function measure(diverse:boolean) {
    const rows=Array.from({length:count},(_,i)=>({
        id:"asset-"+i,name:"Asset "+i,
        metadata:{kind:["material","mesh","audio"][i%3],license:"synthetic fixture only",tags:["catalog","demo"],version:1},
        published:i%5!==0,price:i%11===0?null:i%2000,
        ...(diverse?{digest:hash("sha256","synthetic asset "+i,"hex")}:{}),
    }));
    const paths=["data.vdon","snapshot.vindb","compressed.vindb","expanded.vindb"].map(name=>join(root,(diverse?"diverse-":"catalog-")+name));
    await writeFile(paths[0],await formatVDONCatalog([{collection:"GameCatalog",idField:"id",records:rows}]));
    await packPagedVDON(paths[0],paths[1]);
    const compressStart=performance.now();
    await compressPagedVDON(paths[1],paths[2]);
    const compressAndVerifyMs=+(performance.now()-compressStart).toFixed(1);
    await expandPagedVDON(paths[2],paths[3]);
    const p2=await readFile(paths[1]);
    assert.deepEqual(await readFile(paths[3]),p2);
    const versions = ["p2","p3"].map((version,i) => ({
        name:version, path:paths[i+1], first:[] as number[], warm:[] as number[],
        onDiskBytes:[] as number[], verifiedPages:[] as number[],
    }));
    for(let trial=0;trial<trials;trial++) {
        const row=rows[ids[trial]];
        for(const j of [trial%2,(trial+1)%2]) {
            const v=versions[j];
            const start=performance.now();
            const db=openPagedSync(v.path);
            try {
                const got=db.collection("GameCatalog").findUnique(row.id);
                v.first.push(performance.now()-start);
                assert.deepEqual(got,row);
                const s=db.readStats();
                v.onDiskBytes.push(s.bytesRead);v.verifiedPages.push(s.verifiedPages);
            } finally { db.close(); }
        }
    }
    const readers=versions.map(v=>openPagedSync(v.path));
    try {
        const tables=readers.map(db=>db.collection("GameCatalog"));
        for(const i of ids) for(const table of tables) assert.deepEqual(table.findUnique(rows[i].id),rows[i]);
        for(let round=0;round<repeats;round++) for(const j of [round%2,(round+1)%2]) for(const i of ids) {
            const row=rows[i],start=performance.now(),got=tables[j].findUnique(row.id);
            versions[j].warm.push((performance.now()-start)*1000);
            assert.deepEqual(got,row);
        }
    } finally { for(const db of readers) db.close(); }
    return {
        fixtureSha256:createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
        fixtureRows:count,exactP2RoundTrip:true,
        bytes:{ p2:p2.length, p3:(await stat(paths[2])).size, gzipLevel9NotQueryable:gzipSync(p2,{level:9}).length },
        compressAndVerifyMs,
        readers:Object.fromEntries(versions.map(v=>[v.name,{openAndFirstMs:stats(v.first),warmLookupUs:stats(v.warm),diskBytesAtFirstHit:stats(v.onDiskBytes),verifiedPagesAtFirstHit:stats(v.verifiedPages)}])),
    };
}
try {
    console.log(JSON.stringify({environment:{platform:platform(),arch:arch(),node:process.version},
        conditions:"Synthetic sources, local storage, warm OS cache not explicitly flushed, unopened reader each first hit, one batch of 2400 verified warmups before single-ID warm reads. Gzip is a distribution-only size control.",
        catalog:await measure(false),diverse:await measure(true)},null,2));
} finally { await rm(root,{recursive:true,force:true}); }
