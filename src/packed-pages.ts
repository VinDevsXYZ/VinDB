// VINDBP2/P3/P4 manifest and immutable, verified page cache. No file handles
// are shared across opens. P3 changes on-disk page representation only.
import { hash } from "node:crypto";
import { constants, openSync, closeSync, readSync, fstatSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { endianness } from "node:os";

const LITTLE_ENDIAN = endianness() === "LE";

export const LIMIT = 256 << 20;
export const MAX_ROWS = 1_000_000;
export const PAGE = 8192;
export const BLOCK = 256;
export const MAGIC = "VINDBP2\n";
const COMPRESSED = "VINDBP3\n";
const HEADER = 16;
const INDEXED_HEADER = 24;
const INDEXED = "VINDBP4\n";
export const JUMP = 64;
const DIGEST = 32;
const DICTIONARY_WINDOW_PAGES = 8;
export const isPagedMagic = (magic: string) => magic === MAGIC || magic === COMPRESSED || magic === INDEXED;

export function fail(reason: string): never { throw Error("Invalid packed VinDB: " + reason); }

function layout(header: Buffer, size: number) {
    const magic = header.toString("latin1", 0, 8);
    if (header.length < HEADER || size > LIMIT || !isPagedMagic(magic))
        fail("expected a VINDBP2/P3/P4 snapshot; use pack-paged to compile one");
    const compressed = magic === COMPRESSED, indexed = magic === INDEXED;
    const headerBytes = indexed ? INDEXED_HEADER : HEADER;
    if (header.length < headerBytes) fail("short indexed header");
    const anchors = indexed ? header.readUInt32LE(16) : 0;
    const dictionaryEnd = indexed ? header.readUInt32LE(20) : 0;
    if (anchors > MAX_ROWS) fail("too many dictionary anchors");
    const jumps = indexed ? Math.ceil(anchors / JUMP) : 0;
    const bodyBytes = header.readUInt32LE(8), fences = header.readUInt32LE(12);
    if (bodyBytes < 8 || bodyBytes > LIMIT || fences > Math.ceil(MAX_ROWS / BLOCK) + 128)
        fail("invalid manifest counts");
    const totalPages = Math.ceil(bodyBytes / PAGE);
    if (indexed && (dictionaryEnd < 8 || dictionaryEnd > bodyBytes || !anchors && dictionaryEnd !== 8))
        fail("invalid dictionary end");
    const indexStart = headerBytes + totalPages * DIGEST;
    const fenceStart = indexStart + (compressed ? totalPages * 4 : 0);
    const fenceEnd = fenceStart + fences * 4;
    const manifestBytes = fenceEnd + jumps * 4 + DIGEST;
    const expandedSize = indexStart + fences*4 + jumps*4 + DIGEST + bodyBytes;
    if (!compressed && expandedSize !== size || compressed &&
            (manifestBytes > size || size >= expandedSize || expandedSize > LIMIT))
        fail("invalid manifest size");
    return { bodyBytes, totalPages, indexStart, fenceStart, fenceEnd, manifestBytes, headerBytes,
        compressed, size, anchors, dictionaryEnd, jumps, indexed };
}

function verifyManifest(bytes: Buffer, info: ReturnType<typeof layout>) {
    const end = info.manifestBytes - DIGEST;
    if (!hash("sha256", bytes.subarray(0, end), "buffer").equals(bytes.subarray(end, end + DIGEST)))
        fail("manifest checksum mismatch");
    const expectedLength = (i:number) => Math.min(PAGE, info.bodyBytes-i*PAGE);
    const storedEnd = (i:number) => bytes.readUInt32LE(info.indexStart + i*4);
    if (info.compressed) {
        const payloadBytes = info.size-info.manifestBytes;
        let previous = 0;
        for (let i=0; i<info.totalPages; i++) {
            const current = storedEnd(i);
            if (current <= previous || current > payloadBytes || current-previous > expectedLength(i))
                fail("invalid stored page bounds");
            previous = current;
        }
        if (previous !== payloadBytes) fail("trailing compressed snapshot bytes");
    }
    function diskRange(i:number) {
        const offset = info.compressed && i>0 ? storedEnd(i-1) : info.compressed ? 0 : i*PAGE;
        const length = info.compressed ? storedEnd(i)-offset : expectedLength(i);
        return { position: info.manifestBytes+offset, length };
    }
    function verifyPage(i: number, stored: Buffer) {
        const n = expectedLength(i);
        let page = stored;
        if (stored.length !== n) {
            if (!info.compressed || stored.length > n) fail("invalid stored page length");
            try {
                const result = inflateRawSync(stored, { maxOutputLength:n, info:true }) as unknown as
                    {buffer:Buffer; engine:{bytesWritten:number}};
                if (result.buffer.length !== n || result.engine.bytesWritten !== stored.length)
                    fail("invalid decoded page length or trailing data");
                page = result.buffer;
            } catch { fail("page " + i + " invalid compressed data"); }
        }
        const pos = info.headerBytes + i * DIGEST;
        if (!hash("sha256", page, "buffer").equals(bytes.subarray(pos, pos + DIGEST)))
            fail("page " + i + " checksum mismatch");
        return page;
    }
    const jumpTable = info.indexed ? bytes.subarray(info.fenceEnd,end) : undefined;
    if (jumpTable) {
        let start = 8;
        for (let i=0;i<info.jumps;i++) {
            if (jumpTable.readUInt32LE(i*4)!==start) fail("bad dictionary jump");
            const next = i+1===info.jumps ? info.dictionaryEnd : jumpTable.readUInt32LE((i+1)*4);
            const count = Math.min(JUMP,info.anchors-i*JUMP);
            const delta = next-start;
            if (delta < count*5 || delta > count*1028 || next > info.dictionaryEnd)
                fail("invalid dictionary jump range");
            start = next;
        }
    }
    return { fences: bytes.subarray(info.fenceStart, info.fenceEnd), diskRange, verifyPage,
        dictionary: jumpTable ? { count:info.anchors,end:info.dictionaryEnd,starts:jumpTable } : undefined };
}

/** Default readers still verify the entire file, including untouched pages. */
export function verifyPages(data: Buffer) {
    const info = layout(data, data.length);
    const { fences, diskRange, verifyPage, dictionary } = verifyManifest(data, info);
    const body = info.compressed ? Buffer.allocUnsafeSlow(info.bodyBytes) : data.subarray(info.manifestBytes);
    for (let i = 0; i < info.totalPages; i++) {
        const {position,length} = diskRange(i);
        const page = verifyPage(i, data.subarray(position,position+length));
        if (info.compressed) page.copy(body,i*PAGE);
    }
    if (dictionary) {
        if (body.readUInt32LE(4) !== dictionary.count) fail("mismatched dictionary count");
        let pos = 8;
        for (let i=0; i<dictionary.count; i++) {
            if (i%JUMP===0 && pos!==dictionary.starts.readUInt32LE(i/JUMP*4)) fail("invalid dictionary jump address");
            if (pos+4>dictionary.end) fail("truncated dictionary jump block");
            const size=body.readUInt32LE(pos);
            if (!size || size>1024) fail("invalid dictionary jump entry");
            pos+=4+size;
        }
        if (pos!==dictionary.end) fail("invalid dictionary end");
    }
    return { fences, body };
}

function readAt(fd: number, target: Buffer, position: number, offset = 0, onRead?: (n: number) => void) {
    while (offset < target.length) {
        const n = readSync(fd, target, offset, target.length - offset, position + offset);
        onRead?.(n);
        if (!n) fail("snapshot truncated during read");
        offset += n;
    }
}

/** Synchronous for the same local, embedded use case as DatabaseSync. */
export function openPages(path: string, dictionaryReadAhead = false) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > LIMIT) fail("expected a regular file up to 256 MiB");
        return openPagesAt(fd, st.size, 0, dictionaryReadAhead, undefined, () => closeSync(fd));
    } catch (err) {
        closeSync(fd);
        throw err;
    }
}

