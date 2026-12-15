import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
    compactCatalogJournal, createCatalogJournal, openCatalogJournal, restoreCatalogJournal,
    VinDBJournalError, type CatalogChange,
} from "../src/api.ts";

const schema = [
    {collection:"Items",idField:"id",indexes:["stock"]},
    {collection:"Orders",idField:"id",indexes:["state"]},
    {collection:"Requests",idField:"id"},
];
const reserve: CatalogChange[] = [
    {collection:"Items",changes:[{patch:{id:7,set:{stock:4}}}]},
    {collection:"Orders",changes:[{delete:"draft"},{put:{id:"A",state:"reserved"}}]},
    // This is an application-level operation marker, not an engine idempotency guarantee.
    {collection:"Requests",changes:[{put:{id:"reserve-A",amount:1}}]},
];
type Catalog = Awaited<ReturnType<typeof openCatalogJournal>>;
type Fault = "before-dispatch" | "after-native-ack";

async function assertState(db: Catalog, committed: boolean) {
    const revision = committed ? 2 : 1;
    assert.deepEqual(await db.getMany([
        {collection:"Items",id:7}, {collection:"Items",id:"7"},
        {collection:"Orders",id:"draft"}, {collection:"Orders",id:"A"},
        {collection:"Requests",id:"reserve-A"},
    ]), {revision, records:[
        {id:7,stock:committed ? 4 : 5}, {id:"7",stock:12},
        committed ? null : {id:"draft",state:"new"},
        committed ? {id:"A",state:"reserved"} : null,
        committed ? {id:"reserve-A",amount:1} : null,
    ]});
    for (const [name,field,oldValue,newValue] of [
        ["Items","stock",5,4], ["Orders","state","new","reserved"],
    ] as const) {
        const c = db.collection(name);
        assert.equal((await c.find(field,oldValue)).total, committed ? 0 : 1);
        assert.equal((await c.find(field,newValue)).total, committed ? 1 : 0);
    }
}

// Run the real native owner. Intercept its stdio exactly once, without a
// timing race. The caller gets EOF in both cases. Wait for the OS to confirm
// SIGKILL and leave proof of the boundary reached outside the journal.
async function interruptCommit(dir: string, file: string, fault: Fault) {
    const binary = resolve(process.env.VINDB_BINARY ?? "bin/vindb");
    const proxy = join(dir, "interrupt.cjs"), proof = join(dir, "boundary.json");
    await writeFile(proxy, `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { writeFileSync } = require("node:fs");
const child = spawn(${JSON.stringify(binary)}, process.argv.slice(2), {stdio:["pipe","pipe","inherit"]});
const fault = ${JSON.stringify(fault)};
const output = createInterface({input:child.stdout});
let boundary;
output.once("line", hello => {
    process.stdout.write(hello + "\\n");
    createInterface({input:process.stdin}).once("line", command => {
        if (fault === "before-dispatch") {
            boundary = {dispatched:false};
            child.kill("SIGKILL");
            return;
        }
        output.once("line", reply => {
            boundary = {dispatched:true,reply:JSON.parse(reply)};
            child.kill("SIGKILL");
        });
        child.stdin.write(command + "\\n");
    });
});
child.once("close", (code, signal) => {
    writeFileSync(${JSON.stringify(proof)}, JSON.stringify({code,signal,boundary}));
    process.stdin.destroy();
});
`, {mode:0o700});
    const db = await openCatalogJournal(file,proxy);
    try {
        assert.equal(db.startup.revision,1);
        await assert.rejects(db.commit(1,reserve),
            e=>e instanceof VinDBJournalError && e.code==="uncertain");
    } finally { await db.close(); }
    assert.deepEqual(JSON.parse(await readFile(proof,"utf8")), {
        code:null, signal:"SIGKILL", boundary:fault === "before-dispatch"
            ? {dispatched:false} : {dispatched:true,reply:{revision:2}},
    });
}

for (const format of ["J6","J7"]) {
    for (const fault of ["before-dispatch","after-native-ack"] as const) {
        test(`${format}: reconcile ${fault} and restore an atomic receipt`,
            {skip:process.platform==="win32",timeout:30_000}, async () => {
            const dir = await mkdtemp(join(tmpdir(),"vindb-recovery-"));
            try {
                const source = join(dir,"live.vj"), old = join(dir,"old.vj");
                await createCatalogJournal(source,schema);
                const initial = await openCatalogJournal(source);
                try {
                    assert.deepEqual(await initial.commit(0,[
                        {collection:"Items",changes:[{put:{id:7,stock:5}},{put:{id:"7",stock:12}}]},
                        {collection:"Orders",changes:[{put:{id:"draft",state:"new"}}]},
                    ]),{revision:1});
                    assert.equal((await initial.backup(old)).revision,1);
                } finally { await initial.close(); }
                const file = format==="J7" ? join(dir,"checkpoint.vj") : source;
                if (file !== source) assert.equal((await compactCatalogJournal(source,file)).revision,1);
                await interruptCommit(dir,file,fault);

                const db = await openCatalogJournal(file);
                const snapshot = join(dir,"snapshot.vj");
                let receipt: Awaited<ReturnType<typeof db.backup>>;
                try {
                    assert.equal(db.startup.recoveredTailBytes,0);
                    await assertState(db,fault==="after-native-ack");
                    // Reconcile the durable marker before deciding whether to retry.
                    if (!(await db.collection("Requests").get("reserve-A")).record) {
                        assert.deepEqual(await db.commit(1,reserve),{revision:2});
                    }
                    await assert.rejects(db.commit(1,reserve),
                        e=>e instanceof VinDBJournalError && e.code==="conflict");
                    await assertState(db,true);
                    receipt = await db.backup(snapshot);
                } finally { await db.close(); }

                const dst = join(dir,"fresh"), restored = join(dst,"owner.vj");
                await mkdir(dst);
                const raw = await readFile(snapshot);
                const hash = (b:Buffer)=>createHash("sha256").update(b).digest("hex");
                assert.deepEqual(receipt,{revision:2,bytes:raw.length,sha256:hash(raw)});
                assert.equal(raw.subarray(0,8).toString(),`VINDB${format}\n`);
                // Reject an intact but stale copy and a same-size damaged copy.
                await assert.rejects(restoreCatalogJournal(old,restored,receipt.sha256),/SHA-256/);
                const damaged = join(dir,"damaged.vj"), bad = Buffer.from(raw);
                bad[bad.length-1] ^= 1;
                await writeFile(damaged,bad);
                await assert.rejects(restoreCatalogJournal(damaged,restored,receipt.sha256),/SHA-256/);
                await assert.rejects(restoreCatalogJournal(damaged,restored,hash(bad)),/checksum/);
                assert.deepEqual(await readdir(dst),[]);
                assert.deepEqual(await restoreCatalogJournal(snapshot,restored,receipt.sha256),receipt);
                assert.deepEqual(await readFile(restored),raw);
                const replacement = await openCatalogJournal(restored);
                try {
                    await assertState(replacement,true);
                    assert.deepEqual(await replacement.commit(2,[
                        {collection:"Orders",changes:[{patch:{id:"A",set:{state:"shipped"}}}]},
                    ]),{revision:3});
                } finally { await replacement.close(); }
                const reopened = await openCatalogJournal(restored);
                try {
                    assert.deepEqual(await reopened.collection("Orders").get("A"),
                        {revision:3,record:{id:"A",state:"shipped"}});
                } finally { await reopened.close(); }
                assert.deepEqual(await readFile(snapshot),raw);
            } finally { await rm(dir,{recursive:true,force:true}); }
        });
    }
}
