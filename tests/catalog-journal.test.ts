import assert from "node:assert/strict";
import { test } from "node:test";
import { access, appendFile, copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
    compactCatalogJournal, connectCatalogJournal, createCatalogJournal, createJournal, openCatalogJournal, openJournal,
    restoreCatalogJournal, VinDBJournalError,
} from "../src/api.ts";

const schema = [
    {collection:"Customers",idField:"id",indexes:["balance"]},
    {collection:"Orders",idField:"orderId",indexes:["state"]},
];
async function fixture(run: (dir:string)=>Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(),"vindb-catalog-test-"));
    try { await run(dir); } finally { await rm(dir,{force:true,recursive:true}); }
}

test("multi-collection commits are atomic, scoped by typed ID, and queried by one global revision",()=>fixture(async dir=>{
    const path = join(dir,"live.vj");
    await createCatalogJournal(path,schema);
    const db = await openCatalogJournal(path);
    try {
        assert.deepEqual(db.startup.collections,["Customers","Orders"]);
        assert.throws(()=>db.collection("Missing"),/Unknown/);
        await assert.rejects(openCatalogJournal(path),/writer lock/);
        const customers = db.collection("Customers"), orders = db.collection("Orders");
        const shared = {warehouse:"a".repeat(4096),mixed:[null,1,"café 🌎",{"<":"&"}]};
        const start = (await stat(path)).size;
        await db.commit(0,[
            {collection:"Orders",changes:[{put:{orderId:7,state:"new",detail:shared}},{put:{orderId:"7",state:"draft"}}]},
            {collection:"Customers",changes:[{put:{id:7,balance:20,detail:shared}}]},
        ]);
        const after = (await stat(path)).size;
        assert.ok(after-start < 4600,"the large value is written once across collection boundaries");
        assert.deepEqual(await customers.get(7),{record:{balance:20,detail:shared,id:7},revision:1});
        assert.deepEqual((await orders.getMany([7,"7","missing",7])).records,[
            {orderId:7,state:"new",detail:shared},{orderId:"7",state:"draft"},null,{orderId:7,state:"new",detail:shared},
        ]);
        assert.deepEqual(await db.getMany([{collection:"Customers",id:7},{collection:"Orders",id:"7"}]),{
            revision:1,records:[{id:7,balance:20,detail:shared},{orderId:"7",state:"draft"}],
        });
        await assert.rejects(db.commit(0,[{collection:"Customers",changes:[{delete:7}]}]),
            e=>e instanceof VinDBJournalError && e.code==="conflict");
        await assert.rejects(db.commit(1,[
            {collection:"Customers",changes:[{patch:{id:7,set:{balance:8}}}]},
            {collection:"Orders",changes:[{patch:{id:7,set:{state:[]}}}]},
        ]),/indexed value/);
        assert.equal((await stat(path)).size,after);
        assert.equal((await customers.get(7)).record?.balance,20);
        await assert.rejects(db.commit(1,[{collection:"Orders",changes:[{delete:7},{delete:7}]}]),/duplicate ID/);
        await assert.rejects(db.commit(1,[{collection:"Orders",changes:[{delete:7}]},{collection:"Orders",changes:[{delete:"7"}]}]),/repeated collection/);
        await db.commit(1,[
            {collection:"Customers",changes:[{patch:{id:7,set:{balance:8}}}]},
            {collection:"Orders",changes:[{patch:{id:7,set:{state:"paid"},unset:["detail"]}},{delete:"7"}]},
        ]);
        assert.ok((await stat(path)).size-after<180,"delta does not rewrite unchanged fields");
        assert.equal((await orders.range("state",{gte:"paid"})).records.length,1);
        assert.equal((await customers.find("balance",20)).total,0);
        await assert.rejects(orders.getMany(Array(257).fill(7)),/256/);
    } finally { await db.close(); }
    const reopened = await openCatalogJournal(path);
    try {
        assert.equal(reopened.startup.revision,2);
        assert.equal((await reopened.collection("Customers").get(7)).record?.balance,8);
        assert.deepEqual(await reopened.collection("Orders").getMany(["7",7]),{records:[null,{orderId:7,state:"paid"}],revision:2});
        assert.equal((await reopened.collection("Customers").find("balance",8)).total,1);
        assert.equal(reopened.startup.recoveredTailBytes,0);
    } finally { await reopened.close(); }
}));

