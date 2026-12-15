// Run after building both engines. Small, deterministic read-only snapshots;
// no production data or server, no global cache drop, no external services.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, hash } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Document } from "../src/api.ts";

type ID = number | string;
type Report = {records:number; bytes?:number; [key:string]:unknown};
type Answer =
    | {found:false}
    | {found:true; present:false}
    | {found:true; present:true; value:unknown};
type Reader = {
    record(id:ID): Document | null | Promise<Document|null>;
    field(id:ID,key:string): Answer | Promise<Answer>;
    close():void | Promise<void>;
};
type Lane = {
    transport:string;
    pack(source:string,destination:string):Promise<Report>;
    verify(file:string):Promise<Report>;
    export(file:string,destination:string):Promise<void>;
    open(file:string):Reader|Promise<Reader>;
};
const run = promisify(execFile), self = fileURLToPath(import.meta.url);
const schema = { collection:"Records", idField:"id" };
const missingID = "not/a/fixture/id";
const longID = "α".repeat(180)+"-long-id";
const longField = "λ".repeat(140)+"-literal-branch";
const fixtureKinds = ["regular","scattered","unique","mixed"] as const;
type Fixture = typeof fixtureKinds[number];

const project = (row:Document|null,key:string):Answer =>
    !row ? {found:false} : !Object.hasOwn(row,key) ? {found:true,present:false} :
    {found:true,present:true,value:row[key]};
const api = (repo:string):Promise<typeof import("../src/api.ts")> =>
    import(pathToFileURL(join(repo,"src/api.ts")).href);
const native = (repo:string) => join(repo,"bin","vindb");
function summarize(a:number[]) {
    const sorted = a.slice().sort((x,y)=>x-y);
    const q = (n:number) => sorted[Math.ceil(n*sorted.length)-1];
    return {p50:q(.50),p95:q(.95),p99:q(.99)};
}
function ordered(v:unknown):unknown {
    if (Array.isArray(v)) return v.map(ordered);
    if (v && typeof v==="object") {
        const row=v as Record<string,unknown>;
        return Object.fromEntries(Object.keys(row).sort().map(k=>[k,ordered(row[k])]));
    }
    return v;
}
async function legacyLane(repo:string):Promise<Lane> {
    const {openLargePagedSync,packLargeJSONL,verifyLargePacked}=await api(repo);
    return {
        transport:"TypeScript in-process P5",
        pack:(source,target)=>packLargeJSONL(source,target,schema,native(repo)),
        verify:file=>verifyLargePacked(file,native(repo)),
        async export(file,target) {
            const db=openLargePagedSync(file);
            try {
                const fd=openSync(target,"wx");
                try {
                    let lines="", n=0;
                    for (const row of db.collection(schema.collection).iterateRecords()) {
                        lines+=JSON.stringify(row)+"\n";
                        if (++n%1024===0) { writeSync(fd,lines); lines=""; }
                    }
                    if (lines) writeSync(fd,lines);
                } finally { closeSync(fd); }
            } finally { db.close(); }
        },
        open(file) {
            const db=openLargePagedSync(file);
            try {
                const table=db.collection(schema.collection);
                return { record:table.findUnique, field:(id,key)=>project(table.findUnique(id),key), close:db.close };
            } catch (e) { db.close(); throw e; }
        },
    };
}

