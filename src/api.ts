import { spawn } from "node:child_process";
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
    return {
        findUnique(id: string | number): Promise<Document | null> {
            if (closed) return Promise.reject(new Error("VinDB reader closed"));
            if (!(typeof id === "string" && id.length || typeof id === "number" && Number.isSafeInteger(id))) return Promise.reject(new TypeError("Expected a string or safe integer ID"));
            const pending = tail.then(async () => {
                p.stdin.write(JSON.stringify(id) + "\n");
                const result = await next();
                if (result.error) throw new Error(result.error);
                return result.record;
            });
            tail = pending.catch(() => {});
            return pending;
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