test("torn catalog commits roll back together; complete bad checksums do not repair",()=>fixture(async dir=>{
    const path = join(dir,"live.vj");
    await createCatalogJournal(path,schema);
    const db = await openCatalogJournal(path);
    const before = (await stat(path)).size;
    try {
        await db.commit(0,[
            {collection:"Customers",changes:[{put:{id:1,balance:1}}]},
            {collection:"Orders",changes:[{put:{orderId:1,state:"paid"}}]},
        ]);
    } finally { await db.close(); }
    const source = await readFile(path);
    for (const bytes of [1,7,8,9,39,40,source.length-before-1]) {
        const cut = join(dir,"cut"+bytes+".vj");
        await writeFile(cut,source.subarray(0,before+bytes));
        const recovered = await openCatalogJournal(cut);
        try {
            assert.equal(recovered.startup.recoveredTailBytes,bytes);
            assert.equal(recovered.startup.revision,0);
            for (const name of recovered.startup.collections) {
                assert.deepEqual(await recovered.collection(name).get(1),{record:null,revision:0});
            }
        } finally { await recovered.close(); }
        assert.equal((await stat(cut)).size,before);
    }
    const corrupt = join(dir,"corrupt.vj");
    source[source.length-1] ^= 1;
    await writeFile(corrupt,source);
    await assert.rejects(openCatalogJournal(corrupt),/checksum/);
    assert.deepEqual(await readFile(corrupt),source);
}));

test("a verified backup can move to a new owner; outdated or corrupt copies fail the receipt check",()=>fixture(async dir=>{
    const path = join(dir,"live.vj"), backup = join(dir,"copy.vj"), target = join(dir,"restored.vj");
    await createCatalogJournal(path,schema);
    const db = await openCatalogJournal(path);
    let receipt: Awaited<ReturnType<typeof db.backup>>;
    try {
        await db.commit(0,[{collection:"Customers",changes:[{put:{id:1,balance:25}}]}]);
        receipt = await db.backup(backup);
        assert.equal(receipt.revision,1);
        assert.equal(receipt.sha256,createHash("sha256").update(await readFile(backup)).digest("hex"));
        await assert.rejects(db.backup(backup),/file exists/i);
        await db.commit(1,[{collection:"Orders",changes:[{put:{orderId:1,state:"paid"}}]}]);
        assert.deepEqual(await db.backup(join(dir,"second.vj")).then(r=>r.revision),2);
    } finally { await db.close(); }
    const different = join(dir,"wrong.vj");
    await copyFile(backup,different);
    await appendFile(different,"x");
    await assert.rejects(restoreCatalogJournal(different,target,receipt!.sha256),/SHA-256/);
    const wrongHash = createHash("sha256").update(await readFile(different)).digest("hex");
    await assert.rejects(restoreCatalogJournal(different,target,wrongHash),/incomplete catalog transaction/);
    await assert.rejects(access(target),/ENOENT/);
    assert.deepEqual(await restoreCatalogJournal(backup,target,receipt!.sha256),receipt!);
    await assert.rejects(restoreCatalogJournal(backup,target,receipt!.sha256),/file exists/i);
    const restored = await openCatalogJournal(target);
    try {
        assert.equal((await restored.collection("Customers").get(1)).record?.balance,25);
        assert.equal((await restored.collection("Orders").get(1)).record,null);
        await restored.commit(1,[{collection:"Orders",changes:[{put:{orderId:1,state:"queued"}}]}]);
    } finally { await restored.close(); }
}));

test("catalog and legacy journals cannot silently open or modify each other's files",()=>fixture(async dir=>{
    const legacy = join(dir,"legacy.vj"), catalog = join(dir,"catalog.vj");
    await createJournal(legacy,schema[0]);
    await createCatalogJournal(catalog,schema);
    await assert.rejects(openCatalogJournal(legacy),/invalid catalog journal header/);
    await assert.rejects(openJournal(catalog),/invalid journal header/);
    await assert.rejects(createCatalogJournal(join(dir,"duplicate.vj"),[schema[0],schema[0]]),/duplicate collection/);
    await assert.rejects(createCatalogJournal(join(dir,"empty.vj"),[]),/expected 1/);
}));

