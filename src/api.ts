import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import type { Readable, Writable } from "node:stream";
import type { EventEmitter } from "node:events";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { readFile, rm, mkdir, mkdtemp, link } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { syncDirectory } from "./durableFile.ts";
import { parseVindbFile, type VindbCollectionPayload } from "./index.ts";
import { readShardedCollection } from "./vindbShardStore.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Document = Record<string, Json>;
export type BuildInput = { collection: string; idField: string; records: readonly Document[] };
const executable = (binary?: string) => resolve(binary ?? process.env.VINDB_BINARY ?? "bin/vindb");

async function command(args: string[], input: string | undefined, binary?: string) {
    await new Promise<void>((ok, fail) => {
        const p = spawn(executable(binary), args, { stdio: ["pipe", "ignore", "pipe"] });
        let error = "";
        p.stderr.on("data", s => { if (error.length < 8192) error += s.toString(); });
        p.on("error", fail);
        p.stdin.on("error", e => { if (e.code !== "EPIPE") fail(e); });
        p.on("close", code => code === 0 ? ok() : fail(new Error(error.trim() || "VinDB command failed")));
        p.stdin.end(input);
    });
}

export async function openVDON(directory: string, binary?: string) {
    const p = spawn(executable(binary), ["serve", resolve(directory)], { stdio: ["pipe", "pipe", "pipe"] });
    const stream = createInterface({ input: p.stdout });
    const lines = stream[Symbol.asyncIterator]();
    let error = "";
    let closed = false;
    p.stderr.on("data", s => { if (error.length < 8192) error += s.toString(); });
    p.on("error", e => { error = e.message; stream.close(); });
    p.stdin.on("error", e => { error ||= e.message; stream.close(); });
    const next = async () => {
        const result = await lines.next();
        if (result.done) throw new Error(error.trim() || "VinDB process exited");
        return JSON.parse(result.value);
    };
    try {
        if ((await next()).ready !== true) throw new Error("Invalid VinDB startup reply");
    } catch (e) {
        p.kill();
        throw e;
    }
    let tail: Promise<unknown> = Promise.resolve();
    const validID = (id: string | number) =>
        (typeof id === "string" && id.length > 0) || (typeof id === "number" && Number.isSafeInteger(id));
    function read(payload: string): Promise<{ record: Document | null; records: (Document | null)[] }> {
        if (closed) return Promise.reject(new Error("VinDB reader closed"));
        if (Buffer.byteLength(payload) >= (16 << 20) - 1) return Promise.reject(new Error("VinDB read request too large"));
        const pending = tail.then(async () => {
            p.stdin.write(payload + "\n");
            const result = await next();
            if (result.error) throw new Error(result.error);
            return result;
        });
        tail = pending.catch(() => {});
        return pending;
    }
    return {
        async findUnique(id: string | number): Promise<Document | null> {
            if (!validID(id)) throw new TypeError("Expected a string or safe integer ID");
            return (await read(JSON.stringify(id))).record;
        },
        async findMany(ids: readonly (string | number)[]): Promise<(Document | null)[]> {
            if (closed) throw new Error("VinDB reader closed");
            if (!Array.isArray(ids) || ids.length > 256 || !Array.from(ids).every(validID)) {
                throw new TypeError("Expected at most 256 string or safe integer IDs");
            }
            if (ids.length === 0) return [];
            return (await read(JSON.stringify({ids}))).records;
        },
        async close() {
            if (closed) return;
            closed = true;
            await tail;
            p.stdin.end();
            await lines.return?.();
        },
    };
}

