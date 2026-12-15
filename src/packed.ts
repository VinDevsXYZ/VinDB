// One typed cell decoder for eager P1, eager P2 and opt-in paged reads.
// Only private, SHA-256-verified buffers reach this decoder.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import type { BuildInput, Document } from "./api.ts";
import { LIMIT, MAX_ROWS, isPagedMagic, PAGE, BLOCK, fail, openPages, openVerifiedPages, readPagesMetadata, verifyPages, JUMP, SegmentSlots } from "./packed-pages.ts";

import { openLargeReader } from "./packed-large.ts";

type ID = string | number;
type V = Document[string];
type Table = {
    fields: readonly string[];
    count: number;
    index: number;
    prefixes?: Uint32Array;
    fences?: Uint32Array;
    blocks?: DataView[];
    recent?: SegmentSlots<DataView>;
    data: number;
    bytes: number;
};
const MAX_ROW = 16 << 20;
const DIGEST = 32;
const fnvPrime = 16777619;
const stringID = Math.imul(Math.imul(2166136261 ^ 115, fnvPrime) ^ 58, fnvPrime);
const numberID = Math.imul(Math.imul(2166136261 ^ 105, fnvPrime) ^ 58, fnvPrime);
function fingerprint(id: ID) {
    if (!(typeof id === "string" && id.length > 0 || typeof id === "number" && Number.isSafeInteger(id))) {
        throw TypeError("Expected a nonempty string or safe integer ID");
    }
    const numeric = typeof id === "number";
    const key = numeric ? String(id) : id;
    let h = numeric ? numberID : stringID;
    for (let i = 0; i < key.length; ++i) {
        const c = key.charCodeAt(i);
        if (c > 127) {
            for (const byte of Buffer.from(key.slice(i))) h = Math.imul(h ^ byte, fnvPrime);
            break;
        }
        h = Math.imul(h ^ c, fnvPrime);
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
    const directory = sparse?.dictionary;
    if (directory && directory.count !== nDict) fail("mismatched dictionary count");
    const windows = directory ? new Map<number,Uint32Array>() : undefined;
    const directoryCache = directory ? new Map<number,V>() : undefined;
    const anchors = new Array<V | undefined>(directory ? 0 : nDict);
    const lengths = sparse ? undefined : new Uint32Array(nDict);
    let anchorBoundaries = sparse && nDict && !directory ? new Uint32Array(nDict + 1) : undefined;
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
                const entries = directory ? directoryWindow(ref) : anchorBoundaries;
                const index = directory ? ref % JUMP : ref;
                expanded += entries ? entries[index+1] - entries[index] - 4 : lengths![ref];
                if (expanded > LIMIT) fail("expansion exceeds limit");
                const cached = directoryCache ? directoryCache.get(ref) : anchors[ref];
                return copyAnchor(cached === undefined ? readDeferredAnchor(ref,entries,index) : cached);
            }
        }
        return fail("invalid cell type");
    }
    function readAnchor(): V {
        const decoded = value(0, false);
        if (decoded === undefined || cursor !== end) fail("trailing dictionary bytes");
        return decoded;
    }
    function directoryWindow(ref:number) {
        const window = Math.floor(ref/JUMP);
        const existing = windows!.get(window);
        if (existing) return existing;
        const start = directory!.starts.readUInt32LE(window * 4);
        const limit = (window+1)*4 === directory!.starts.length
            ? directory!.end : directory!.starts.readUInt32LE((window+1)*4);
        const count = Math.min(JUMP,nDict-window*JUMP);
        const bounds = new Uint32Array(count+1);
        const rowBuffer=buf,rowBase=base;
        try {
            let pos = start;
            for (let i=0;i<count;i++){
                if (pos+4>limit) fail("truncated dictionary jump block");
                load(pos,4);
                const size = buf.readUInt32LE(pos-base);
                if (!size || size>1024 || pos+4+size>limit) fail("invalid dictionary jump entry");
                bounds[i] = pos;
                pos += size+4;
            }
            if (pos!==limit) fail("trailing jump bytes");
        } finally { buf=rowBuffer;base=rowBase; }
        bounds[count]=limit;
        windows!.set(window,bounds);
        if (sparse?.bounded && windows!.size > 64) windows!.delete(windows!.keys().next().value!);
        return bounds;
    }
    function readDeferredAnchor(ref: number, entries = anchorBoundaries, index = ref): V {
        if (!entries) fail("invalid dictionary reference");
        // Use only the bounded range scanned at open. load verifies the
        // entire value before the decoder can reach it, including both pages
        // when it spans a boundary. Internal references are still forbidden.
        const rowCursor = cursor, rowEnd = end, rowBuffer = buf, rowBase = base;
        try {
            cursor = entries[index] + 4;
            end = entries[index + 1];
            load(cursor, end - cursor);
            const decoded = readAnchor();
            if (directoryCache) {
                directoryCache.set(ref,decoded);
                if (sparse?.bounded && directoryCache.size > 256) directoryCache.delete(directoryCache.keys().next().value!);
            } else anchors[ref]=decoded;
            return decoded;
        } finally {
            cursor = rowCursor;
            end = rowEnd;
            buf = rowBuffer;
            base = rowBase;
        }
    }
    if (directory) cursor = directory.end;
    else if (anchorBoundaries) {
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
            if (sparse?.segmentFences && nTables === 1) {
                table.fences = sparse.segmentFences;
                fencePos += blocks * 4;
            } else {
                const fences = table.fences = new Uint32Array(blocks);
                for (let j = 0; j < blocks; j++, fencePos += 4) {
                    fences[j] = boundaries.readUInt32LE(fencePos);
                    if (j && fences[j] < fences[j - 1]) fail("unordered index directory");
                }
            }
            if (sparse?.bounded) table.recent = new SegmentSlots<DataView>(blocks, 128, sparse.compactSlots);
            else if (sparse) table.blocks = new Array<DataView>(blocks);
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
        const offset = buf.readUInt32LE(entry + 4 - base);
        rowBounds(t, offset, paged ? undefined : buf.readUInt32LE(entry + 8));
    }
    function rowBounds(t: Table, offset: number, storedLength?: number) {
        cursor = t.data + offset;
        const limit = t.data + t.bytes;
        let length: number;
        if (storedLength === undefined) {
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
        } else length = storedLength;
        end = cursor + length;
        if (!length || length > MAX_ROW || end > limit) fail("invalid index row length");
    }
    function validateRange(t: Table, first: number, stop: number) {
        let lastHash = first ? t.fences![first / BLOCK - 1] : -1;
        let lastOffset = -1, prefix = 0;
        const index = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), start = t.index - base;
        for (let i = first; i < stop; i++) {
            const entry = start + i * width;
            const h = index.getUint32(entry, true), offset = index.getUint32(entry + 4, true);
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
    // Cache a separate view of each validated block. Leave row pages in
    // the cell decoder's cursor; warming an index no longer thrashes it.
    function selectBlock(t: Table, block: number) {
        let view = t.recent ? t.recent.get(block) : t.blocks![block];
        if (view === undefined) {
            const first = block * BLOCK, start = t.index + first * width;
            const stop = Math.min(t.count, first + BLOCK), size = (stop - first) * width;
            load(start, size);
            view = new DataView(buf.buffer, buf.byteOffset + start - base, size);
            validateRange(t, first, stop);
            if (t.recent) t.recent.insert(block, view);
            else t.blocks![block] = view;
        }
        return view;
    }
    function row(t: Table, entry: number): Document {
        position(t, entry);
        return materializeRow(t);
    }
    function materializeRow(t: Table): Document {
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
        function lowerFence(h: number, lo: number) {
            const fences = t.fences!;
            let hi = fences.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (fences[mid] < h) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        }
        function sparseMatch(id: ID, h: number, block: number, view: DataView, offset: number): Document | null {
            expanded = 0;
            for (;;) {
                for (; offset < view.byteLength; offset += 8) {
                    if (view.getUint32(offset, true) !== h) return null;
                    rowBounds(t, view.getUint32(offset + 4, true));
                    const doc = materializeRow(t);
                    // FNV is only a filter; the typed ID is authoritative.
                    if (doc[idField] === id) return doc;
                    if (fingerprint(doc[idField] as ID) !== h) fail("invalid indexed ID");
                }
                if (++block === t.fences!.length) return null;
                view = selectBlock(t, block);
                offset = 0;
            }
        }
        function lowerSlot(view: DataView, hash: number, lo: number) {
            let hi = view.byteLength >>> 3;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (view.getUint32(mid << 3, true) < hash) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        }
        function findUnique(id: ID): Document | null {
            check();
            const h = fingerprint(id);
            if (sparse) {
                const slot = lowerFence(h, 0);
                if (slot === t.fences!.length) return null;
                const view = selectBlock(t, slot);
                return sparseMatch(id, h, slot, view, lowerSlot(view, h, 0) << 3);
            }
            const prefix = h >>> 20;
            let left = t.prefixes![prefix], right = t.prefixes![prefix + 1];
            while (left < right) {
                const mid = (left + right) >>> 1;
                if (buf.readUInt32LE(t.index + mid * width - base) < h) left = mid + 1;
                else right = mid;
            }
            expanded = 0;
            for (let i = left; i < t.count; ++i) {
                const entry = t.index + i * width;
                if (entryHash(entry) !== h) break;
                const doc = row(t, entry);
                if (doc[idField] === id) return doc;
            }
            return null;
        }
        function records() {
            check();
            const entries = new Uint32Array(t.count);
            const offsets = new Uint32Array(t.count);
            let view: DataView | undefined;
            for (let i = 0; i < t.count; ++i) {
                if (sparse && i % BLOCK === 0) view = selectBlock(t, i / BLOCK);
                entries[i] = i;
                offsets[i] = view ? view.getUint32((i % BLOCK) * width + 4, true)
                    : buf.readUInt32LE(t.index + i * width + 4 - base);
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
            let block = -1, lo = 0;
            let view: DataView | undefined;
            for (const {id, slot, hash} of queries) {
                if (block < 0 || bounds[block] < hash) {
                    block = lowerFence(hash, block + 1);
                    if (block === bounds.length) break;
                    view = selectBlock(t, block);
                    lo = 0;
                }
                lo = lowerSlot(view!, hash, lo);
                result[slot] = sparseMatch(id, hash, block, view!, lo << 3);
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
            if (directoryCache) {
                for (let i=0;i<nDict;i++) if (!directoryCache.has(i)) readDeferredAnchor(i,directoryWindow(i),i%JUMP);
            } else if (anchorBoundaries) {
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
            directoryCache?.clear();
            windows?.clear();
            anchorBoundaries = undefined;
            for (const t of tables.values()) {
                if (t.blocks) t.blocks.length = 0;
                t.recent?.clear();
            }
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
 * Local page-verified snapshots only: verify the manifest and scan bounded dictionary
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


/** Open a one-file snapshot with independently verified, demand-loaded P4 segments. */
export function openLargePagedSync(path: string, options?: { segmentCache?: number }) {
    const cached = new Map<number, ReturnType<typeof readPagesMetadata>>();
    const byteLimit = 16 * 1024 * 1024, entryLimit = 512;
    let usedBytes = 0, manifestReads = 0, pinManifests = false;
    const reader = openLargeReader(path, options?.segmentCache, fingerprint, (fd,start,size,root) => {
        let meta = cached.get(start);
        if (meta) {
            cached.delete(start);
            cached.set(start,meta);
        } else {
            meta = readPagesMetadata(fd,size,start,root);
            manifestReads++;
            if (pinManifests) {
                const next = meta.info.manifestBytes;
                while (cached.size && (usedBytes + next > byteLimit || cached.size >= entryLimit)) {
                    const first = cached.keys().next().value!;
                    usedBytes -= cached.get(first)!.info.manifestBytes;
                    cached.delete(first);
                }
                cached.set(start,meta);
                usedBytes += next;
            }
        }
        // All-fit readers keep direct slots from the first access. Compact
        // startup only pays for itself if readers can actually be evicted.
        const pages = openVerifiedPages(fd,meta,false,undefined,false,pinManifests);
        try { return makePacked(Buffer.alloc(0),pages); }
        catch (e) { pages.close(); throw e; }
    });
    // The reusable metadata cache is unnecessary when no readers can be evicted.
    pinManifests = reader.stats().segments > (options?.segmentCache ?? 8);
    return {
        ...reader,
        stats() { return { ...reader.stats(), manifestReads, cachedManifests: cached.size, manifestCacheBytes: usedBytes }; },
        close() {
            try { reader.close(); }
            finally { cached.clear(); usedBytes = 0; }
        },
    };
}