test("two independent socket clients share commits without independent file owners",()=>fixture(async dir=>{
    const path = join(dir,"live.vj");
    // Unix socket paths are short on both supported platforms.
    const socketDir = await mkdtemp("/tmp/vj-");
    const socket = join(socketDir,"s");
    const binary = resolve(process.env.VINDB_BINARY ?? "bin/vindb");
    const clients: Awaited<ReturnType<typeof connectCatalogJournal>>[] = [];
    await createCatalogJournal(path,schema);
    try {
        await assert.rejects(connectCatalogJournal(socket),/ENOENT/);
        const server = spawn(binary,["journal-catalog-listen",path,socket],{stdio:["ignore","pipe","pipe"]});
        const done = once(server,"exit");
        const hello = createInterface({input:server.stdout})[Symbol.asyncIterator]();
        try {
            assert.equal(JSON.parse((await hello.next()).value).ready,true);
            assert.equal((await stat(socket)).mode & 0o777,0o600);
            for (let i=0;i<2;i++) clients.push(await connectCatalogJournal(socket));
            const [a,b] = clients;
            await assert.rejects(openCatalogJournal(path),/writer lock/);
            await a.commit(0,[
                {collection:"Customers",changes:[{put:{id:1,balance:0}}]},
                {collection:"Orders",changes:[{put:{orderId:1,state:"start"}}]},
            ]);
            await Promise.all(clients.map(async db=>{
                for(let i=0;i<4;i++) {
                    for (;;) {
                        const {revision,record} = await db.collection("Customers").get(1);
                        try {
                            await db.commit(revision,[{collection:"Customers",changes:[{patch:{id:1,set:{balance:Number(record!.balance)+1}}}]}]);
                            break;
                        } catch (err) {
                            if (!(err instanceof VinDBJournalError && err.code==="conflict")) throw err;
                        }
                    }
                }
            }));
            assert.deepEqual(await b.getMany([{collection:"Customers",id:1},{collection:"Orders",id:1}]),{
                revision:9,records:[{id:1,balance:8},{orderId:1,state:"start"}],
            });
        } finally {
            await Promise.all(clients.map(c=>c.close()));
            server.kill("SIGTERM");
            await done;
            await hello.return?.();
        }
        await assert.rejects(access(socket),/ENOENT/);
        const reopened = await openCatalogJournal(path);
        try { assert.equal(reopened.startup.revision,9); } finally { await reopened.close(); }
    } finally { await rm(socketDir,{recursive:true,force:true}); }
}));

