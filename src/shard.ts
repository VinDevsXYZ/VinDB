// VinDB sharded collections
// ==========================
// A collection is split into a fixed number of shard files by a stable hash of
// each record's id. Writing a single record therefore rewrites only the one
// shard that holds it (~collectionSize / shardCount) instead of the entire
// collection file. This is the "cluster-like" storage model: bounded file
// count, bounded write amplification, crash-safe per-shard atomic writes.
//
// This module is intentionally pure (no filesystem). The fs-backed store
// (`src/utils/vindbShardStore.ts`) composes these primitives with atomic IO.

import {
    createVindbCollectionFile,
    createVindbEnvelope,
    encodeVindbFile,
    parseVindbFile,
    type VindbCollectionPayload,
} from "./index.ts";

export const DEFAULT_SHARD_COUNT = 64;
export const SHARD_MANIFEST_BASENAME = "partition";

export type ShardRecord = Record<string, unknown>;

export type ShardDescriptor = {
    index: number;
    fileName: string;
    recordCount: number;
    checksum: string;
};

export type ShardPartitionManifest = {
    collection: string;
    idField: string;
    shardCount: number;
    recordCount: number;
    updatedAt: string;
    shards: ShardDescriptor[];
};

const POSITIVE_INT = /^[1-9][0-9]*$/;

export const resolveShardCount = (value: unknown): number => {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
        return value;
    }
    if (typeof value === "string" && POSITIVE_INT.test(value.trim())) {
        return Number.parseInt(value.trim(), 10);
    }
    return DEFAULT_SHARD_COUNT;
};

// FNV-1a (32-bit). Stable across processes/platforms, fast, dependency-free.
export const hashId = (value: string): number => {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
};

export const getRecordId = (record: ShardRecord, idField: string): string => {
    const raw = record?.[idField];
    if (raw == null) return "";
    if (typeof raw === "string") return raw;
    if (typeof raw === "number" || typeof raw === "bigint") return String(raw);
    if (raw instanceof Date) return raw.toISOString();
    return JSON.stringify(raw);
};

// Records with no resolvable id are deterministically pinned to shard 0 so they
// always round-trip to the same place.
export const assignShard = (id: string, shardCount: number): number =>
    shardCount <= 1 || id.length === 0 ? 0 : hashId(id) % shardCount;

const shardIndexWidth = (shardCount: number) =>
    String(Math.max(0, shardCount - 1)).length;

export const shardFileName = (index: number, shardCount: number) =>
    `shard-${String(index).padStart(shardIndexWidth(shardCount), "0")}.vindb`;

export const isShardFileName = (name: string) =>
    /^shard-\d+\.vindb$/.test(name);

// Group records into `shardCount` buckets. Every shard index (0..shardCount-1)
// is present in the returned map, even when empty, so callers can detect a
// shard that became empty and must be rewritten/cleared.
export const partitionRecords = <T extends ShardRecord>(
    records: readonly T[],
    idField: string,
    shardCount: number
): Map<number, T[]> => {
    const buckets = new Map<number, T[]>();
    for (let index = 0; index < shardCount; index += 1) {
        buckets.set(index, []);
    }
    for (const record of records) {
        const shard = assignShard(getRecordId(record, idField), shardCount);
        (buckets.get(shard) ?? buckets.set(shard, []).get(shard)!).push(record);
    }
    return buckets;
};

export const shardCollectionName = (collection: string, index: number) =>
    `${collection}#${index}`;

// Encode one shard as a standard VinDB collection envelope. Reusing the
// collection format means every shard inherits the existing checksum/integrity
// validation in `parseVindbFile`.
export const encodeShardFile = (
    collection: string,
    index: number,
    records: readonly ShardRecord[]
): string =>
    encodeVindbFile(
        createVindbCollectionFile({
            collection: shardCollectionName(collection, index),
            records: records as ShardRecord[],
        })
    );

export const decodeShardFile = (
    raw: string | Uint8Array
): ShardRecord[] => {
    const parsed = parseVindbFile<VindbCollectionPayload<ShardRecord>>(raw);
    if (parsed.kind !== "collection") {
        throw new Error(
            `Expected a collection shard VinDB file, received ${parsed.kind}.`
        );
    }
    return parsed.payload.records;
};

// The shard's content checksum is exactly the envelope checksum produced when
// encoding it, so callers can compare against the previous write to skip
// rewriting unchanged shards. We expose a helper that derives it without a
// filesystem round-trip.
export const extractEnvelopeChecksum = (encoded: string): string => {
    // checksum is the first key in the sorted envelope JSON.
    const match = encoded.match(/"checksum"\s*:\s*"([^"\\]*)"/);
    return match ? match[1]! : "";
};

export const shardChecksum = (
    collection: string,
    index: number,
    records: readonly ShardRecord[]
): string => extractEnvelopeChecksum(encodeShardFile(collection, index, records));

export const mergeShardRecords = (
    shards: ReadonlyArray<readonly ShardRecord[]>
): ShardRecord[] => {
    const merged: ShardRecord[] = [];
    for (const shard of shards) {
        for (const record of shard) merged.push(record);
    }
    return merged;
};

export const buildShardManifest = (input: {
    collection: string;
    idField: string;
    shardCount: number;
    shards: ShardDescriptor[];
    updatedAt?: string;
}): ShardPartitionManifest => ({
    collection: input.collection,
    idField: input.idField,
    shardCount: input.shardCount,
    recordCount: input.shards.reduce((total, shard) => total + shard.recordCount, 0),
    updatedAt: input.updatedAt ?? new Date().toISOString(),
    shards: [...input.shards].sort((left, right) => left.index - right.index),
});

// The partition manifest is stored as a `partition`-kind VinDB envelope so it
// inherits the same checksum/tamper validation as collection files.
export const encodeShardManifest = (manifest: ShardPartitionManifest): string =>
    encodeVindbFile(
        createVindbEnvelope({
            kind: "partition",
            name: manifest.collection,
            payload: manifest,
        })
    );

export const decodeShardManifest = (
    raw: string | Uint8Array
): ShardPartitionManifest => {
    const parsed = parseVindbFile<ShardPartitionManifest>(raw);
    if (parsed.kind !== "partition") {
        throw new Error(
            `Expected a partition manifest VinDB file, received ${parsed.kind}.`
        );
    }
    return parsed.payload;
};
