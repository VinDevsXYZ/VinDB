import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { formatVDONCatalog, packVDON, protectCompact, protectFile, recoverFile } from "../src/api.ts";

const dir=await mkdtemp(join(tmpdir(),"vindb-compact-bench-"));const count=54888;
try{
    const rows=Array.from({length:count},(_,i)=>({
        id:`asset-${i}`,name:`Asset ${i}`,
        metadata:{kind:["material","mesh","audio"][i%3],license:"synthetic fixture only",tags:["catalog","demo"],version:1},
        published:i%5!==0,price:i%11===0?null:i%2000,
    }));
    const text=join(dir,"catalog.vdon"), packed=join(dir,"catalog.vindb"), json=join(dir,"catalog.json");
    const jsonText=JSON.stringify(rows);
    await writeFile(json,jsonText);
    await writeFile(text,await formatVDONCatalog([{collection:"GameCatalog",idField:"id",records:rows}]));
    await packVDON(text,packed);
    const ordinary=join(dir,"ordinary.vdr"),compact=join(dir,"compact.vdr"), restored=join(dir,"restored.vindb");
    let tick=performance.now();
    const normal=await protectFile(packed,ordinary);
    const regularMs=performance.now()-tick;
    tick=performance.now();
    const compressed=await protectCompact(packed,compact);
    const compactMs=performance.now()-tick;
    tick=performance.now();
    await recoverFile(compact,restored);
    const restoreMs=performance.now()-tick;
    assert.deepEqual(await readFile(restored),await readFile(packed));
    const protectedJSON=await protectCompact(json,join(dir,"json.vdr"));
    const protectedVDON=await protectCompact(text,join(dir,"source.vdr"));
    const restoredSource=join(dir,"restored.vdon"), repacked=join(dir,"repacked.vindb");
    await recoverFile(join(dir,"source.vdr"),restoredSource);
    await packVDON(restoredSource,repacked);
    assert.deepEqual(await readFile(repacked),await readFile(packed));
    console.log(JSON.stringify({count, minifiedJSONBytes:Buffer.byteLength(jsonText),
        vdonBytes:(await stat(text)).size,nativeBytes:(await stat(packed)).size, ordinaryProtectedBytes:normal.archiveBytes,
        compactProtectedBytes:compressed.archiveBytes, compactProtectedJSONBytes:protectedJSON.archiveBytes, compactProtectedVDONSourceBytes:protectedVDON.archiveBytes, codec:compressed.codec ?? "none",
        timingMs:{ordinaryProtect:regularMs,compactProtect:compactMs,compactRestore:restoreMs}},null,2));
}finally{await rm(dir,{recursive:true,force:true});}