// The candidate integration may use the same TypeScript process or a
// persistent native subprocess. The adapter labels the actual transport.
async function patternLane(repo:string):Promise<Lane> {
    const p=await api(repo) as unknown as {
        packPatternJSONL(a:string,b:string,c:typeof schema,d:string):Promise<Report>;
        verifyPatternPacked(a:string,b:string):Promise<Report>;
        exportPatternJSONL(a:string,b:string,c:string):Promise<unknown>;
        openPatternPacked(file:string,binary:string):Promise<{
            findUnique(id:ID):Promise<Document|null>;
            findField(id:ID,field:string):Promise<Answer>;
            close():void|Promise<void>;
        }>;
    };
    assert.equal(typeof p.packPatternJSONL,"function","pattern API not available on candidate");
    return {
        transport:"TypeScript API, persistent Go worker over stdio",
        pack:(a,b)=>p.packPatternJSONL(a,b,schema,native(repo)),
        verify:a=>p.verifyPatternPacked(a,native(repo)),
        async export(a,b) { await p.exportPatternJSONL(a,b,native(repo)); },
        async open(file) {
            const reader=await p.openPatternPacked(file,native(repo));
            return {record:id=>reader.findUnique(id),field:(id,key)=>reader.findField(id,key),close:()=>reader.close()};
        },
    };
}