export async function buildVDON(directory: string, input: BuildInput, binary?: string) {
    const target = resolve(directory);
    const payload = JSON.stringify(input);
    if (!isDeepStrictEqual(JSON.parse(payload), input)) throw new Error("Only losslessly serializable JSON values are supported");
    const stage = await mkdtemp(join(dirname(target), ".vindb-stage-"));
    const generation = join(stage,"generation");
    let reserved = false;
    try {
        await command(["build", generation], payload, binary);
        const reader = await openVDON(generation, binary);
        try {
            for (const row of input.records) {
                const id = row[input.idField];
                if ((typeof id !== "string" && typeof id !== "number") || !isDeepStrictEqual(row, await reader.findUnique(id))) {
                    throw new Error("VDON migration round-trip mismatch");
                }
            }
        } finally { await reader.close(); }
        await mkdir(target, { mode: 0o700 });
        reserved = true;
        await link(join(generation, "data.vdon"), join(target, "data.vdon"));
        await link(join(generation, "offsets"), join(target, "offsets"));
        await link(join(generation, "index"), join(target, "index"));
        await syncDirectory(target);
        await syncDirectory(dirname(target));
    } catch (e) {
        if (reserved) await rm(target, {recursive:true,force:true});
        throw e;
    } finally {
        await rm(stage, {recursive:true,force:true});
    }
}

export async function migrateV1(options: { input: string; output: string; idField?: string; sharded?: boolean; binary?: string }) {
    const input = resolve(options.input);
    if (options.sharded) {
        const c = await readShardedCollection(input, true, true);
        if (!c) throw new Error("Missing VinDB shard manifest");
        if (options.idField && options.idField !== c.manifest.idField) throw new Error("ID field disagrees with manifest");
        await buildVDON(options.output, {collection:c.manifest.collection, idField:c.manifest.idField, records:c.records as Document[]}, options.binary);
        return c.records.length;
    }
    const c = parseVindbFile<VindbCollectionPayload<Document>>(await readFile(input));
    if (c.kind !== "collection" || c.payload.recordCount !== c.payload.records.length) throw new Error("Invalid v1 collection");
    await buildVDON(options.output, {collection:c.payload.collection, idField:options.idField ?? "id", records:c.payload.records}, options.binary);
    return c.payload.records.length;
}

async function nativeOutput(args: string[], input?: string, binary?: string): Promise<string> {
    return new Promise((ok, fail) => {
        const p = spawn(executable(binary), args, {stdio:["pipe","pipe","pipe"]});
        const chunks: Buffer[] = [];
        let errors = "";
        p.stdout.on("data", b => chunks.push(b));
        p.stderr.on("data", b => { if (errors.length < 8192) errors += b.toString(); });
        p.stdin.on("error", e => { if (e.code !== "EPIPE") fail(e); });
        p.on("error", fail);
        p.on("close", code => code === 0 ? ok(Buffer.concat(chunks).toString("utf8")) : fail(new Error(errors.trim() || "VinDB command failed")));
        p.stdin.end(input);
    });
}
function unpack(value: string): BuildInput {
    const {Collection, IDField, Records} = JSON.parse(value);
    return {collection:Collection,idField:IDField,records:Records};
}
export const exportVDON = async (directory: string, binary?: string) => unpack(await nativeOutput(["export",resolve(directory)],undefined,binary));
export const parseVDONText = async (text: string, binary?: string) => unpack(await nativeOutput(["decode-text"],text,binary));
export const formatVDONText = async (input: BuildInput, binary?: string) => nativeOutput(["encode-text"],JSON.stringify(input),binary);
export { fromSQL, toSQL } from "./sql.ts";
export const parseVDONCatalog = async (text: string, binary?: string): Promise<BuildInput[]> =>
    JSON.parse(await nativeOutput(["decode-catalog"],text,binary)).map(({Collection,IDField,Records}: {Collection:string;IDField:string;Records:Document[]}) =>
        ({collection:Collection,idField:IDField,records:Records}));
export const formatVDONCatalog = async (input: readonly BuildInput[], binary?: string) =>
    nativeOutput(["encode-catalog"],JSON.stringify(input),binary);

