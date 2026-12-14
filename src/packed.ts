// A packed reader owns a private, SHA-256-verified immutable buffer. It never
// spawns a helper, converts a document to JSON, or reopens the file per read.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import type { BuildInput, Document } from "./api.ts";

type ID = string | number;
type V = Document[string];
type Table = {
    fields: readonly string[];
    count: number;
    index: number;
    prefixes: Uint32Array;
    data: number;
    bytes: number;
};
const LIMIT = 256 << 20;
const MAX_ROW = 16 << 20;
const ENTRY = 12;
const MAX_ROWS = 1_000_000;
const DIGEST = 32;
function fingerprint(id: ID) {
    if (!(typeof id === "string" && id.length > 0 || typeof id === "number" && Number.isSafeInteger(id))) {
        throw TypeError("Expected a nonempty string or safe integer ID");
    }
    const key = (typeof id === "number" ? "i:" : "s:") + id;
    let h = 2166136261;
    for (let i = 0; i < key.length; ++i) {
        const c = key.charCodeAt(i);
        if (c > 127) {
            for (const byte of Buffer.from(key.slice(i))) h = Math.imul(h ^ byte, 16777619);
            break;
        }
        h = Math.imul(h ^ c, 16777619);
    }
    return h >>> 0;
}
function setField(obj: Document, key: string, value: V) {
    if (key === "__proto__") Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
    else obj[key] = value;
}
function copyAnchor(v: V): V {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) {
        const items = new Array<V>(v.length);
        for (let i = 0; i < v.length; ++i) items[i] = copyAnchor(v[i]);
        return items;
    }
    const obj: Document = {};
    for (const k of Object.keys(v)) setField(obj, k, copyAnchor(v[k]));
    return obj;
}
function fail(reason: string): never { throw Error("Invalid packed VinDB: " + reason); }