/** Verify and pin compact metadata independently of any decoded body pages. */
export function readPagesMetadata(fd: number, size: number, start: number, expectedRoot?: Buffer) {
    const bounded = expectedRoot !== undefined;
    let readCalls = 0, bytesRead = 0;
    const countRead = (n: number) => { readCalls++; bytesRead += n; };
    const header = Buffer.allocUnsafe(INDEXED_HEADER);
    readAt(fd, header, start, 0, countRead);
    const info = layout(header, size);
    if (bounded && !info.indexed) fail("large segment must use indexed pages");
    const manifest = Buffer.allocUnsafeSlow(info.manifestBytes);
    header.copy(manifest);
    readAt(fd, manifest, start, header.length, countRead);
    if (expectedRoot && !expectedRoot.equals(manifest.subarray(info.manifestBytes - DIGEST))) fail("large segment manifest mismatch");
    const verified = verifyManifest(manifest, info);
    // A P5 segment contains a single table. Its block fences are already
    // authenticated by the P4 manifest hash pinned in the P5 directory.
    // Keep a view, not another allocation, and check ordering only once.
    // Other readers (and big-endian machines) still decode fields explicitly.
    let segmentFences: Uint32Array | undefined;
    if (bounded && LITTLE_ENDIAN) {
        const f = verified.fences;
        segmentFences = new Uint32Array(f.buffer, f.byteOffset, f.byteLength / 4);
        for (let i = 1; i < segmentFences.length; i++)
            if (segmentFences[i] < segmentFences[i - 1]) fail("unordered index directory");
    }
    return { info, bounded, start, verified, readCalls, bytesRead, segmentFences };
}

type PagesMetadata = ReturnType<typeof readPagesMetadata>;