/** Opt in to declared columns, positional rows, and exact missing fields. */
export const formatVDONPositionalCatalog = (input: readonly BuildInput[], binary?: string) =>
    nativeOutput(["encode-catalog-positional"],JSON.stringify(input),binary);

/** Opt in to exact arithmetic runs in positional catalogs. */
export const formatVDONSeriesCatalog = (input: readonly BuildInput[], binary?: string) =>
    nativeOutput(["encode-catalog-series"],JSON.stringify(input),binary);
/** Opt into arithmetic and exact text patterns; requires a matching native decoder. */
export const formatVDONPatternCatalog = (input: readonly BuildInput[], binary?: string) =>
    nativeOutput(["encode-catalog-patterns"],JSON.stringify(input),binary);

export type JournalPatch = { id: string | number; set?: Document; unset?: readonly string[] };
export type JournalChange = { put: Document } | { delete: string | number } | { patch: JournalPatch };
export type JournalScalar = string | number | boolean | null;
export type JournalRange = {
    gt?: JournalScalar; gte?: JournalScalar; lt?: JournalScalar; lte?: JournalScalar;
    order?: "asc" | "desc"; limit?: number; after?: string;
};
export type JournalSchema = { collection: string; idField: string; indexes?: string[] };

export const createJournal = (path: string, schema: JournalSchema, binary?: string) =>
    command(["journal-init", resolve(path)], JSON.stringify(schema), binary);
export const upgradeJournal = async (source: string, destination: string, binary?: string): Promise<{revision:number; records:number}> =>
    JSON.parse(await nativeOutput(["journal-upgrade", resolve(source), resolve(destination)], undefined, binary));
export const compactJournal = async (source: string, destination: string, binary?: string): Promise<{revision:number; records:number; sourceBytes:number; checkpointBytes:number}> =>
    JSON.parse(await nativeOutput(["journal-compact", resolve(source), resolve(destination)], undefined, binary));
export const pageJournal = async (source: string, destination: string, binary?: string): Promise<{revision:number; records:number; sourceBytes:number; checkpointBytes:number}> =>
    JSON.parse(await nativeOutput(["journal-page", resolve(source), resolve(destination)], undefined, binary));
export const restoreJournal = (backup: string, destination: string, binary?: string) =>
    command(["journal-restore", resolve(backup), resolve(destination)], undefined, binary);
export const verifyJournal = async (path: string, binary?: string): Promise<{ revision: number; records: number }> =>
    JSON.parse(await nativeOutput(["journal-verify", resolve(path)], undefined, binary));

export class VinDBJournalError extends Error {
    readonly code: "conflict" | "invalid" | "uncertain" | "closed";
    constructor(message: string, code: VinDBJournalError["code"]) {
        super(message);
        this.name = "VinDBJournalError";
        this.code = code;
    }
}

type JournalStartup = { ready: true; revision: number; recoveredTailBytes: number };

type JournalTransport = {
    input: Readable; output: Writable; closeEvent: EventEmitter;
    terminate: () => void; diagnostics?: Readable;
};

function journalConnection<TStartup extends JournalStartup>(args: string[], binary?: string) {
    const child = spawn(executable(binary), args, { stdio: ["pipe", "pipe", "pipe"] });
    return journalProtocol<TStartup>({
        input:child.stdout,output:child.stdin,closeEvent:child,
        terminate:()=>child.kill(),diagnostics:child.stderr,
    });
}

