import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPacked, openPagedSync, packPagedVDON, packVDON, rewritePacked, rollbackPacked, snapshotHash } from "../src/api.ts";

for(const layout of ["P1","P2"] as const)test(`public ${layout} API rewrites only an expected revision and rolls back exact bytes`,async()=>{
    const dir=await mkdtemp(join(tmpdir(),"vindb-rewrite-api-"));
    let prior: ReturnType<typeof openPagedSync> | undefined;
    try{
        const before=join(dir,"old.vdon"),after=join(dir,"next.vdon"),target=join(dir,"catalog.vindb");
        const asVDON=(name:string)=>"Assets(id):\n  -\n    id: 'canvas'\n    name: '"+name+"'\n";
        await writeFile(before,asVDON("Old"));
        await writeFile(after,asVDON("New"));
        await (layout==="P1"?packVDON:packPagedVDON)(before,target);
        if(layout==="P2") prior=openPagedSync(target);
        const original=await readFile(target);
        const old=await snapshotHash(target);
        const changed=await rewritePacked(after,target,old.sha256);
        assert.equal(changed.previousSha256,old.sha256);
        assert.equal(changed.changed,true);
        assert.deepEqual(await readFile(changed.backup),original);
        await assert.rejects(rewritePacked(before,target,old.sha256),/revision|conflict|stale/i);
        const reader=layout==="P1"?await openPacked(target):openPagedSync(target);
        try {assert.equal(reader.collection("Assets").findUnique("canvas")?.name,"New");} finally {reader.close();}
        if(prior) assert.equal(prior.collection("Assets").findUnique("canvas")?.name,"Old");
        const returned=await rollbackPacked(target,changed.sha256,old.sha256);
        assert.equal(returned.sha256,old.sha256);
        assert.deepEqual(await readFile(target),original);
    }finally{prior?.close();await rm(dir,{recursive:true,force:true});}
});
