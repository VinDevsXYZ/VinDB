// One typed cell decoder for eager P1, eager P2 and opt-in paged P2 reads.
// Only private, SHA-256-verified buffers reach this decoder.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import type { BuildInput, Document } from "./api.ts";
import { LIMIT, MAX_ROWS, isPagedMagic, PAGE, BLOCK, fail, openPages, verifyPages } from "./packed-pages.ts";

type ID = string | number;
type V = Document[string];
type Table = {
    fields: readonly string[];
    count: number;
    index: number;
    prefixes?: Uint32Array;
    fences?: Uint32Array;
    blocks?: Buffer[];
    data: number;
    bytes: number;
};
const MAX_ROW = 16 << 20;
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

function makePacked(bytes: Buffer, sparse?: ReturnType<typeof openPages>) {
    const full = !sparse && isPagedMagic(bytes.toString("latin1", 0, 8)) ? verifyPages(bytes) : undefined;
    const boundaries = sparse?.fences ?? full?.fences;
    const paged = !!boundaries;
    const width = paged ? 8 : 12;
    let buf = full?.body ?? bytes;
    let base = 0, cursor = paged ? 0 : 8;
    let end = sparse?.size ?? (paged ? buf.length : buf.length - DIGEST);
    if (!paged) {
        if (end < 16 || buf.length > LIMIT || buf.toString("latin1", 0, 8) !== "VINDBP1\n")
            fail("expected a VINDBP1 or VINDBP2 snapshot");
        const hash = createHash("sha256").update(buf.subarray(0, end)).digest();
        if (!hash.equals(buf.subarray(end))) fail("checksum mismatch");
    }
    // Positions are absolute in the body. For a sparse reader, a value that
    // crosses a page boundary is assembled from independently checked pages.
    function load(start: number, size: number) {
        if (start >= base && start + size <= base + buf.length) return;
        if (!sparse || start < 0 || start + size > sparse.size) fail("range out of bounds");
        const page = Math.floor(start / PAGE);
        const first = sparse.page(page);
        const from = page * PAGE;
        if (start + size <= from + first.length) {
            buf = first;
            base = from;
            return;
        }
        const joined = Buffer.allocUnsafeSlow(size);
        let n = first.copy(joined, 0, start - from);
        for (let i = page + 1; n < size; i++) n += sparse.page(i).copy(joined, n);
        buf = joined;
        base = start;
    }
    const tables = new Map<string, Table>();
    let closed = false;
    function check() { if (closed) throw Error("VinDB packed reader closed"); }
    function u32(max = 0xffffffff) {
        if (cursor + 4 > end) fail("truncated uint32");
        if (sparse) load(cursor, 4);
        const n = buf.readUInt32LE(cursor - base);
        if (n > max) fail("length or count exceeds limit");
        cursor += 4;
        return n;
    }
    function str() {
        const length = u32(MAX_ROW), start = cursor;
        cursor += length;
        if (cursor > end) fail("truncated text");
        if (sparse && length) load(start, length);
        const text = buf.toString("utf8", start - base, cursor - base);
        // Invalid bytes always insert a replacement character. Only check
        // those candidates to distinguish a valid literal U+FFFD.
        if (text.includes("\ufffd") && !isUtf8(buf.subarray(start - base, cursor - base))) fail("invalid UTF-8 text");
        return text;
    }
    const nTables = u32(128), nDict = u32(MAX_ROWS);
    if (!nTables || nDict > (end - cursor) / 5) fail("dictionary or collection count");
    const anchors = new Array<V | undefined>(nDict);
    const lengths = sparse ? undefined : new Uint32Array(nDict);
    let anchorBoundaries = sparse && nDict ? new Uint32Array(nDict + 1) : undefined;
    // References only appear as complete top-level cells. Decode a fresh
    // object for each use, so JavaScript callers cannot change a shared value.
    let expanded = 0;
    function value(depth: number, top: boolean): V | undefined {
        if (cursor >= end || depth > 48) fail("truncated or deeply nested value");
        switch (buf[cursor++ - base]) {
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
                expanded += anchorBoundaries ? anchorBoundaries[ref + 1] - anchorBoundaries[ref] - 4 : lengths![ref];
                if (expanded > LIMIT) fail("expansion exceeds limit");
                const cached = anchors[ref];
                return copyAnchor(cached === undefined ? readDeferredAnchor(ref) : cached);
            }
        }
        return fail("invalid cell type");
    }
    function readAnchor(): V {
        const decoded = value(0, false);
        if (decoded === undefined || cursor !== end) fail("trailing dictionary bytes");
        return decoded;
    }
    function readDeferredAnchor(ref: number): V {
        if (!anchorBoundaries) fail("invalid dictionary reference");
        // Use only the bounded range scanned at open. load verifies the
        // entire value before the decoder can reach it, including both pages
        // when it spans a boundary. Internal references are still forbidden.
        const rowCursor = cursor, rowEnd = end, rowBuffer = buf, rowBase = base;
        try {
            cursor = anchorBoundaries[ref] + 4;
            end = anchorBoundaries[ref + 1];
            load(cursor, end - cursor);
            return anchors[ref] = readAnchor();
        } finally {
            cursor = rowCursor;
            end = rowEnd;
            buf = rowBuffer;
            base = rowBase;
        }
    }
    if (anchorBoundaries) {
        const entries = anchorBoundaries;
        // Store the boundary, not (start,length) separately. Walk lengths
        // inline; page lookup is only necessary at a verified-page boundary.
        sparse!.dictionaryPhase(nDict >= 1024);
        for (let i = 0; i < nDict; ++i) {
            if (cursor + 4 > end) fail("truncated uint32");
            if (cursor < base || cursor + 4 > base + buf.length) load(cursor, 4);
            const n = buf.readUInt32LE(cursor - base);
            if (n > 1024) fail("length or count exceeds limit");
            entries[i] = cursor;
            cursor += 4;
            if (!n || cursor + n > end) fail("truncated dictionary");
            cursor += n;
        }
        entries[nDict] = cursor;
        sparse!.dictionaryPhase(false);
    } else {
        for (let i = 0; i < nDict; ++i) {
            const n = u32(1024);
            if (!n || cursor + n > end) fail("truncated dictionary");
            lengths![i] = n;
            const originalEnd = end;
            end = cursor + n;
            anchors[i] = readAnchor();
            end = originalEnd;
        }
    }
    let total = 0, fencePos = 0;
    for (let i = 0; i < nTables; ++i) {
        const name = str();
        if (!/^[A-Za-z_][a-zA-Z0-9_]*$/.test(name) || tables.has(name)) fail("invalid collection name");
        const nf = u32(1024), fields = new Array<string>(nf);
        for (let j = 0; j < nf; ++j) fields[j] = str();
        if (!fields[0] || new Set(fields).size !== nf) fail("invalid schema");
        const count = u32(MAX_ROWS - total), size = u32(LIMIT);
        total += count;
        const index = cursor, data = cursor + count * width;
        if (count * nf > 16_000_000 || data + size > end || (!count && size)) fail("collection exceeds size bounds");
        const table: Table = { fields, count, index, data, bytes: size };
        if (boundaries) {
            const blocks = Math.ceil(count / BLOCK);
            if (fencePos + blocks * 4 > boundaries.length) fail("truncated index directory");
            const fences = table.fences = new Uint32Array(blocks);
            for (let j = 0; j < blocks; j++, fencePos += 4) {
                fences[j] = boundaries.readUInt32LE(fencePos);
                if (j && fences[j] < fences[j - 1]) fail("unordered index directory");
            }
            if (sparse) table.blocks = new Array<Buffer>(blocks);
        }
        tables.set(name, table);
        cursor = data + size;
    }
    if (cursor !== end || fencePos !== (boundaries?.length ?? 0)) fail("trailing snapshot bytes");

    function entryHash(entry: number) {
        if (sparse) load(entry, width);
        return buf.readUInt32LE(entry - base);
    }
    function position(t: Table, entry: number) {
        if (sparse) load(entry, width);
        cursor = t.data + buf.readUInt32LE(entry + 4 - base);
        const limit = t.data + t.bytes;
        let length: number;
        if (paged) {
            // Canonical unsigned LEB128 length, at most four bytes at 16 MiB.
            if (cursor >= limit) fail("invalid row address");
            if (sparse) load(cursor, Math.min(4, limit - cursor));
            let byte = buf[cursor++ - base];
            length = byte & 127;
            for (let shift = 7; byte & 128; shift += 7) {
                if (shift > 21 || cursor >= limit) fail("invalid row length");
                byte = buf[cursor++ - base];
                if (!byte) fail("noncanonical row length");
                length |= (byte & 127) << shift;
            }
        } else {
            length = buf.readUInt32LE(entry + 8);
        }
        end = cursor + length;
        if (!length || length > MAX_ROW || end > limit) fail("invalid index row length");
    }
    function validateRange(t: Table, first: number, stop: number) {
        let lastHash = first ? t.fences![first / BLOCK - 1] : -1;
        let lastOffset = -1, prefix = 0;
        const index = buf, start = t.index - base;
        for (let i = first; i < stop; i++) {
            const entry = start + i * width;
            const h = index.readUInt32LE(entry), offset = index.readUInt32LE(entry + 4);
            if (first && i === first && h === lastHash) {
                const prev = t.index + (first - 1) * width;
                if (entryHash(prev) !== h) fail("invalid collision boundary");
                lastOffset = buf.readUInt32LE(prev + 4 - base);
            }
            if (h < lastHash || h === lastHash && offset <= lastOffset || offset >= t.bytes) fail("invalid index");
            if (t.fences && ((i + 1) % BLOCK === 0 || i + 1 === t.count) && t.fences[Math.floor(i / BLOCK)] !== h)
                fail("invalid index boundary");
            if (t.prefixes) {
                position(t, entry);
                while (prefix <= (h >>> 20)) t.prefixes[prefix++] = i;
            }
            lastHash = h;
            lastOffset = offset;
        }
        t.prefixes?.fill(t.count, prefix);
    }
    if (!sparse) {
        // Eager readers check every entry and build the original prefix table.
        for (const t of tables.values()) {
            t.prefixes = new Uint32Array(4097);
            validateRange(t, 0, t.count);
        }
    }
    // Keep a view of each validated block. Only blocks spanning two pages
    // need a contiguous copy. Binary search can then stay on one buffer.
    function selectBlock(t: Table, block: number) {
        const blocks = t.blocks!;
        const first = block * BLOCK, start = t.index + first * width;
        if (!blocks[block]) {
            const stop = Math.min(t.count, first + BLOCK), size = (stop - first) * width;
            load(start, size);
            const view = buf.subarray(start - base, start - base + size);
            validateRange(t, first, stop);
            blocks[block] = view;
        }
        buf = blocks[block];
        base = start;
    }
    function row(t: Table, entry: number): Document {
        position(t, entry);
        if (sparse) load(cursor, end - cursor);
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
            let left: number, right: number;
            if (t.prefixes) {
                const prefix = h >>> 20;
                left = t.prefixes[prefix];
                right = t.prefixes[prefix + 1];
            } else {
                // First block whose maximum is >= the target. Equal hashes
                // can straddle two blocks, so never skip an earlier match.
                const bounds = t.fences!;
                let lo = 0, hi = bounds.length;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (bounds[mid] < h) lo = mid + 1;
                    else hi = mid;
                }
                if (lo === bounds.length) return null;
                selectBlock(t, lo);
                left = lo * BLOCK;
                right = Math.min(left + BLOCK, t.count);
            }
            while (left < right) {
                const mid = (left + right) >>> 1;
                if (buf.readUInt32LE(t.index + mid * width - base) < h) left = mid + 1;
                else right = mid;
            }
            expanded = 0;
            for (let i = left; i < t.count; ++i) {
                if (sparse && i % BLOCK === 0) selectBlock(t, i / BLOCK);
                const entry = t.index + i * width;
                if (entryHash(entry) !== h) break;
                const doc = row(t, entry);
                // The 32-bit fingerprint is not authoritative. Handle the
                // collision run deterministically and compare the typed ID.
                if (doc[idField] === id) return doc;
                if (sparse && fingerprint(doc[idField] as ID) !== h) fail("invalid indexed ID");
            }
            return null;
        }
        function records() {
            check();
            const entries = new Uint32Array(t.count);
            const offsets = new Uint32Array(t.count);
            for (let i = 0; i < t.count; ++i) {
                if (sparse && i % BLOCK === 0) selectBlock(t, i / BLOCK);
                const entry = t.index + i * width;
                if (sparse) load(entry, width);
                entries[i] = i;
                offsets[i] = buf.readUInt32LE(entry + 4 - base);
            }
            entries.sort((a, b) => offsets[a] - offsets[b]);
            const all = new Array<Document>(t.count);
            const seen = new Set<ID>();
            expanded = 0;
            let pos = 0;
            for (let i = 0; i < entries.length; ++i) {
                const entry = t.index + entries[i] * width;
                if (offsets[entries[i]] !== pos) fail("gap or overlap in data");
                const doc = row(t, entry);
                pos = end - t.data;
                const id = doc[idField] as ID;
                if (seen.has(id) || fingerprint(id) !== entryHash(entry)) fail("invalid or duplicate ID");
                seen.add(id);
                all[i] = doc;
            }
            if (pos !== t.bytes) fail("unindexed bytes");
            return all;
        }
        function findMany(ids: readonly ID[], options?: { strategy?: "input" | "index" }) {
            check();
            if (!Array.isArray(ids) || ids.length > 256) throw Error("Expected at most 256 IDs");
            if (options?.strategy !== undefined && options.strategy !== "input" && options.strategy !== "index")
                throw TypeError("Unknown batch strategy");
            if (!sparse || ids.length < 16 || options?.strategy !== "index") return Array.from(ids, findUnique);
            const queries = Array.from(ids, (id, slot) => ({id, slot, hash: fingerprint(id)}));
            queries.sort((a, b) => a.hash - b.hash);
            const result = new Array<Document | null>(ids.length).fill(null);
            const bounds = t.fences!;
            let block = -1, lo = 0, hi: number;
            for (const {id, slot, hash} of queries) {
                if (block < 0 || bounds[block] < hash) {
                    let start = block + 1, stop = bounds.length;
                    while (start < stop) {
                        const mid = (start + stop) >>> 1;
                        if (bounds[mid] < hash) start = mid + 1;
                        else stop = mid;
                    }
                    if (start === bounds.length) break;
                    block = start;
                    lo = block * BLOCK;
                }
                selectBlock(t, block);
                let left = lo;
                hi = Math.min((block + 1) * BLOCK, t.count);
                while (left < hi) {
                    const mid = (left + hi) >>> 1;
                    if (buf.readUInt32LE(t.index + mid * width - base) < hash) left = mid + 1;
                    else hi = mid;
                }
                lo = left;
                expanded = 0;
                for (let i = left; i < t.count; ++i) {
                    if (i % BLOCK === 0) selectBlock(t, i / BLOCK);
                    const entry = t.index + i * width;
                    if (entryHash(entry) !== hash) break;
                    const doc = row(t, entry);
                    if (doc[idField] === id) {
                        result[slot] = doc;
                        break;
                    }
                    if (fingerprint(doc[idField] as ID) !== hash) fail("invalid indexed ID");
                }
            }
            return result;
        }
        return { name, idField, count: t.count, findUnique, records, findMany };
    }
    const collections = Object.freeze([...tables.keys()]);
    return {
        collections,
        collection,
        export(): BuildInput[] {
            check();
            // Export used to parse each dictionary value at open. Preserve
            // that full semantic check here, including an unused entry.
            if (anchorBoundaries) {
                for (let i = 0; i < nDict; ++i) if (anchors[i] === undefined) readDeferredAnchor(i);
            }
            return collections.map(name => {
                const table = collection(name);
                return { collection: name, idField: table.idField, records: table.records() };
            });
        },
        close() {
            closed = true;
            buf = Buffer.alloc(0);
            anchors.length = 0;
            anchorBoundaries = undefined;
            for (const t of tables.values()) if (t.blocks) t.blocks.length = 0;
            tables.clear();
            sparse?.close();
        },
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

/**
 * Local P2 snapshots only: verify the manifest and scan bounded dictionary
 * addresses and schemas. Verify body pages before use. Materialize shared
 * dictionary values on first use or export. Always close the handle.
 */
export function openPagedSync(path: string, options?: { dictionaryReadAhead?: boolean }) {
    const pages = openPages(path, options?.dictionaryReadAhead === true);
    try {
        return { ...makePacked(Buffer.alloc(0), pages), readStats: pages.stats };
    } catch (err) {
        pages.close();
        throw err;
    }
}