async function journalProtocol<TStartup extends JournalStartup>(transport: JournalTransport) {
    const {input,output,closeEvent,terminate,diagnostics} = transport;
    const stream = createInterface({ input });
    const lines = stream[Symbol.asyncIterator]();
    let diagnostic = "";
    let closed = false;
    diagnostics?.on("data", b => { if (diagnostic.length < 8192) diagnostic += b.toString(); });
    const onError = (e:Error) => { diagnostic ||= e.message; stream.close(); };
    stream.on("error",onError);
    closeEvent.on("error",onError);
    if (output !== closeEvent) output.on("error",onError);
    const exited = new Promise<void>(done => closeEvent.once("close", () => done()));
    async function next() {
        const reply = await lines.next();
        if (reply.done) {
            // stdout EOF and the final stderr chunk can be scheduled in either
            // order. Drain both pipes briefly before reporting a failed open.
            // A custom child that leaves stderr open must not block this path.
            if (!diagnostic) {
                await new Promise<void>(done => {
                    const limit = setTimeout(done, 150);
                    void exited.then(() => { clearTimeout(limit); done(); });
                });
            }
            throw new VinDBJournalError(diagnostic.trim() || "VinDB journal process exited", "uncertain");
        }
        const result = JSON.parse(reply.value);
        if (result.error) throw new VinDBJournalError(result.error, result.code);
        return result;
    }
    let startup: TStartup;
    try {
        startup = await next();
        if (startup.ready !== true) throw new Error("Invalid VinDB journal startup reply");
    } catch (e) {
        terminate();
        await exited;
        throw e;
    }
    let tail: Promise<unknown> = Promise.resolve();
    function request<T>(body: object): Promise<T> {
        if (closed) return Promise.reject(new VinDBJournalError("VinDB journal closed", "closed"));
        let payload: string;
        try {
            payload = JSON.stringify(body);
            if (!isDeepStrictEqual(JSON.parse(payload), body)) throw new Error("Only losslessly serializable JSON values are supported");
            if (Buffer.byteLength(payload) >= (16 << 20) + 2048) throw new Error("Journal request exceeds maximum size");
        } catch (e) { return Promise.reject(e); }
        const run = tail.then(async () => {
            await new Promise<void>((ok, fail) => {
                output.write(payload + "\n", e => e ? fail(new VinDBJournalError("Journal request may not have completed; reopen and check", "uncertain")) : ok());
            });
            return next() as Promise<T>;
        });
        tail = run.catch(() => {});
        return run;
    }
    async function close() {
        if (closed) return exited;
        closed = true;
        await tail;
        output.end();
        await exited;
    }
    return {startup,request,close};
}

export async function openJournal(path: string, binary?: string, options?: {autoCompact?: boolean}) {
    const args = ["journal-serve", resolve(path)];
    if (options?.autoCompact) args.push("--auto-compact");
    const {startup,request,close} = await journalConnection<JournalStartup>(args,binary);
    return {
        startup,
        get: (id: string | number) => request<{record:Document | null;revision:number}>({op:"get",id}),
        find: (field: string, value: string | number | boolean | null, limit = 100) =>
            request<{records:Document[];total:number;revision:number}>({op:"find",field,value,limit}),
        range: (field: string, options: JournalRange = {}) =>
            request<{records:Document[];revision:number;next:string|null}>({op:"range",range:{...options,field,limit:options.limit??100}}),
        commit: (expectedRevision: number, changes: readonly JournalChange[]) =>
            request<{revision:number}>({op:"commit",expectedRevision,changes}),
        backup: (path: string) => request<{revision:number}>({op:"backup",path:resolve(path)}),
        async export(): Promise<{data: BuildInput; revision: number}> {
            const out = await request<{data:unknown;revision:number}>({op:"export"});
            return {data:unpack(JSON.stringify(out.data)),revision:out.revision};
        },
        close,
    };
}

export type CatalogChange = { collection: string; changes: readonly JournalChange[] };
export type CatalogLookup = { collection: string; id: string | number };
export type CatalogBackupReceipt = { revision: number; sha256: string; bytes: number };

export const createCatalogJournal = (path: string, schema: readonly JournalSchema[], binary?: string) =>
    command(["journal-catalog-init",resolve(path)], JSON.stringify(schema), binary);

