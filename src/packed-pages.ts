// VINDBP2/P3 manifest and immutable, verified page cache. No file handles
// are shared across opens. P3 changes on-disk page representation only.
import { hash } from "node:crypto";
import { constants, openSync, closeSync, readSync, fstatSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

export const LIMIT = 256 << 20;
export const MAX_ROWS = 1_000_000;
export const PAGE = 8192;
export const BLOCK = 256;
export const MAGIC = "VINDBP2\n";
const COMPRESSED = "VINDBP3\n";
const HEADER = 16;
const DIGEST = 32;
const DICTIONARY_WINDOW_PAGES = 8;
export const isPagedMagic = (magic: string) => magic === MAGIC || magic === COMPRESSED;

export function fail(reason: string): never { throw Error("Invalid packed VinDB: " + reason); }

function layout(header: Buffer, size: number) {
    const magic = header.toString("latin1", 0, 8);
    if (header.length < HEADER || size > LIMIT || !isPagedMagic(magic))
        fail("expected a VINDBP2/P3 snapshot; use pack-paged to compile one");
    const compressed = magic === COMPRESSED;
    const bodyBytes = header.readUInt32LE(8), fences = header.readUInt32LE(12);
    if (bodyBytes < 8 || bodyBytes > LIMIT || fences > Math.ceil(MAX_ROWS / BLOCK) + 128)
        fail("invalid manifest counts");
    const totalPages = Math.ceil(bodyBytes / PAGE);
    const indexStart = HEADER + totalPages * DIGEST;
    const fenceStart = indexStart + (compressed ? totalPages * 4 : 0);
    const manifestBytes = fenceStart + fences * 4 + DIGEST;
    const expandedSize = indexStart + fences*4 + DIGEST + bodyBytes;
    if (!compressed && expandedSize !== size || compressed &&
            (manifestBytes > size || size >= expandedSize || expandedSize > LIMIT))
        fail("invalid manifest size");
    return { bodyBytes, totalPages, indexStart, fenceStart, manifestBytes, compressed, size };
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
        const pos = HEADER + i * DIGEST;
        if (!hash("sha256", page, "buffer").equals(bytes.subarray(pos, pos + DIGEST)))
            fail("page " + i + " checksum mismatch");
        return page;
    }
    return { fences: bytes.subarray(info.fenceStart, end), diskRange, verifyPage };
}

/** Default readers still verify the entire file, including untouched pages. */
export function verifyPages(data: Buffer) {
    const info = layout(data, data.length);
    const { fences, diskRange, verifyPage } = verifyManifest(data, info);
    const body = info.compressed ? Buffer.allocUnsafeSlow(info.bodyBytes) : data.subarray(info.manifestBytes);
    for (let i = 0; i < info.totalPages; i++) {
        const {position,length} = diskRange(i);
        const page = verifyPage(i, data.subarray(position,position+length));
        if (info.compressed) page.copy(body,i*PAGE);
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
        let readCalls = 0, bytesRead = 0;
        const countRead = (n: number) => { readCalls++; bytesRead += n; };
        const header = Buffer.allocUnsafe(HEADER);
        readAt(fd, header, 0, 0, countRead);
        const info = layout(header, st.size);
        const manifest = Buffer.allocUnsafeSlow(info.manifestBytes);
        header.copy(manifest);
        readAt(fd, manifest, 0, HEADER, countRead);
        const { fences, diskRange, verifyPage } = verifyManifest(manifest, info);
        const cache = new Array<Buffer>(info.totalPages);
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
                            readAt(fd, candidate, position, 0, countRead);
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
            readAt(fd, stored, position, 0, countRead);
            return stored;
        }
        function page(i: number) {
            if (closed) throw Error("VinDB packed reader closed");
            if (i < 0 || i >= info.totalPages) fail("page out of bounds");
            if (cache[i]) return cache[i];
            const {position,length} = diskRange(i);
            const b = verifyPage(i, readStored(i, position, length));
            cache[i] = b;
            verifiedPages++;
            return b;
        }
        return {
            fences, size: info.bodyBytes, page,
            dictionaryPhase(active: boolean) {
                inDictionary = active;
                if (!active) speculative = undefined;
            },
            stats() {
                return { snapshotBytes: st.size, manifestBytes: info.manifestBytes, pageBytes: PAGE,
                    totalPages: info.totalPages, verifiedPages, bytesRead, readCalls };
            },
            close() {
                if (closed) return;
                closed = true;
                cache.length = 0;
                speculative = undefined;
                closeSync(fd);
            },
        };
    } catch (err) {
        closeSync(fd);
        throw err;
    }
}
