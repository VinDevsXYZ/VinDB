import { promises as fs } from "node:fs";
import path from "node:path";
import {
    durableReplace as writeFileAtomic,
    syncDirectory,
} from "./durableFile.ts";
import { getVindbFileName, parseVindbFile, type VindbCollectionPayload } from "./index.ts";
import {
    buildShardManifest,
    assignShard,
    getRecordId,
    decodeShardFile,
    decodeShardManifest,
    encodeShardFile,
    encodeShardManifest,
    extractEnvelopeChecksum,
    mergeShardRecords,
    partitionRecords,
    resolveShardCount,
    shardFileName,
    shardCollectionName,
    SHARD_MANIFEST_BASENAME,
    type ShardDescriptor,
    type ShardPartitionManifest,
    type ShardRecord,
} from "./shard.ts";

export const SHARD_MANIFEST_FILE = getVindbFileName(SHARD_MANIFEST_BASENAME);

const pathExists = async (filePath: string) => {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
};

export type ShardChecksumMap = Map<number, string>;

export const manifestChecksumMap = (
    manifest: ShardPartitionManifest,
): ShardChecksumMap => {
    const map: ShardChecksumMap = new Map();
    for (const shard of manifest.shards) {
        map.set(shard.index, shard.checksum);
    }
    return map;
};

// Cheap manifest-only read (no shard files) for listings/summaries.
export const readShardManifest = async (
    dir: string,
): Promise<ShardPartitionManifest | null> => {
    try {
        return decodeShardManifest(
            await fs.readFile(path.join(dir, SHARD_MANIFEST_FILE)),
        );
    } catch {
        return null;
    }
};

export type ReadShardedResult = {
    records: ShardRecord[];
    manifest: ShardPartitionManifest;
    checksums: ShardChecksumMap;
};

// Returns null when `dir` is not a sharded collection (no partition manifest),
// so callers can fall back to the legacy single-file reader.
export const readShardedCollection = async (
    dir: string,
    strict = false,
    verifyManifest = false,
): Promise<ReadShardedResult | null> => {
    const manifestPath = path.join(dir, SHARD_MANIFEST_FILE);
    let manifest: ShardPartitionManifest;
    try {
        manifest = decodeShardManifest(await fs.readFile(manifestPath));
    } catch (error) {
        if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
        return null;
    }

    if (
        strict &&
        (!Number.isSafeInteger(manifest.shardCount) ||
            manifest.shardCount <= 0 ||
            manifest.shards.length !== manifest.shardCount ||
            manifest.shards.some(
                (shard, index) =>
                    shard.index !== index ||
                    shard.fileName !==
                        shardFileName(index, manifest.shardCount),
            ))
    )
        throw new Error("Invalid VinDB partition manifest.");
    const shardRecordSets = await Promise.all(
        manifest.shards.map(async (shard) => {
            try {
                const bytes = await fs.readFile(path.join(dir, shard.fileName));
                if (!verifyManifest) return decodeShardFile(bytes);
                const envelope = parseVindbFile<VindbCollectionPayload<ShardRecord>>(bytes);
                if (envelope.kind !== "collection" ||
                    envelope.checksum !== shard.checksum ||
                    envelope.payload.collection !== shardCollectionName(manifest.collection, shard.index) ||
                    envelope.payload.records.length !== shard.recordCount ||
                    envelope.payload.recordCount !== shard.recordCount ||
                    envelope.payload.records.some(row => assignShard(getRecordId(row, manifest.idField), manifest.shardCount) !== shard.index)) {
                    throw new Error("Shard contents disagree with their manifest.");
                }
                return envelope.payload.records;
            } catch (error) {
                if (strict) throw error;
                // A missing/corrupt shard yields no records rather than failing
                // the whole collection; the integrity scan (Phase D) surfaces it.
                return [] as ShardRecord[];
            }
        }),
    );

    if (verifyManifest && shardRecordSets.reduce((n, rows) => n + rows.length, 0) !== manifest.recordCount) {
        throw new Error("Partition record count disagrees with its shards.");
    }
    return {
        records: mergeShardRecords(shardRecordSets),
        manifest,
        checksums: manifestChecksumMap(manifest),
    };
};

export type WriteShardedOptions = {
    collection: string;
    idField: string;
    shardCount?: number;
    records: readonly ShardRecord[];
    // Checksums from the previous write. Shards whose content checksum is
    // unchanged are not rewritten, a single-record edit touches one shard.
    previousChecksums?: ShardChecksumMap;
    // When provided, restricts writes to these shard indices (used by the
    // engine's dirty-shard tracking). Combined with the checksum skip.
    onlyShards?: ReadonlySet<number>;
};

export type WriteShardedResult = {
    manifest: ShardPartitionManifest;
    writtenShards: number[];
    checksums: ShardChecksumMap;
};