/** Write a verified checkpoint at a new path; never modify the closed source. */
export const compactCatalogJournal = async (source: string, destination: string, binary?: string): Promise<{
    revision:number; collections:number; records:number; sourceBytes:number; checkpointBytes:number;
}> => JSON.parse(await nativeOutput(["journal-catalog-compact",resolve(source),resolve(destination)],undefined,binary));

/** Install a verified copy at a fresh path. The caller must fence the old writer. */
export const restoreCatalogJournal = async (backup: string, destination: string, sha256: string, binary?: string): Promise<CatalogBackupReceipt> =>
    JSON.parse(await nativeOutput(["journal-catalog-restore",resolve(backup),resolve(destination),sha256],undefined,binary));

type CatalogStartup = JournalStartup & {collections:string[]};
type CatalogConnection = Awaited<ReturnType<typeof journalProtocol<CatalogStartup>>>;

export async function openCatalogJournal(path: string, binary?: string) {
    return catalogClient(await journalConnection<CatalogStartup>(["journal-catalog-serve",resolve(path)],binary));
}

/** Connect to a private Unix socket served by journal-catalog-listen. */
export async function connectCatalogJournal(socketPath: string) {
    const socket = createConnection({path:resolve(socketPath)});
    return catalogClient(await journalProtocol<CatalogStartup>({
        input:socket,output:socket,closeEvent:socket,terminate:()=>socket.destroy(),
    }));
}

function catalogClient({startup,request,close}: CatalogConnection) {
    const names = new Set(startup.collections);
    return {
        startup,
        collection(collection: string) {
            if (!names.has(collection)) throw new Error(`Unknown VinDB collection: ${collection}`);
            return {
                get: (id: string | number) =>
                    request<{record:Document | null;revision:number}>({op:"get",collection,id}),
                getMany: (ids: readonly (string | number)[]) =>
                    request<{records:(Document | null)[];revision:number}>({op:"getMany",collection,ids}),
                find: (field: string, value: JournalScalar, limit = 100) =>
                    request<{records:Document[];total:number;revision:number}>({op:"find",collection,field,value,limit}),
                range: (field: string, options: JournalRange = {}) =>
                    request<{records:Document[];revision:number;next:string|null}>({op:"range",collection,range:{...options,field,limit:options.limit??100}}),
                async export(): Promise<{data:BuildInput;revision:number}> {
                    const out = await request<{data:unknown;revision:number}>({op:"export",collection});
                    return {data:unpack(JSON.stringify(out.data)),revision:out.revision};
                },
            };
        },
        getMany: (lookups: readonly CatalogLookup[]) =>
            request<{records:(Document | null)[];revision:number}>({op:"getAcross",lookups}),
        commit: (expectedRevision: number, groups: readonly CatalogChange[]) =>
            request<{revision:number}>({op:"commit",expectedRevision,groups}),
        backup: (path: string) =>
            request<CatalogBackupReceipt>({op:"backup",path:resolve(path)}),
        close,
    };
}

/** SHA-256 identifies the original, unpadded source, not the archive. */
export type ProtectionReport = {
    kind: "bytes" | "journal";
    bytes: number;
    sha256: string;
    chunkBytes: number;
    dataChunks: number;
    parityChunks: number;
    archiveBytes: number;
    validManifests: number;
    recoveredChunks: number[];
    missingParity: number[];
    codec?: "gzip";
    encodedBytes?: number;
};

async function protectedFileCommand(
    operation: "protect" | "protect-journal" | "recover" | "check-protected",
    source: string, destination: string | undefined, binary?: string,
): Promise<ProtectionReport> {
    const args = [operation, resolve(source)];
    if (destination !== undefined) args.push(resolve(destination));
    return JSON.parse(await nativeOutput(args, undefined, binary));
}

/** Protect exact bytes of a quiesced source such as a VDON text export. */
export const protectFile = (source: string, archive: string, binary?: string) =>
    protectedFileCommand("protect", source, archive, binary);