/** Open independently verified pages within an existing descriptor. */
export function openPagesAt(fd: number, size: number, start: number, dictionaryReadAhead = false,
                            expectedRoot?: Buffer, dispose: () => void = () => {}) {
    return openVerifiedPages(fd, readPagesMetadata(fd, size, start, expectedRoot), dictionaryReadAhead, dispose, true);
}

// A short-lived P5 reader often touches just a schema, an index block and
// a row. Keep its first few slots compact. A busy segment graduates to
// direct lookups without changing admission order or the FIFO limit.
export class SegmentSlots<T> {
    private keys: number[] = [];
    private values: T[];
    private direct: boolean;
    private readonly size: number;
    private readonly limit: number;
    constructor(size: number, limit: 96 | 128, compact: boolean) {
        this.size = size;
        this.limit = limit;
        this.direct = !compact;
        this.values = compact ? [] : new Array<T>(size);
    }
    get(key: number): T | undefined {
        if (this.direct) return this.values[key];
        const at = this.keys.indexOf(key);
        return at < 0 ? undefined : this.values[at];
    }
    // Only called on a miss, after the page or block has been checked.
    insert(key: number, value: T) {
        if (!this.direct && this.keys.length === 8) {
            const indexed = new Array<T>(this.size);
            for (let i = 0; i < this.keys.length; i++) indexed[this.keys[i]] = this.values[i];
            this.values = indexed;
            this.direct = true;
        }
        this.keys.push(key);
        if (this.direct) this.values[key] = value;
        else this.values.push(value);
        if (this.keys.length > this.limit) delete this.values[this.keys.shift()!];
    }
    clear() {
        this.values.length = this.keys.length = 0;
    }
}

export function openVerifiedPages(fd: number, metadata: PagesMetadata, dictionaryReadAhead = false,
                                  dispose: () => void = () => {}, includeManifestReads = false, compactSlots = false) {
    const {info, bounded, start, verified: {fences, diskRange, verifyPage, dictionary}} = metadata;
    let readCalls = includeManifestReads ? metadata.readCalls : 0;
    let bytesRead = includeManifestReads ? metadata.bytesRead : 0;
    const countRead = (n: number) => { readCalls++; bytesRead += n; };
    const cache = bounded ? undefined : new Array<Buffer>(info.totalPages);
    const recent = bounded ? new SegmentSlots<Buffer>(info.totalPages, 96, compactSlots) : undefined;
    let closed = false, verifiedPages = 0, inDictionary = false;
    let speculative: { start: number; bytes: Buffer } | undefined;
    // Only use read-ahead while walking a known sequential dictionary.
    // This is raw I/O, not verification or decompression of skipped pages.
    function readStored(i: number, position: number, length: number) {
        if (inDictionary && dictionaryReadAhead) {
            if (!speculative || position < speculative.start ||
                position + length > speculative.start + speculative.bytes.length) {
                const last = diskRange(Math.min(i + DICTIONARY_WINDOW_PAGES - 1, info.totalPages - 1));
                const extent = last.position + last.length - position;
                speculative = undefined;
                if (extent > length && extent <= DICTIONARY_WINDOW_PAGES * PAGE) {
                    const candidate = Buffer.allocUnsafeSlow(extent);
                    try {
                        readAt(fd, candidate, start + position, 0, countRead);
                        speculative = { start: position, bytes: candidate };
                    } catch {
                        // A speculative short read past the required page
                        // must not turn a good required page into a failure.
                    }
                }
            }
            if (speculative) {
                const offset = position - speculative.start;
                return speculative.bytes.subarray(offset, offset + length);
            }
        }
        const stored = Buffer.allocUnsafeSlow(length);
        readAt(fd, stored, start + position, 0, countRead);
        return stored;
    }
    function page(i: number) {
        if (closed) throw Error("VinDB packed reader closed");
        if (i < 0 || i >= info.totalPages) fail("page out of bounds");
        const hit = recent ? recent.get(i) : cache![i];
        if (hit) return hit;
        const {position,length} = diskRange(i);
        const b = verifyPage(i, readStored(i, position, length));
        if (recent) recent.insert(i,b);
        else cache![i] = b;
        verifiedPages++;
        return b;
    }
    return {
        fences, dictionary, size: info.bodyBytes, page, bounded, compactSlots, segmentFences: metadata.segmentFences,
        dictionaryPhase(active: boolean) {
            inDictionary = active;
            if (!active) speculative = undefined;
        },
        stats() {
            return { snapshotBytes: info.size, manifestBytes: info.manifestBytes, pageBytes: PAGE,
                totalPages: info.totalPages, verifiedPages, bytesRead, readCalls };
        },
        close() {
            if (closed) return;
            closed = true;
            if (cache) cache.length = 0;
            recent?.clear();
            speculative = undefined;
            dispose();
        },
    };
}