export const writeShardedCollection = async (
    dir: string,
    options: WriteShardedOptions,
): Promise<WriteShardedResult> => {
    const shardCount = resolveShardCount(options.shardCount);
    const { collection, idField, records, previousChecksums, onlyShards } =
        options;

    if (await fs.mkdir(dir, { recursive: true }))
        await syncDirectory(path.dirname(dir));
    const buckets = partitionRecords(records, idField, shardCount);

    const descriptors: ShardDescriptor[] = [];
    const checksums: ShardChecksumMap = new Map();
    const writtenShards: number[] = [];

    for (let index = 0; index < shardCount; index += 1) {
        // Encoding is synchronous CPU work; yield between shards so a large
        // collection persist cannot starve the event loop (and with it the
        // container health endpoint).
        await new Promise<void>((resolve) => setImmediate(resolve));

        const shardRecords = buckets.get(index) ?? [];
        const fileName = shardFileName(index, shardCount);
        const filePath = path.join(dir, fileName);
        // Encode once; the checksum is embedded in the envelope, and the same
        // string is written verbatim when the shard changed.
        const encoded = encodeShardFile(collection, index, shardRecords);
        const checksum = extractEnvelopeChecksum(encoded);
        checksums.set(index, checksum);
        descriptors.push({
            index,
            fileName,
            recordCount: shardRecords.length,
            checksum,
        });

        const restricted = onlyShards ? !onlyShards.has(index) : false;
        const unchanged = previousChecksums?.get(index) === checksum;
        let needsWrite = !restricted && !unchanged;
        // Self-heal: always (re)write if the shard file is missing.
        if (!needsWrite && !restricted && !(await pathExists(filePath))) {
            needsWrite = true;
        }

        if (needsWrite) {
            await writeFileAtomic(filePath, encoded);
            writtenShards.push(index);
        }
    }

    const manifest = buildShardManifest({
        collection,
        idField,
        shardCount,
        shards: descriptors,
    });
    await writeFileAtomic(
        path.join(dir, SHARD_MANIFEST_FILE),
        encodeShardManifest(manifest),
    );

    return { manifest, writtenShards, checksums };
};

export type WriteShardedPartialOptions = {
    collection: string;
    idField: string;
    // Manifest from the previous write/load; descriptors of untouched shards
    // are carried over verbatim so they are neither re-encoded nor rewritten.
    previousManifest: ShardPartitionManifest;
    // Shard index -> full record set for that shard (already serialized).
    dirtyBuckets: Map<number, ReadonlyArray<ShardRecord>>;
    previousChecksums?: ShardChecksumMap;
};

// Dirty-shard write: encodes and writes ONLY the shards listed in
// dirtyBuckets. CPU and IO are O(changed shards); the full-collection
// writeShardedCollection remains the path for migrations and bulk changes.
export const writeShardedCollectionPartial = async (
    dir: string,
    options: WriteShardedPartialOptions,
): Promise<WriteShardedResult> => {
    const { collection, idField, previousManifest, dirtyBuckets } = options;
    const shardCount = previousManifest.shardCount;

    if (await fs.mkdir(dir, { recursive: true }))
        await syncDirectory(path.dirname(dir));

    const descriptorByIndex = new Map<number, ShardDescriptor>();
    for (const shard of previousManifest.shards) {
        descriptorByIndex.set(shard.index, shard);
    }

    const checksums = manifestChecksumMap(previousManifest);
    const writtenShards: number[] = [];

    for (const [index, shardRecords] of dirtyBuckets) {
        if (index < 0 || index >= shardCount) {
            throw new Error(
                `Dirty shard index ${index} out of range for ${collection} (shardCount ${shardCount}).`,
            );
        }
        // Encoding is synchronous CPU work; yield between shards so a persist
        // cannot starve the event loop.
        await new Promise<void>((resolve) => setImmediate(resolve));

        const fileName = shardFileName(index, shardCount);
        const filePath = path.join(dir, fileName);
        const encoded = encodeShardFile(collection, index, shardRecords);
        const checksum = extractEnvelopeChecksum(encoded);
        checksums.set(index, checksum);
        descriptorByIndex.set(index, {
            index,
            fileName,
            recordCount: shardRecords.length,
            checksum,
        });

        const unchanged = options.previousChecksums?.get(index) === checksum;
        if (!unchanged || !(await pathExists(filePath))) {
            await writeFileAtomic(filePath, encoded);
            writtenShards.push(index);
        }
    }

    const descriptors: ShardDescriptor[] = [];
    for (let index = 0; index < shardCount; index += 1) {
        const descriptor = descriptorByIndex.get(index);
        if (!descriptor) {
            throw new Error(
                `Missing shard descriptor ${index} for ${collection}; previous manifest is incomplete.`,
            );
        }
        descriptors.push(descriptor);
    }

    const manifest = buildShardManifest({
        collection,
        idField,
        shardCount,
        shards: descriptors,
    });
    await writeFileAtomic(
        path.join(dir, SHARD_MANIFEST_FILE),
        encodeShardManifest(manifest),
    );

    return { manifest, writtenShards, checksums };
};

// Convert a flat array of records into a sharded directory (used to migrate an
// existing single-file collection). A full write, every non-empty shard is
// created once.
export const migrateRecordsToShardedCollection = async (
    dir: string,
    options: {
        collection: string;
        idField: string;
        shardCount?: number;
        records: readonly ShardRecord[];
    },
): Promise<WriteShardedResult> =>
    writeShardedCollection(dir, {
        collection: options.collection,
        idField: options.idField,
        shardCount: options.shardCount,
        records: options.records,
    });