/** Compress before parity only when it reduces the complete protected copy. */
export const protectCompact = (source: string, archive: string, binary?: string) =>
    protectedFileCommand("protect-compact", source, archive, binary);
export const protectJournalCompact = (source: string, archive: string, binary?: string) =>
    protectedFileCommand("protect-journal-compact", source, archive, binary);
/** Protect a closed journal or a backup. Replay without any tail repair before capture. */
export const protectJournal = (source: string, archive: string, binary?: string) =>
    protectedFileCommand("protect-journal", source, archive, binary);
/** Reconstruct and hash in memory without publishing a file. */
export const checkProtected = (archive: string, binary?: string) =>
    protectedFileCommand("check-protected", archive, undefined, binary);
/** Produce a new verified file. Neither existing destinations nor the archive are changed. */
export const recoverFile = (archive: string, destination: string, binary?: string) =>
    protectedFileCommand("recover", archive, destination, binary);

export { openPacked, openPackedBytes, openPagedSync, openLargePagedSync } from "./packed.ts";
/** Compile a hand-editable .vdon catalog into one new .vindb snapshot. */
export const packVDON = (source: string, destination: string, binary?: string) =>
    command(["pack", resolve(source), resolve(destination)], undefined, binary);
/** Compile a new page-verified P2 snapshot for openPagedSync or eager readers. */
export const packPagedVDON = (source: string, destination: string, binary?: string) =>
    command(["pack-paged", resolve(source), resolve(destination)], undefined, binary);
/** Compile a JSON catalog directly, without writing or reading VDON text. */
export const packPagedJSON = (source: string, destination: string, binary?: string) =>
    command(["pack-json-paged", resolve(source), resolve(destination)], undefined, binary);
/** Compile an opt-in P4 snapshot with an authenticated dictionary jump table. */
export const packIndexedVDON = (source: string, destination: string, binary?: string) =>
    command(["pack-indexed", resolve(source), resolve(destination)], undefined, binary);
/** Compile an opt-in P4 snapshot directly from JSON. */
export const packIndexedJSON = (source: string, destination: string, binary?: string) =>
    command(["pack-json-indexed", resolve(source), resolve(destination)], undefined, binary);
/** Build one large immutable collection from an NDJSON file using bounded temporary partitions. */
export const packLargeJSONL = async (source: string, destination: string, schema: {collection:string;idField:string}, binary?: string): Promise<{collections:number; records:number; bytes:number; segments:number}> =>
    JSON.parse(await nativeOutput(["pack-large-jsonl",resolve(source),resolve(destination),schema.collection,schema.idField],undefined,binary));
export const verifyLargePacked = async (path: string, binary?: string): Promise<{collections:number; records:number; bytes:number; segments:number}> =>
    JSON.parse(await nativeOutput(["verify-large-packed",resolve(path)],undefined,binary));
type PatternID = string | number;
export type PatternReport = {
    collections: 1; records: number; bytes: number; collection: string; idField: string;
    leaves: number; patternLeaves: number; literalLeaves: number; routePages: number;
    routeBytes: number; manifestBytes: number; denseIDs: boolean;
};
export type PatternFieldReply =
    {found: false} | {found: true; present: false} | {found: true; present: true; value: Json};
export type PatternRecordReply = {found: false} | {found: true; record: Document};

function validPatternID(id: PatternID) {
    return typeof id === "string" && id.length !== 0 || typeof id === "number" && Number.isSafeInteger(id);
}
function decodePatternReply<T>(line: string): T {
    return JSON.parse(line, (_key, value) => {
        if (typeof value === "number" && (!Number.isFinite(value) ||
            Number.isInteger(value) && !Number.isSafeInteger(value))) {
            throw new RangeError("Outside JavaScript's safe number range; read the raw JSON reply");
        }
        return value;
    });
}