function makeRows(kind:Fixture, n:number):Document[] {
    const seen = new Set<number>(), seenIDs = new Set<number>();
    return Array.from({length:n},(_,i)=>{
        const scatter=(Math.imul(i+1,0x9e3779b1)>>>0);
        const rare=(scatter%263)<6;
        const row:Document={
            id:kind==="regular" ? 710_000_000_000+i : 710_000_000_000+scatter,
            sample:300_000_000_000+i*i*97+(kind==="scattered"&&rare ? scatter%90_000_000 : 0),
            label:"sample-"+String(800_000_000_000+i+(kind==="scattered"&&rare ? scatter%20_000 : 0)),
            payload:{status:i%2!==0,zone:i%5,note:("station-"+(800_000_000_000+i)).padEnd(29,".")},
        };
        if (kind==="unique") {
            // Independent SHA-256 draws. Numeric values and labels keep the
            // same widths as the structured cases, without an affine trend.
            let attempt=0;
            do {
                row.sample=300_000_000_000+hash("sha256",`value:${i}:${attempt++}`,"buffer").readUIntBE(0,6)%450_000_000_000;
            } while (seen.has(row.sample as number));
            seen.add(row.sample as number);
            attempt=0;
            do {
                row.id=710_000_000_000+hash("sha256",`id:${i}:${attempt++}`,"buffer").readUInt32LE();
            } while (seenIDs.has(row.id as number));
            seenIDs.add(row.id as number);
            row.label=hash("sha256","label:"+i,"buffer").toString("base64url").slice(0,19);
            const entropy=hash("sha256","payload:"+i,"buffer");
            row.payload={status:entropy[0]%2!==0,zone:entropy[1]%5,note:entropy.subarray(2).toString("base64url").slice(0,29)};
        }
        if (kind==="mixed") {
            row.id=i%2===0 ? Math.floor(i/2) : String(Math.floor(i/2));
            if (i===0) row.id=-Number.MAX_SAFE_INTEGER;
            if (i===1) row.id=String(-Number.MAX_SAFE_INTEGER);
            if (i===2) row.id=Number.MAX_SAFE_INTEGER;
            if (i===3) row.id=String(Number.MAX_SAFE_INTEGER);
            if (i===4095) row.id="id89533";
            if (i===8192) row.id="id488899";
            if (i===n-1) {
                row.id=longID;
                row[longField]="literal fallback keeps the full field name";
            }
            if (i%23===1) row.sample=null;
            else if (i%23===2) delete row.sample;
            if (i%7===2) row.label="لقطة "+i+" 😀";
            if (i%39===3) row.payload=[null,false,1e-17,{v:"\"\\\u2028", "tag":"🛰"}];
            if (i%39===4) row.payload=null;
            if (i%39===5) delete row.payload;
        }
        return row;
    });
}
function idsFor(rows:Document[], count:number):ID[] {
    let state=825569;
    return Array.from({length:count},(_,i)=> {
        state=(Math.imul(state,1664525)+1013904223)>>>0;
        return i%29===28 ? missingID : rows[state%rows.length].id as ID;
    });
}
function decodeNDJSON(file:string) {
    return readFileSync(file,"utf8").split("\n").filter(x=>x.trim()).map(x=>JSON.parse(x) as Document);
}
function payloadProof(actual:Document[],expected:Map<ID,Document>) {
    const map=new Map(actual.map(row=>[row.id as ID,row]));
    assert.equal(map.size,actual.length,"duplicate exported ID");
    assert.deepEqual(map,expected);
    const h=createHash("sha256");
    for (const id of expected.keys()) h.update(JSON.stringify(ordered(map.get(id)))+"\n");
    return h.digest("hex");
}
async function readOnce(lane:Lane,file:string,id:ID,field?:string) {
    const t=performance.now(), opened=lane.open(file);
    const reader=opened instanceof Promise ? await opened : opened;
    const openMs=performance.now()-t;
    try {
        const begin=performance.now();
        const out=field===undefined ? reader.record(id) : reader.field(id,field);
        const result=out instanceof Promise ? await out : out;
        return {openMs,firstMs:performance.now()-begin,result};
    } finally { await reader.close(); }
}
async function warm(lane:Lane,file:string,ids:ID[],rows:Map<ID,Document>,field:string|undefined) {
    const opened=lane.open(file), reader=opened instanceof Promise ? await opened : opened;
    const times=[];
    try {
        const read=(id:ID)=>field===undefined ? reader.record(id) : reader.field(id,field);
        // Warm this same handle with the exact same sequence. Body page
        // eviction can still occur; "warm" means long-lived, not all in RAM.
        for (const id of ids) {
            const x=read(id);
            if (x instanceof Promise) await x;
        }
        for (const id of ids) {
            const t=performance.now(), out=read(id);
            const value=out instanceof Promise ? await out : out;
            times.push((performance.now()-t)*1000);
            const row=rows.get(id)??null;
            assert.deepEqual(value,field===undefined ? row : project(row,field));
        }
        return {queries:times.length,us:summarize(times)};
    } finally { await reader.close(); }
}
async function worker(which:string,repo:string,file:string,id:string,field:string|undefined) {
    // A fresh Node process through the same exported API. The driver's
    // wall timer includes Node startup; init/API opening are separate here.
    const t=performance.now();
    const lane=which==="pattern" ? await patternLane(repo) : await legacyLane(repo);
    const importMs=performance.now()-t;
    console.log(JSON.stringify({importMs,...await readOnce(lane,file,JSON.parse(id),field)}));
}
async function smokeCLI(repo:string,dir:string,legacy:Lane) {
    const cli = async (...args:string[]) => (await run(process.execPath,[join(repo,"src/cli.ts"),...args],{
        cwd:repo, env:{...process.env,VINDB_BINARY:native(repo)}, timeout:10_000,
    })).stdout.trim();
    const source=join(dir,"cli.jsonl"), snap=join(dir,"cli.vindb"), exported=join(dir,"cli-export.jsonl");
    const rows:Document[]=[{id:1,sample:null},{id:"1",sample:7},{id:2},{id:"α 🛰",sample:-11}];
    const expected=new Map(rows.map(r=>[r.id as ID,r]));
    writeFileSync(source,rows.map(row=>JSON.stringify(row)).join("\n")+"\n",{flag:"wx"});
    await cli("pack-pattern-jsonl",source,snap,schema.collection,schema.idField);
    const verified=JSON.parse(await cli("verify-pattern-packed",snap));
    assert.equal(verified.records,rows.length);
    for (const row of rows) {
        assert.deepEqual(JSON.parse(await cli("get-pattern-packed",snap,JSON.stringify(row.id))),
            {found:true,record:row});
        assert.deepEqual(JSON.parse(await cli("get-pattern-packed",snap,JSON.stringify(row.id),"sample")),
            project(row,"sample"));
    }
    assert.deepEqual(JSON.parse(await cli("get-pattern-packed",snap,JSON.stringify(missingID),"sample")),{found:false});
    const pattern=await patternLane(repo);
    const pending=await pattern.open(snap);
    try {
        const values=await Promise.all(rows.flatMap(r=>[pending.record(r.id as ID),pending.field(r.id as ID,"sample")]));
        assert.deepEqual(values,rows.flatMap(r=>[r,project(r,"sample")]));
    } finally { await pending.close(); }
    await cli("export-pattern-jsonl",snap,exported);
    const sha256=payloadProof(decodeNDJSON(exported),expected);
    await assert.rejects(async ()=> {
        const reader=await legacy.open(snap);
        await reader.close();
    }, /VINDBP5/);
    const bytes=readFileSync(snap);
    const short=join(dir,"truncated.vindb"), noOutput=join(dir,"should-not-export.jsonl");
    writeFileSync(short,bytes.subarray(0,bytes.length-1),{flag:"wx"});
    await assert.rejects(cli("verify-pattern-packed",short));
    await assert.rejects(cli("export-pattern-jsonl",short,noOutput));
    assert.equal(existsSync(noOutput),false);
    await assert.rejects(cli("pack-pattern-jsonl",source,snap,schema.collection,schema.idField));
    assert.ok(readFileSync(snap).equals(bytes));
    return {rows:rows.length,sha256,numericStringIDs:true,nullVsAbsent:true,truncatedRejected:true,
        priorReaderRejected:true,destinationPreserved:true,persistentRepliesVerified:true};
}
async function main() {
    const [oldArg,newArg,nArg="12288",pairsArg="3"]=process.argv.slice(2);
    const count=Number(nArg), trials=Number(pairsArg);
    assert.ok(oldArg&&newArg&&Number.isInteger(count)&&count>=2048&&count<=50_000&&
        Number.isInteger(trials)&&trials>=2&&trials<=7,
        "usage: node benchmarks/ordered-leaf-paired.ts BASELINE_REPO CANDIDATE_REPO [rows=12288] [pairs=3]");
    const repos = {legacy:resolve(oldArg),pattern:resolve(newArg)};
    const control=process.env.VINDB_ORDERED_LANE==="legacy-control";
    const lanes={legacy:await legacyLane(repos.legacy),pattern:control ? await legacyLane(repos.pattern) : await patternLane(repos.pattern)};
    const dir=mkdtempSync(join(tmpdir(),"ordered-leaf-pair-"));
    const report = [];
    try {
        for (const kind of fixtureKinds) {
            const rows=makeRows(kind,count);
            if (kind==="unique") {
                assert.equal(new Set(rows.map(r=>r.sample)).size,count);
                assert.equal(new Set(rows.map(r=>r.label)).size,count);
            }
            const expected=new Map(rows.map(x=>[x.id as ID,x]));
            assert.equal(expected.size,rows.length);
            const ids=idsFor(rows,2048), perFixture={kind,rows:count,inputBytes:0,trials:[] as unknown[]};
            const source=join(dir,kind+".jsonl");
            writeFileSync(source,rows.map(r=>JSON.stringify(r)).join("\n")+"\n",{flag:"wx"});
            perFixture.inputBytes=statSync(source).size;
            for (let trial=0;trial<trials;trial++) {
                const order=trial%2===0 ? (["legacy","pattern"] as const) : (["pattern","legacy"] as const);
                let proof:string|undefined;
                for (const name of order) {
                    const lane=lanes[name], repo=repos[name];
                    const file=join(dir,`${kind}-${trial}-${name}.vindb`);
                    const exported=file+".jsonl";
                    const start=performance.now(), build=await lane.pack(source,file), buildMs=performance.now()-start;
                    assert.equal(build.records,count);
                    const startedVerify=performance.now(), verified=await lane.verify(file), verifyMs=performance.now()-startedVerify;
                    assert.equal(verified.records,count);
                    const bytes=statSync(file).size;
                    if (build.bytes!==undefined) assert.equal(build.bytes,bytes);
                    if (verified.bytes!==undefined) assert.equal(verified.bytes,bytes);
                    const cold=[];
                    // Different fields; identical IDs per lane/trial. This
                    // fresh-process series measures one-shot application reads.
                    for (const field of [undefined,"sample"] as const) {
                        const id=ids[trial*17+(field ? 7 : 0)];
                        const row=expected.get(id)??null;
                        const a=performance.now();
                        const {stdout}=await run(process.execPath,[self,"--worker",name==="legacy"||control?"legacy":"pattern",repo,file,JSON.stringify(id),...(field ? [field] : [])],{timeout:10_000});
                        const wallMs=performance.now()-a;
                        const {result,...timing}=JSON.parse(stdout);
                        assert.deepEqual(result,field ? project(row,field) : row);
                        cold.push({kind:field??"row",wallMs,...timing});
                    }
                    const warmRow=await warm(lane,file,ids,expected,undefined);
                    const warmField=await warm(lane,file,ids,expected,"sample");
                    // Typed ID edges and missing vs null on fresh handles.
                    if (trial===0) {
                        const edges=[rows[0].id,rows[1].id,rows[2].id,rows[3].id,rows.at(-1)!.id,missingID] as ID[];
                        if (kind==="mixed") edges.push("id89533","id488899");
                        for (const id of edges) {
                            const want=expected.get(id)??null;
                            const got=await readOnce(lane,file,id);
                            assert.deepEqual(got.result,want);
                            for (const field of id===longID ? ["sample","absent",longField] : ["sample","absent"]) {
                                assert.deepEqual((await readOnce(lane,file,id,field)).result,project(want,field));
                            }
                        }
                    }
                    const startedExport=performance.now();
                    await lane.export(file,exported);
                    const exportMs=performance.now()-startedExport;
                    const out=decodeNDJSON(exported);
                    if (name==="pattern" && !control) assert.deepEqual(out,rows,"pattern export changed source order");
                    const sha=payloadProof(out,expected);
                    if (proof!==undefined) assert.equal(sha,proof);
                    proof=sha;
                    perFixture.trials.push({lane:name,transport:lane.transport,trial,bytes,buildMs,verifyMs,
                        exportMs,exportBytes:statSync(exported).size,sha256:sha,build,firstProcess:cold,warmRow,warmField});
                }
            }
            report.push(perFixture);
        }

        // Existing P5 default remains readable and deterministic. Cross-read
        // the same built bytes and rebuild to confirm nothing changed.
        const source=join(dir,"mixed.jsonl"), previous=join(dir,"legacy-before.vindb");
        const rebuilt=join(dir,"legacy-after.vindb"), exported=join(dir,"legacy-after.jsonl");
        await lanes.legacy.pack(source,previous);
        const current=await legacyLane(repos.pattern);
        await current.pack(source,rebuilt);
        const a=readFileSync(previous), b=readFileSync(rebuilt);
        assert.ok(a.equals(b),"default P5 build bytes changed");
        await current.verify(previous);
        await current.export(previous,exported);
        const expected=new Map(decodeNDJSON(source).map(row=>[row.id as ID,row]));
        const stable=payloadProof(decodeNDJSON(exported),expected);
        const cli=control ? null : await smokeCLI(repos.pattern,dir,lanes.legacy);
        console.log(JSON.stringify({
            baseline:(await run("git",["-C",repos.legacy,"rev-parse","HEAD"])).stdout.trim(),
            candidate:(await run("git",["-C",repos.pattern,"rev-parse","HEAD"])).stdout.trim(),
            control,node:process.version,os:platform(),kernel:release(),arch:arch(),cpu:cpus()[0]?.model,
            goThreads:process.env.GOMAXPROCS??null,
            scope:"warm OS cache after native verification, synthetic datasets, complete immutable snapshots",
            legacy:{bytes:a.length,fileSHA256:hash("sha256",a,"hex"),rowSHA256:stable,crossReadVerified:true},
            cli,workloads:report,
        },null,2));
    } finally { rmSync(dir,{recursive:true,force:true}); }
}

