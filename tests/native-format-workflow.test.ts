import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkProtected, protectFile, recoverFile, parseVDONCatalog, packVDON, unpackVDON, openPacked } from "../src/api.ts";
import { load, readSource } from "../explorer/server.ts";

test("native authoring, packing, protection, and Explorer agree on a recovered multi-collection file", async()=>{
    const dir=await mkdtemp(join(tmpdir(),"vindb-native-flow-"));
    try {
        const source=join(dir,"catalog.vdon"),packed=join(dir,"catalog.vindb"),archive=join(dir,"catalog.vdr");
        const restored=join(dir,"restored.vindb"),unpacked=join(dir,"restored.vdon");
        const text=`^2 = {'kind': 'mesh', 'settings': {'visible': True}}

Assets(id):
  -
    id: 1
    item: ^2

Templates(id):
  -
    id: '01'
    item: ^2_delta({'kind': 'prefab'})
`;
        const expected=await parseVDONCatalog(text);
        await writeFile(source,text,{flag:"wx"});
        await packVDON(source,packed);
        const snapshot=await openPacked(packed);
        try{
            assert.deepEqual(snapshot.collections,["Assets","Templates"]);
            assert.deepEqual(snapshot.collection("Templates").findUnique("01"),expected[1].records[0]);
            assert.equal(snapshot.collection("Templates").findUnique("1"),null);
        }finally{snapshot.close();}
        const protection=await protectFile(packed,archive);
        const good=await readFile(packed), damaged=await readFile(archive);
        const firstDataByte=81+protection.parityChunks*(44+protection.chunkBytes)+44;
        damaged[firstDataByte]^=4; // erase the packed format magic, leaving its parity intact
        await writeFile(archive,damaged);
        await rm(packed);
        const repair=await checkProtected(archive);
        assert.ok(repair.recoveredChunks.length);
        await recoverFile(archive,restored);
        assert.deepEqual(await readFile(restored),good);
        assert.deepEqual(await load(restored),expected);
        assert.deepEqual(await readSource("catalog.vindb",good),expected);
        await unpackVDON(restored,unpacked);
        assert.deepEqual(await parseVDONCatalog(await readFile(unpacked,"utf8")),expected);
    }finally{await rm(dir,{recursive:true,force:true});}
});