/** Build a new, opt-in immutable snapshot from source-ordered NDJSON. Never overwrites. */
export const packPatternJSONL = async (source: string, destination: string, schema: {collection:string;idField:string}, binary?: string): Promise<PatternReport> =>
    JSON.parse(await nativeOutput(["pack-pattern-jsonl",resolve(source),resolve(destination),schema.collection,schema.idField],undefined,binary));
/** Compile a checked VDON stream without publishing an intermediate export. */
export const packPatternVDONStream = async (source: string, destination: string, schema: {collection:string;idField:string}, binary?: string): Promise<PatternReport> =>
    JSON.parse(await nativeOutput(["pack-pattern-vdon-stream",resolve(source),resolve(destination),schema.collection,schema.idField],undefined,binary));
/** Verify every leaf and exact ID route before accepting a snapshot. */
export const verifyPatternPacked = async (path: string, binary?: string): Promise<PatternReport> =>
    JSON.parse(await nativeOutput(["verify-pattern-packed",resolve(path)],undefined,binary));
/** Export verified rows in original order, with lossless numeric JSON tokens. */
export const exportPatternJSONL = async (source: string, destination: string, binary?: string): Promise<PatternReport> =>
    JSON.parse(await nativeOutput(["export-pattern-jsonl",resolve(source),resolve(destination)],undefined,binary));

/** One-shot native reply; use readRaw on a long-lived reader for repeated reads. */
export const getPatternPackedRaw = (path: string, idJSON: string, field?:string, binary?: string): Promise<string> =>
    nativeOutput(["get-pattern-packed",resolve(path),idJSON,...(field===undefined?[]:[field])],undefined,binary);
export function getPatternPacked(path:string, id:PatternID, field?:undefined, binary?:string): Promise<PatternRecordReply>;
export function getPatternPacked(path:string, id:PatternID, field:string, binary?:string): Promise<PatternFieldReply>;
export async function getPatternPacked(path:string, id:PatternID, field?:string, binary?:string):Promise<PatternFieldReply|PatternRecordReply>{
    if(!validPatternID(id)) throw new TypeError("Expected a non-empty string or safe integer ID");
    return decodePatternReply(await getPatternPackedRaw(path,JSON.stringify(id),field,binary));
}

