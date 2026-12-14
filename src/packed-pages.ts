// VINDBP2 manifest and immutable, verified page cache. No file handles are
// shared across opens. A page becomes visible only after checking its hash
// against the private manifest captured from this handle.
import { hash } from "node:crypto";
import { constants, openSync, closeSync, readSync, fstatSync } from "node:fs";

export const LIMIT = 256 << 20;
export const MAX_ROWS = 1_000_000;
export const PAGE = 8192;
export const BLOCK = 256;
export const MAGIC = "VINDBP2\n";
const HEADER = 16;
const DIGEST = 32;

export function fail(reason: string): never { throw Error("Invalid packed VinDB: " + reason); }

function layout(header: Buffer, size: number) {
    if (header.length < HEADER || size > LIMIT || header.toString("latin1", 0, 8) !== MAGIC)
        fail("expected a VINDBP2 snapshot; use pack-paged to compile it");
    const bodyBytes = header.readUInt32LE(8), fences = header.readUInt32LE(12);
    if (bodyBytes < 8 || bodyBytes > LIMIT || fences > Math.ceil(MAX_ROWS / BLOCK) + 128)
        fail("invalid manifest counts");
    const totalPages = Math.ceil(bodyBytes / PAGE);
    const fenceStart = HEADER + totalPages * DIGEST;
    const manifestBytes = fenceStart + fences * 4 + DIGEST;
    if (manifestBytes + bodyBytes !== size) fail("invalid manifest size");
    return { bodyBytes, totalPages, fenceStart, manifestBytes };
}

function verifyManifest(bytes: Buffer, info: ReturnType<typeof layout>) {
    const end = info.manifestBytes - DIGEST;
    if (!hash("sha256", bytes.subarray(0, end), "buffer").equals(bytes.subarray(end, end + DIGEST)))
        fail("manifest checksum mismatch");
    function verifyPage(i: number, page: Buffer) {
        const pos = HEADER + i * DIGEST;
        if (!hash("sha256", page, "buffer").equals(bytes.subarray(pos, pos + DIGEST)))
            fail("page " + i + " checksum mismatch");
    }
    return { fences: bytes.subarray(info.fenceStart, end), verifyPage };
}

/** Default readers still verify the entire file, including untouched pages. */
export function verifyPages(data: Buffer) {
    const info = layout(data, data.length);
    const { fences, verifyPage } = verifyManifest(data, info);
    const body = data.subarray(info.manifestBytes);
    for (let i = 0; i < info.totalPages; i++) verifyPage(i, body.subarray(i * PAGE, (i + 1) * PAGE));
    return { fences, body };
}

function readAt(fd: number, target: Buffer, position: number, offset = 0) {
    while (offset < target.length) {
        const n = readSync(fd, target, offset, target.length - offset, position + offset);
        if (!n) fail("snapshot truncated during read");
        offset += n;
    }
}

/** Synchronous for the same local, embedded use case as DatabaseSync. */
export function openPages(path: string) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > LIMIT) fail("expected a regular file up to 256 MiB");
        const header = Buffer.allocUnsafe(HEADER);
        readAt(fd, header, 0);
        const info = layout(header, st.size);
        const manifest = Buffer.allocUnsafeSlow(info.manifestBytes);
        header.copy(manifest);
        readAt(fd, manifest, 0, HEADER);
        const { fences, verifyPage } = verifyManifest(manifest, info);
        const cache = new Array<Buffer>(info.totalPages);
        let closed = false, verifiedPages = 0, bytesRead = info.manifestBytes;
        function page(i: number) {
            if (closed) throw Error("VinDB packed reader closed");
            if (i < 0 || i >= info.totalPages) fail("page out of bounds");
            if (cache[i]) return cache[i];
            const position = i * PAGE;
            const b = Buffer.allocUnsafeSlow(Math.min(PAGE, info.bodyBytes - position));
            readAt(fd, b, info.manifestBytes + position);
            verifyPage(i, b);
            cache[i] = b;
            verifiedPages++;
            bytesRead += b.length;
            return b;
        }
        return {
            fences, size: info.bodyBytes, page,
            stats() {
                return { snapshotBytes: st.size, manifestBytes: info.manifestBytes, pageBytes: PAGE,
                    totalPages: info.totalPages, verifiedPages, bytesRead };
            },
            close() {
                if (closed) return;
                closed = true;
                cache.length = 0;
                closeSync(fd);
            },
        };
    } catch (err) {
        closeSync(fd);
        throw err;
    }
}