function makePacked(bytes: Buffer) {
    let buf: Buffer = bytes;
    let cursor = 8;
    let end = buf.length - DIGEST;
    if (end < 16 || buf.length > LIMIT || buf.toString("latin1", 0, 8) !== "VINDBP1\n") fail("expected a VINDBP1 snapshot");
    const hash = createHash("sha256").update(buf.subarray(0, end)).digest();
    if (!hash.equals(buf.subarray(end))) fail("checksum mismatch");
    const tables = new Map<string, Table>();
    let closed = false;
    function check() { if (closed) throw Error("VinDB packed reader closed"); }
    function u32(max = 0xffffffff) {
        if (cursor + 4 > end) fail("truncated uint32");
        const n = buf.readUInt32LE(cursor);
        if (n > max) fail("length or count exceeds limit");
        cursor += 4;
        return n;
    }
    function str() {
        const length = u32(MAX_ROW), start = cursor;
        cursor += length;
        if (cursor > end) fail("truncated text");
        const text = buf.toString("utf8", start, cursor);
        // Invalid bytes always insert a replacement character. Only check
        // those candidates to distinguish a valid literal U+FFFD.
        if (text.includes("\ufffd") && !isUtf8(buf.subarray(start, cursor))) fail("invalid UTF-8 text");
        return text;
    }
    const nTables = u32(128), nDict = u32(MAX_ROWS);
    if (!nTables || nDict > (end - cursor) / 5) fail("dictionary or collection count");
    const anchors = new Array<V>(nDict);
    const lengths = new Uint32Array(nDict);
    // References only appear as complete top-level cells. Decode a fresh
    // object for each use, so JavaScript callers cannot change a shared value.
    let expanded = 0;
    function value(depth: number, top: boolean): V | undefined {
        if (cursor >= end || depth > 48) fail("truncated or deeply nested value");
        switch (buf[cursor++]) {
            case 0: if (top) return undefined; break;
            case 1: return null;
            case 2: return false;
            case 3: return true;
            case 4: return u32();
            case 5: {
                const token = str();
                const v = Number(token);
                if (!/^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$/.test(token) ||
                    !Number.isFinite(v) || Number.isInteger(v) && !Number.isSafeInteger(v)) fail("invalid number");
                return v;
            }
            case 6: return str();
            case 7: {
                const n = u32(MAX_ROWS);
                if (n > end - cursor) fail("array size");
                const result = new Array<V>(n);
                for (let i = 0; i < n; ++i) result[i] = value(depth + 1, false)!;
                return result;
            }
            case 8: {
                const n = u32(1024);
                const obj: Document = {};
                for (let i = 0; i < n; ++i) {
                    const name = str();
                    if (Object.hasOwn(obj, name)) fail("duplicate field");
                    setField(obj, name, value(depth + 1, false)!);
                }
                return obj;
            }
            case 9: {
                if (!top) fail("nested dictionary reference");
                const ref = u32(nDict - 1);
                expanded += lengths[ref];
                if (expanded > LIMIT) fail("expansion exceeds limit");
                return copyAnchor(anchors[ref]);
            }
        }
        return fail("invalid cell type");
    }
    for (let i = 0; i < nDict; ++i) {
        const n = u32(1024);
        if (!n || cursor + n > end) fail("truncated dictionary");
        lengths[i] = n;
        const originalEnd = end;
        end = cursor + n;
        anchors[i] = value(0, false)!;
        if (cursor !== end) fail("trailing dictionary bytes");
        end = originalEnd;
    }
    let total = 0;
    for (let i = 0; i < nTables; ++i) {
        const name = str();
        if (!/^[A-Za-z_][a-zA-Z0-9_]*$/.test(name) || tables.has(name)) fail("invalid collection name");
        const nf = u32(1024), fields = new Array<string>(nf);
        for (let j = 0; j < nf; ++j) fields[j] = str();
        if (!fields[0] || new Set(fields).size !== nf) fail("invalid schema");
        const count = u32(MAX_ROWS - total), size = u32(LIMIT);
        total += count;
        const index = cursor, data = cursor + count * ENTRY;
        if (count * nf > 16_000_000 || data + size > end) fail("collection exceeds size bounds");
        // A 16 KiB prefix table narrows a binary search to one 12-bit
        // fingerprint range. No document objects are indexed in memory.
        const prefixes = new Uint32Array(4097);
        let prefix = 0, lastHash = -1, lastOffset = -1;
        for (let j = 0; j < count; ++j) {
            const h = u32(), offset = u32(size), length = u32(MAX_ROW);
            if (h < lastHash || h === lastHash && offset <= lastOffset || !length || offset + length > size) fail("invalid index");
            while (prefix <= (h >>> 20)) prefixes[prefix++] = j;
            lastHash = h;
            lastOffset = offset;
        }
        prefixes.fill(count, prefix);
        tables.set(name, { fields, count, index, data, bytes: size, prefixes });
        cursor += size;
    }
    if (cursor !== end) fail("trailing snapshot bytes");
    function row(t: Table, entry: number): Document {
        cursor = t.data + buf.readUInt32LE(entry + 4);
        end = cursor + buf.readUInt32LE(entry + 8);
        const doc: Document = {};
        for (const key of t.fields) {
            const v = value(0, true);
            if (v !== undefined) setField(doc, key, v);
        }
        if (cursor !== end) fail("trailing record bytes");
        return doc;
    }
    function collection(name: string) {
        check();
        const found = tables.get(name);
        if (!found) throw Error("No such collection: " + name);
        const t: Table = found;
        const idField = t.fields[0];
        function findUnique(id: ID): Document | null {
            check();
            const h = fingerprint(id);
            const prefix = h >>> 20;
            let left = t.prefixes[prefix], right = t.prefixes[prefix + 1];
            while (left < right) {
                const mid = (left + right) >>> 1;
                if (buf.readUInt32LE(t.index + mid * ENTRY) < h) left = mid + 1;
                else right = mid;
            }
            expanded = 0;
            for (let i = left; i < t.count; ++i) {
                const entry = t.index + i * ENTRY;
                if (buf.readUInt32LE(entry) !== h) break;
                const doc = row(t, entry);
                // The 32-bit fingerprint is not authoritative. Handle the
                // collision run deterministically and compare the typed ID.
                if (doc[idField] === id) return doc;
            }
            return null;
        }
        function records() {
            check();
            const entries = new Uint32Array(t.count);
            for (let i = 0; i < t.count; ++i) entries[i] = t.index + i * ENTRY;
            entries.sort((a, b) => buf.readUInt32LE(a + 4) - buf.readUInt32LE(b + 4));
            const all = new Array<Document>(t.count);
            const seen = new Set<ID>();
            expanded = 0;
            let pos = 0;
            for (let i = 0; i < entries.length; ++i) {
                const entry = entries[i];
                if (buf.readUInt32LE(entry + 4) !== pos) fail("gap or overlap in data");
                const doc = row(t, entry);
                pos += buf.readUInt32LE(entry + 8);
                const id = doc[idField] as ID;
                if (seen.has(id) || fingerprint(id) !== buf.readUInt32LE(entry)) fail("invalid or duplicate ID");
                seen.add(id);
                all[i] = doc;
            }
            if (pos !== t.bytes) fail("unindexed bytes");
            return all;
        }
        return {
            name, idField, count: t.count, findUnique, records,
            findMany(ids: readonly ID[]) {
                check();
                if (!Array.isArray(ids) || ids.length > 256) throw Error("Expected at most 256 IDs");
                return Array.from(ids, findUnique);
            },
        };
    }
    const collections = Object.freeze([...tables.keys()]);
    return {
        collections,
        collection,
        export(): BuildInput[] {
            check();
            return collections.map(name => {
                const table = collection(name);
                return { collection: name, idField: table.idField, records: table.records() };
            });
        },
        close() { closed = true; buf = Buffer.alloc(0); anchors.length = 0; tables.clear(); },
    };
}

/** Open a standalone compiled catalog. No Go executable required for reads. */
export async function openPacked(path: string) {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        const st = await file.stat();
        if (!st.isFile() || st.size > LIMIT) throw Error("Expected a regular .vindb file up to 256 MiB");
        const b = Buffer.allocUnsafe(st.size);
        let read = 0;
        while (read < st.size) {
            const { bytesRead } = await file.read(b, read, st.size - read, read);
            if (!bytesRead) fail("file truncated while opening");
            read += bytesRead;
        }
        if ((await file.stat()).size !== st.size) fail("file size changed while opening");
        return makePacked(b);
    } finally { await file.close(); }
}

/** Own a copy so mutation by a file picker or caller cannot bypass integrity. */
export function openPackedBytes(data: Uint8Array) {
    if (data.byteLength > LIMIT) throw Error("Expected at most 256 MiB");
    return makePacked(Buffer.from(data));
}