const frameEnd = (b:Buffer,at:number)=>at+40+b.readUInt32BE(at);
test("offline checkpoints preserve all live rows, indexes, revision and the append path",()=>fixture(async dir=>{
    const source=join(dir,"history.vj"), compact=join(dir,"checkpoint.vj"), backup=join(dir,"backup.vj");
    await createCatalogJournal(source,schema);
    const live=await openCatalogJournal(source);
    try {
        await assert.rejects(compactCatalogJournal(source,compact),/closed before compaction/);
        await live.commit(0,[
            {collection:"Customers",changes:Array.from({length:280},(_,id)=>({put:{id,balance:id,shared:{data:"x".repeat(500)}}}))},
            {collection:"Orders",changes:[{put:{orderId:1,state:"draft"}},{put:{orderId:2,state:"new"}}]},
        ]);
        for (let r=1;r<45;r++) await live.commit(r,[
            {collection:"Customers",changes:[{patch:{id:5,set:{balance:300+r}}}]},
            {collection:"Orders",changes:r===1?[{delete:2}]:[{patch:{id:1,set:{state:"p"+r}}}]},
        ]);
    } finally { await live.close(); }
    const original = await readFile(source);
    const r = await compactCatalogJournal(source,compact);
    assert.equal(r.revision,45);
    assert.equal(r.records,281);
    assert.equal(r.collections,2);
    assert.equal(r.sourceBytes,original.length);
    assert.ok(r.checkpointBytes<r.sourceBytes);
    assert.deepEqual(await readFile(source),original);
    await assert.rejects(compactCatalogJournal(source,compact),/file exists/i);
    const checkpoint=await readFile(compact);
    assert.equal(checkpoint.subarray(0,8).toString(),"VINDBJ7\n");
    const meta=frameEnd(checkpoint,8), first=frameEnd(checkpoint,meta), other=frameEnd(checkpoint,first);
    assert.ok(other<checkpoint.length);
    for(const [name,broken] of [
        ["shortmeta",checkpoint.subarray(0,meta+30)],
        ["tornchunk",checkpoint.subarray(0,first+45)],
        ["missingchunk",Buffer.concat([checkpoint.subarray(0,first),checkpoint.subarray(other)])],
        ["truncated",checkpoint.subarray(0,checkpoint.length-1)],
    ] as const){
        const path=join(dir,name+".vj");
        await writeFile(path,broken);
        await assert.rejects(openCatalogJournal(path),/checkpoint/i);
        await assert.rejects(compactCatalogJournal(path,join(dir,name+"-output.vj")),/checkpoint/i);
        assert.deepEqual(await readFile(path),broken);
    }
    {
        const bad=Buffer.from(checkpoint), path=join(dir,"mutated-checkpoint.vj");
        bad[other+40] ^= 1;
        await writeFile(path,bad);
        await assert.rejects(openCatalogJournal(path),/checkpoint.*checksum/i);
        const substituted=Buffer.from(checkpoint);
        // Change the schema to another valid name and recompute its frame hash.
        // This must still fail because the checkpoint binds the schema too.
        const schemaRaw=substituted.subarray(48,meta);
        const at=schemaRaw.indexOf("Orders");
        assert.ok(at>=0);
        schemaRaw.write("Orders".toUpperCase(),at);
        createHash("sha256").update(schemaRaw).digest().copy(substituted,16);
        await writeFile(path,substituted);
        await assert.rejects(openCatalogJournal(path),/checkpoint content mismatch/);
    }
    const db=await openCatalogJournal(compact);
    let receipt: Awaited<ReturnType<typeof db.backup>>;
    try {
        assert.equal(db.startup.revision,45);
        assert.equal((await db.collection("Orders").get(2)).record,null);
        assert.equal((await db.collection("Orders").find("state","p44")).total,1);
        assert.deepEqual((await db.collection("Customers").range("balance",{gte:340})).records.map(row=>row.id),[5]);
        await assert.rejects(db.commit(2,[{collection:"Orders",changes:[{delete:1}]}]),/revision conflict/);
        await db.commit(45,[{collection:"Orders",changes:[{patch:{id:1,set:{state:"paid"}}}]}]);
        receipt=await db.backup(backup);
        assert.equal(receipt.revision,46);
    } finally { await db.close(); }
    await appendFile(compact,Buffer.from([0,0,0]));
    const reopened=await openCatalogJournal(compact);
    try {
        assert.equal(reopened.startup.recoveredTailBytes,3);
        assert.equal((await reopened.collection("Orders").get(1)).record?.state,"paid");
    } finally { await reopened.close(); }
    const restored=join(dir,"restored.vj");
    assert.deepEqual(await restoreCatalogJournal(backup,restored,receipt!.sha256),receipt!);
    const recompressed=await compactCatalogJournal(restored,join(dir,"second.vj"));
    assert.equal(recompressed.revision,46);
}));

test("a checkpoint can preserve an empty schema at revision zero",()=>fixture(async dir=>{
    const source=join(dir,"empty.vj"),compact=join(dir,"empty-checkpoint.vj");
    await createCatalogJournal(source,schema);
    const r=await compactCatalogJournal(source,compact);
    assert.equal(r.revision,0);
    assert.equal(r.records,0);
    const db=await openCatalogJournal(compact);
    try{
        assert.deepEqual(db.startup.collections,["Customers","Orders"]);
        await db.commit(0,[{collection:"Orders",changes:[{put:{orderId:1,state:"new"}}]}]);
    } finally { await db.close(); }
}));