/** Keep one verified-on-access native session open for indexed row and field lookups. */
export async function openPatternPacked(path:string,binary?:string){
    const p=spawn(executable(binary),["serve-pattern-packed",resolve(path)],{stdio:["pipe","pipe","pipe"]});
    const stream=createInterface({input:p.stdout});
    const lines=stream[Symbol.asyncIterator]();
    const exited=new Promise<void>(done=>p.once("close",()=>done()));
    let error="",closed=false;
    const bad=(e:Error)=>{error ||= e.message; stream.close();};
    p.on("error",bad);
    p.stdin.on("error",bad);
    p.stderr.on("data",b=>{if(error.length<8192)error+=b.toString();});
    async function next(){
        const row=await lines.next();
        if(row.done){await exited;throw Error(error.trim()||"VinDB pattern reader exited");}
        if(row.value.startsWith('{"error":')) throw Error(JSON.parse(row.value).error);
        return row.value;
    }
    let meta:{ready:boolean;collection:string;idField:string;count:number};
    try{
        meta=JSON.parse(await next());
        if(meta.ready!==true||typeof meta.collection!=="string"||typeof meta.idField!=="string"||!Number.isSafeInteger(meta.count))throw Error("Invalid VinDB pattern startup reply");
    }catch(e){p.kill();stream.close();throw e;}
    let tail=Promise.resolve<unknown>(undefined);
    function send(payload:{id:PatternID;field?:string}|{ids:readonly PatternID[];field?:string}):Promise<string>{
        const request=JSON.stringify(payload)+"\n";
        if(Buffer.byteLength(request)>=(16<<20))throw RangeError("VinDB pattern request too large");
        const pending=tail.then(async()=>{await new Promise<void>((ok,fail)=>p.stdin.write(request,e=>e?fail(e):ok()));return await next();});
        tail=pending.catch(()=>{});
        return pending;
    }
    async function readRaw(id:PatternID,field?:string):Promise<string>{
        if(closed)throw Error("VinDB pattern reader closed");
        if(!validPatternID(id))throw TypeError("Expected a non-empty string or safe integer ID");
        if(field!==undefined&&typeof field!=="string")throw TypeError("Expected a field name");
        return send({id,field});
    }
    async function readRawBatch(ids:readonly PatternID[],field?:string):Promise<string>{
        if(closed)throw Error("VinDB pattern reader closed");
        if(!Array.isArray(ids)||ids.length>256||!Array.from(ids).every(validPatternID))
            throw TypeError("Expected at most 256 non-empty string or safe integer IDs");
        if(field!==undefined&&typeof field!=="string")throw TypeError("Expected a field name");
        return send({ids,field});
    }
    return {
        collection:meta.collection,idField:meta.idField,count:meta.count,
        readRaw,
        readRawBatch,
        async findMany(ids:readonly PatternID[]):Promise<(Document|null)[]>{
            const v=decodePatternReply<{results:PatternRecordReply[]}>(await readRawBatch(ids));
            return v.results.map(r=>r.found?r.record:null);
        },
        async findFields(ids:readonly PatternID[],field:string):Promise<PatternFieldReply[]>{
            if(typeof field!=="string")throw TypeError("Expected a field name");
            return decodePatternReply<{results:PatternFieldReply[]}>(await readRawBatch(ids,field)).results;
        },
        async findUnique(id:PatternID):Promise<Document|null>{
            const v=decodePatternReply<PatternRecordReply>(await readRaw(id));
            return v.found?v.record:null;
        },
        async findField(id:PatternID,field:string):Promise<PatternFieldReply>{
            if(typeof field!=="string")throw TypeError("Expected a field name");
            return decodePatternReply(await readRaw(id,field));
        },
        async close(){
            if(closed)return;
            closed=true;
            await tail;
            p.stdin.end();
            await exited;
            stream.close();
        },
    };
}

/** Opt-in page compression. Output is new and directly queryable; source is untouched. */
export const compressPagedVDON = (source: string, destination: string, binary?: string) =>
    command(["compress-paged", resolve(source), resolve(destination)], undefined, binary);
/** Restore the original P2 bytes for older readers. */
export const expandPagedVDON = (source: string, destination: string, binary?: string) =>
    command(["expand-paged", resolve(source), resolve(destination)], undefined, binary);
/** Write a fresh indented .vdon catalog; lexical formatting may normalize. */
export const unpackVDON = (source: string, destination: string, binary?: string) =>
    command(["unpack", resolve(source), resolve(destination)], undefined, binary);
/** Verify all checksums, schema, index coverage, keys and every cell. */
export const verifyPacked = async (source: string, binary?: string): Promise<{collections:number; records:number; bytes:number}> =>
    JSON.parse(await nativeOutput(["verify-packed", resolve(source)], undefined, binary));

export type SnapshotRevision = {sha256: string; bytes: number};
export type RewriteReceipt = SnapshotRevision & {previousSha256: string; backup: string; changed: boolean};
export const snapshotHash = async (path: string, binary?: string): Promise<SnapshotRevision> =>
    JSON.parse(await nativeOutput(["snapshot-hash",resolve(path)],undefined,binary));
export const rewritePacked = async (sourceVDON: string, target: string, expectedSHA256: string, binary?: string): Promise<RewriteReceipt> =>
    JSON.parse(await nativeOutput(["rewrite",resolve(sourceVDON),resolve(target),expectedSHA256],undefined,binary));
export const rollbackPacked = async (target: string, expectedSHA256: string, backupSHA256: string, binary?: string): Promise<RewriteReceipt> =>
    JSON.parse(await nativeOutput(["rollback",resolve(target),expectedSHA256,backupSHA256],undefined,binary));