// This keeps the snapshot, codec and public TypeScript transport fixed.
async function cachePair(fixedPath:string,tunedPath:string,rowArg="12288",pairArg="3",only?:string) {
    const count=Number(rowArg), pairs=Number(pairArg);
    assert.ok(fixedPath&&tunedPath&&Number.isInteger(count)&&count>=2048&&count<=50_000&&
        Number.isInteger(pairs)&&pairs>=2&&pairs<=7&&(!only||fixtureKinds.some(k=>k===only)),
        "usage: --cache-pair FIXED_REPO TUNED_REPO [rows=12288] [pairs=3] [fixture]");
    const dirs={fixed:resolve(fixedPath),tuned:resolve(tunedPath)};
    const lanes={fixed:await patternLane(dirs.fixed),tuned:await patternLane(dirs.tuned)};
    const dir=mkdtempSync(join(tmpdir(),"ordered-leaf-cache-pair-"));
    try {
        const workloads=[];
        for (const kind of fixtureKinds) {
            if (only&&kind!==only) continue;
            const rows=makeRows(kind,count);
            const source=join(dir,kind+".jsonl"), file=join(dir,kind+".vindb");
            writeFileSync(source,rows.map(row=>JSON.stringify(row)).join("\n")+"\n",{flag:"wx"});
            const snapshot=await lanes.fixed.pack(source,file);
            assert.equal(snapshot.records,count);
            assert.deepEqual(await lanes.fixed.verify(file),snapshot);
            assert.deepEqual(await lanes.tuned.verify(file),snapshot);
            const sha256=hash("sha256",readFileSync(file),"hex");
            const ids=idsFor(rows,2048), expected=new Map(rows.map(row=>[row.id as ID,row]));
            const trials=[];
            for (let i=0;i<pairs;i++) {
                const order=i%2===0 ? (["fixed","tuned"] as const) : (["tuned","fixed"] as const);
                for (const which of order) {
                    const lane=lanes[which];
                    trials.push({lane:which,trial:i,warmRow:await warm(lane,file,ids,expected,undefined),
                        warmField:await warm(lane,file,ids,expected,"sample")});
                }
            }
            assert.equal(hash("sha256",readFileSync(file),"hex"),sha256);
            workloads.push({kind,snapshot,fileSHA256:sha256,trials});
        }
        console.log(JSON.stringify({
            fixed:(await run("git",["-C",dirs.fixed,"rev-parse","HEAD"])).stdout.trim(),
            tuned:(await run("git",["-C",dirs.tuned,"rev-parse","HEAD"])).stdout.trim(),
            node:process.version,platform:platform(),kernel:release(),arch:arch(),cpu:cpus()[0]?.model,
            transport:lanes.tuned.transport,phase:"paired fresh handles, warm OS cache and identical warmup; same file",
            goThreads:process.env.GOMAXPROCS??null,workloads,
        },null,2));
    } finally { rmSync(dir,{recursive:true,force:true}); }
}
const args=process.argv.slice(2);
if (args[0]==="--worker") await worker(args[1],args[2],args[3],args[4],args[5]);
else if (args[0]==="--cache-pair") await cachePair(args[1],args[2],args[3],args[4],args[5]);
else if (args[0]==="--smoke" && args.length===3) {
    const dir=mkdtempSync(join(tmpdir(),"ordered-leaf-smoke-"));
    try { console.log(JSON.stringify(await smokeCLI(resolve(args[2]),dir,await legacyLane(resolve(args[1]))))); }
    finally { rmSync(dir,{recursive:true,force:true}); }
}
else await main();
