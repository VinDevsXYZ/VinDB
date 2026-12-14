/// <reference types="node" />

import { AsyncLocalStorage } from "node:async_hooks";
import { durableReplace, syncDirectory } from "./durableFile.ts";
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";

const gunzipAsync = promisify(gunzip);
import {
    createVindbCollectionFile,
    createVindbJournalFile,
    createVindbManifestFile,
    encodeVindbFile,
    getVindbFileName,
    parseVindbFile,
    type VindbCollectionPayload,
    type VindbJournalPayload,
    type VindbManifestPayload,
} from "./index.ts";
import {
    readShardedCollection,
    writeShardedCollection,
    writeShardedCollectionPartial,
    type ShardChecksumMap,
} from "./vindbShardStore.ts";
import {
    assignShard,
    getRecordId,
    resolveShardCount,
    type ShardPartitionManifest,
} from "./shard.ts";

type AnyRecord = Record<string, any>;

type DelegateOperation =
    | "findUnique"
    | "findUniqueOrThrow"
    | "findFirst"
    | "findFirstOrThrow"
    | "findMany"
    | "create"
    | "createMany"
    | "update"
    | "updateMany"
    | "upsert"
    | "delete"
    | "deleteMany"
    | "count"
    | "aggregate";

export type VindbOperation = DelegateOperation;

export type DmmfField = {
    name: string;
    kind: "scalar" | "enum" | "object";
    type: string;
    isList: boolean;
    isRequired: boolean;
    isUnique: boolean;
    isId: boolean;
    hasDefaultValue: boolean;
    default?: unknown;
    isUpdatedAt?: boolean;
    relationName?: string;
    relationFromFields?: string[];
    relationToFields?: string[];
};

export type DmmfModel = {
    name: string;
    fields: DmmfField[];
    primaryKey?: { fields: string[] } | null;
    uniqueFields?: string[][];
    uniqueIndexes?: Array<{ fields: string[] }>;
};

type ModelField = DmmfField;

type ModelMeta = {
    name: string;
    delegate: string;
    fields: ModelField[];
    fieldMap: Map<string, ModelField>;
    storedFields: ModelField[];
    relationFields: ModelField[];
    idFields: string[];
    updatedAtFields: string[];
    uniqueFields: string[][];
};

type JournalEntry = {
    id: string;
    createdAt: string;
    model: string;
    operation: DelegateOperation;
    args: unknown;
    transactionId?: string;
};

type PrismaClient = Record<string, any>;
type LogType = string;
export type VinDBOptions = {
    rootDir: string;
    models: DmmfModel[];
    log?: (message: string, level: string) => void;
};
type FallbackStoreOptions = {
    primary: PrismaClient;
    isConnectivityError: (error: unknown) => boolean;
    logPrismaError: (
        context: string,
        error: unknown,
        options?: { type?: LogType; throttleMs?: number },
    ) => void;
};

type InterceptParams = {
    model?: string;
    operation: string;
    args: unknown;
    query: (args: unknown) => Promise<unknown>;
};

type MutationContext = {
    transactionId?: string;
    stagedJournal?: JournalEntry[];
    dirtyModels?: Set<string>;
    // Lazy copy-on-write state for transaction rollback. Models/records are
    // snapshotted at first touch, so a transaction only ever pays for what it
    // actually mutates (the previous implementation deep-cloned the ENTIRE
    // database, every row of every model, on every $transaction call).
    modelSnapshots?: Map<string, AnyRecord[]>;
    recordSnapshots?: Map<AnyRecord, AnyRecord>;
    touchedModels?: Set<string>;
    // WAL entries staged inside a transaction, appended on commit only.
    stagedWal?: WalEntry[];
};

type NormalizedRowsResult = {
    rows: AnyRecord[];
    changed: boolean;
};

type VindbBackupArchivePayload = {
    snapshotKey?: string;
    files?: Array<{
        name?: string;
        content?: string;
    }>;
};

type DirectExecuteOptions = {
    preferPrimary?: boolean;
};

const SUPPORTED_OPERATIONS = new Set<DelegateOperation>([
    "findUnique",
    "findUniqueOrThrow",
    "findFirst",
    "findFirstOrThrow",
    "findMany",
    "create",
    "createMany",
    "update",
    "updateMany",
    "upsert",
    "delete",
    "deleteMany",
    "count",
    "aggregate",
]);

const WRITE_OPERATIONS = new Set<DelegateOperation>([
    "create",
    "createMany",
    "update",
    "updateMany",
    "upsert",
    "delete",
    "deleteMany",
]);

const PRIMARY_RECONCILIATION_MS = 6 * 60 * 60 * 1000;
const HEALTHCHECK_MS = PRIMARY_RECONCILIATION_MS;
const MAX_HEALTHCHECK_BACKOFF_MS = PRIMARY_RECONCILIATION_MS;
const SNAPSHOT_CHECK_MS = 60 * 60 * 1000;

const cuid = () => crypto.randomBytes(18).toString("base64url");

const unrefTimer = (
    timer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>,
) => {
    const candidate = timer as { unref?: () => void };
    if (typeof candidate.unref === "function") {
        candidate.unref();
    }
};

const lowerFirst = (value: string) =>
    value.length ? value[0]!.toLowerCase() + value.slice(1) : value;

const ensureArray = <T>(value: T | T[] | undefined | null) =>
    Array.isArray(value) ? value : value == null ? [] : [value];

const isPlainObject = (value: unknown): value is AnyRecord =>
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date);

const cloneValue = <T>(value: T): T => structuredClone(value);

const normalizeDateValue = (value: unknown) => {
    if (value instanceof Date) return value;
    if (typeof value === "string" || typeof value === "number") {
        const date = new Date(value);
        if (!Number.isNaN(date.getTime())) return date;
    }
    return value;
};

const serializeComparable = (value: unknown): string => {
    if (value instanceof Date) return `date:${value.toISOString()}`;
    if (typeof value === "bigint") return `bigint:${value.toString()}`;
    return JSON.stringify(value);
};

const compareValues = (left: unknown, right: unknown) => {
    const a = left instanceof Date ? left.getTime() : left;
    const b = right instanceof Date ? right.getTime() : right;

    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;

    if (typeof a === "number" && typeof b === "number") {
        return a === b ? 0 : a > b ? 1 : -1;
    }

    const aa = String(a);
    const bb = String(b);
    return aa === bb ? 0 : aa > bb ? 1 : -1;
};

const equalsValue = (left: unknown, right: unknown) => {
    // Fast paths first: identical references/primitives, then same-type
    // primitives (already unequal by ===). The serializeComparable fallback
    // JSON.stringifies both operands, which dominated query time when this
    // ran once per row per scan.
    if (left === right) return true;

    if (left instanceof Date || right instanceof Date) {
        const a = normalizeDateValue(left);
        const b = normalizeDateValue(right);
        if (a instanceof Date && b instanceof Date) {
            return a.getTime() === b.getTime();
        }
    }

    const type = typeof left;
    if (type === typeof right) {
        if (type === "string" || type === "boolean") return false;
        if (type === "number") {
            // Preserve the old NaN quirk: JSON.stringify(NaN) === "null" on
            // both sides made NaN equal NaN.
            return (
                Number.isNaN(left as number) && Number.isNaN(right as number)
            );
        }
    }

    return serializeComparable(left) === serializeComparable(right);
};

// NUL never survives JSON escaping, so NUL-joined uniqueKeyPart values are
// unambiguous for multi-field unique constraints. (Constructed at runtime so
// no raw NUL byte lands in this source file.)
const UNIQUE_KEY_SEPARATOR = String.fromCharCode(0);

// Hash-key twin of equalsValue() for same-type values, used to index unique
// fields during load-time dedup. equalsValue's Date-vs-string tolerance is not
// representable as a single key and is intentionally not collapsed here; the
// write-path constraint checks still go through equalsValue.
const uniqueKeyPart = (value: unknown): string =>
    value instanceof Date
        ? `date:${value.getTime()}`
        : serializeComparable(value);

const toSerializable = (value: unknown): unknown => {
    if (value instanceof Date) {
        return { $date: value.toISOString() };
    }
    if (typeof value === "bigint") {
        return { $bigint: value.toString() };
    }
    if (Array.isArray(value)) {
        return value.map((item) => toSerializable(item));
    }
    if (isPlainObject(value)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
                key,
                toSerializable(item),
            ]),
        );
    }
    return value;
};

const fromSerializable = (value: unknown): unknown => {
    if (Array.isArray(value)) {
        return value.map((item) => fromSerializable(item));
    }
    if (isPlainObject(value)) {
        if (
            Object.keys(value).length === 1 &&
            typeof value.$date === "string"
        ) {
            return new Date(value.$date);
        }
        if (
            Object.keys(value).length === 1 &&
            typeof value.$bigint === "string"
        ) {
            return BigInt(value.$bigint);
        }
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
                key,
                fromSerializable(item),
            ]),
        );
    }
    return value;
};

const buildModels = (models: DmmfModel[]) => models.map((model) => ({
    name: model.name,
    delegate: lowerFirst(model.name),
    fields: model.fields,
    fieldMap: new Map(model.fields.map((field) => [field.name, field])),
    storedFields: model.fields.filter((field) => field.kind !== "object"),
    relationFields: model.fields.filter((field) => field.kind === "object"),
    idFields: model.fields
        .filter((field) => field.isId)
        .map((field) => field.name),
    updatedAtFields: model.fields
        .filter((field) => field.isUpdatedAt)
        .map((field) => field.name),
    uniqueFields: [
        ...(model.primaryKey?.fields ? [model.primaryKey.fields] : []),
        ...(model.uniqueFields ?? []),
        ...(model.uniqueIndexes ?? []).map((entry) => entry.fields),
        ...model.fields
            .filter((field) => field.isUnique)
            .map((field) => [field.name]),
    ],
}));


const LEGACY_JSON_EXTENSION = ".json";
const JOURNAL_BASENAME = "journal";
const MANIFEST_BASENAME = "manifest";
const PRIMARY_SYNC_JOURNAL_ENABLED = false;
const VINDB_FORCE_LOCAL_ONLY = true;
const VINDB_LAZY_LOAD_MODE = /^(1|true|yes|on)$/i.test(
    process.env.VINDB_LAZY_LOAD_MODE?.trim() ?? "",
);
// Sharded write mode: a collection is stored as N shard files keyed by record
// id, so a single-record write rewrites one shard instead of the whole file.
// Default ON since 2026-07-07 (opt out with VINDB_SHARDED_WRITES=0); legacy
// single-file collections migrate automatically on the first persist, a
// one-way migration (see docs/vindb-sharding.md). The pre-migration single
// file is left in place as a recovery artifact.
const VINDB_SHARDED_WRITES = !/^(0|false|no|off)$/i.test(
    process.env.VINDB_SHARDED_WRITES?.trim() ?? "",
);
const VINDB_SHARD_COUNT = resolveShardCount(process.env.VINDB_SHARD_COUNT);
// Unique hash indexes give findUnique/upsert/delete and unique-constraint
// checks O(1) lookups instead of scanning every row of the collection.
// Kill switch: VINDB_UNIQUE_INDEX=0 restores the linear scans.
const VINDB_UNIQUE_INDEX_ENABLED = !/^(0|false|no|off)$/i.test(
    process.env.VINDB_UNIQUE_INDEX?.trim() ?? "",
);

// Write-behind persistence: mutations return as soon as RAM and the
// write-ahead log are updated; collection files are flushed in the
// background, coalescing bursts into one rewrite per window. Durability is
// carried by the WAL (replayed on boot), so a crash between flushes loses
// nothing. VINDB_WRITE_BEHIND=0 restores the old await-full-rewrite path.
const VINDB_WRITE_BEHIND_ENABLED = !/^(0|false|no|off)$/i.test(
    process.env.VINDB_WRITE_BEHIND?.trim() ?? "",
);
const VINDB_WRITE_BEHIND_MS = (() => {
    const value = Number.parseInt(
        process.env.VINDB_WRITE_BEHIND_MS?.trim() ?? "",
        10,
    );
    return Number.isInteger(value) && value >= 0 ? value : 250;
})();
const WAL_BASENAME = "wal.jsonl";
const WAL_FLUSHING_BASENAME = "wal.flushing.jsonl";

// One WAL frame per commit: puts carry the record's post-mutation
// state, dels carry the id, replay is a simple idempotent upsert/remove.
type WalEntry =
    | { t: "put"; m: string; r: unknown }
    | { t: "del"; m: string; k: unknown };

type UniqueIndexCombo = {
    fields: string[];
    // joined uniqueKeyPart values -> live row reference
    map: Map<string, AnyRecord>;
};

type UniqueIndexState = {
    // Identity of the rows array the index was built from. Bulk replacements
    // (deleteMany, transaction rollback, loads, primary sync) swap the array
    // via state.set, so a mismatch here self-invalidates the index, no
    // invalidation calls needed at those sites.
    rowsRef: AnyRecord[];
    combos: UniqueIndexCombo[];
    // "id" or "accountId_itemId" -> combo, mirroring Prisma where-input
    // key shapes.
    byAlias: Map<string, UniqueIndexCombo>;
};

export class VinDB {
    private readonly primary: PrismaClient;
    private readonly isConnectivityError: FallbackStoreOptions["isConnectivityError"];
    private readonly logPrismaError: FallbackStoreOptions["logPrismaError"];
    private readonly models: ModelMeta[];
    private readonly modelMeta: Map<string, ModelMeta>;
    private readonly log: NonNullable<VinDBOptions["log"]>;
    private readonly rootDir: string;
    private readonly liveDir: string;
    private readonly snapshotDir: string;
    private readonly backupDir: string;
    private readonly journalPath: string;
    private readonly manifestPath: string;
    private readonly restoreFromLatestSnapshotOnBoot = false;
    private readonly restoreFromLatestBackupOnBoot = false;
    private readonly state = new Map<string, AnyRecord[]>();
    // Per-model checksums of the last shard write, so the next persist only
    // rewrites shards whose content actually changed.
    private readonly shardChecksums = new Map<string, ShardChecksumMap>();
    private readonly shardManifests = new Map<string, ShardPartitionManifest>();
    private readonly uniqueIndexes = new Map<string, UniqueIndexState>();
    // Write-behind state: models awaiting a background flush, and per-model
    // ids of the rows changed since the last flush (null entry = the whole
    // collection must be rewritten). Missing entry also means full rewrite,
    // so every non-row-scoped writer stays correct by default.
    private readonly pendingPersistModels = new Set<string>();
    private readonly dirtyRowIds = new Map<string, Set<string> | null>();
    private persistTimer: ReturnType<typeof setTimeout> | null = null;
    // A flush must never observe uncommitted rows. Serialize access to the
    // live map, including snapshots, and join calls made through the global
    // delegate inside an interactive transaction to that same rollback scope.
    private operationTail: Promise<void> = Promise.resolve();
    private readonly activeTx = new AsyncLocalStorage<{
        context: MutationContext;
        open: boolean;
    }>();
    private storageFailure: Error | undefined;

    public supportsLedger() {
        return (
            VINDB_FORCE_LOCAL_ONLY &&
            VINDB_WRITE_BEHIND_ENABLED &&
            VINDB_SHARDED_WRITES
        );
    }

    public storageHealthy() {
        return !this.storageFailure;
    }

    private exclusive<T>(run: () => Promise<T>): Promise<T> {
        const work = this.operationTail.then(() => {
            if (this.storageFailure) throw this.storageFailure;
            return run();
        });
        this.operationTail = work.then(
            () => {},
            () => {},
        );
        return work;
    }
    private walChain: Promise<void> = Promise.resolve();
    private readonly walPath: string;
    private readonly walFlushingPath: string;
    private shutdownHooksRegistered = false;
    private readonly inverseRelationCache = new Map<
        string,
        ModelField | null
    >();
    private readonly lastHealthError = new Map<string, number>();
    private ioQueue: Promise<void> = Promise.resolve();
    private journal: JournalEntry[] = [];
    private initialized = false;
    private loadingPromise: Promise<void> | null = null;
    private maintenanceStarted = false;
    private failoverActive = false;
    private warmupPromise: Promise<void> | null = null;
    private lastSnapshotKey = "";
    private lastPrimarySuccessAt = 0;
    private nextPrimaryRecoveryProbeAt = 0;
    private primaryRecoveryBackoffMs = HEALTHCHECK_MS;
    private loggedStorageRoot = false;
    private readonly loadedModels = new Set<string>();
    private readonly loadingModels = new Map<string, Promise<void>>();

    constructor(options: VinDBOptions) {
        if (!options.rootDir) throw new TypeError("rootDir is required");
        const models = structuredClone(options.models);
        if (models.some(({name}) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) ||
            new Set(models.map(m => m.name)).size !== models.length)
            throw new TypeError("Invalid or duplicate model");
        this.models = buildModels(models);
        this.modelMeta = new Map(this.models.map(model => [model.name, model]));
        this.log = options.log ?? (() => {});
        this.rootDir = path.resolve(options.rootDir);
        this.liveDir = path.join(this.rootDir, "live");
        this.snapshotDir = path.join(this.rootDir, "snapshots");
        this.backupDir = path.join(this.rootDir, "backups");
        this.journalPath = path.join(this.rootDir, getVindbFileName(JOURNAL_BASENAME));
        this.manifestPath = path.join(this.liveDir, getVindbFileName(MANIFEST_BASENAME));
        this.walPath = path.join(this.rootDir, WAL_BASENAME);
        this.walFlushingPath = path.join(this.rootDir, WAL_FLUSHING_BASENAME);
        this.primary = {};
        this.isConnectivityError = () => false;
        this.logPrismaError = () => {};
        this.failoverActive = true;
    }

    public start() {
        if (this.maintenanceStarted) return;
        this.maintenanceStarted = true;

        this.registerShutdownFlush();

        const snapshotTimer = setInterval(() => {
            void this.writeDailySnapshotIfNeeded();
        }, SNAPSHOT_CHECK_MS);
        unrefTimer(snapshotTimer);

        if (VINDB_FORCE_LOCAL_ONLY) {
            this.failoverActive = true;
            this.log(
                "VinDB primary mode enabled. External database reconciliation is disabled; local snapshots remain enabled.",
                "bot",
            );
            return;
        }

        const reconciliationTimer = setInterval(() => {
            void this.synchronizeAllModelsFromPrimary();
        }, PRIMARY_RECONCILIATION_MS);
        unrefTimer(reconciliationTimer);

        // Sync immediately on boot, the interval timer resets every restart, so
        // without this the first sync after a redeploy is delayed up to 6 hours.
        void this.synchronizeAllModelsFromPrimary();
    }

    public isInFailoverMode() {
        return this.failoverActive;
    }

    public isLocalOnlyMode() {
        return VINDB_FORCE_LOCAL_ONLY;
    }

    public shouldDeferPrimaryBackedStartupWork() {
        return this.failoverActive;
    }

    public shouldRunExternalDatabaseMaintenance() {
        return !this.failoverActive && !VINDB_FORCE_LOCAL_ONLY;
    }

    public async listModels() {
        await this.ensureLoaded();
        return this.models.map((model) => model.name);
    }

    /**
     * Loads every not-yet-loaded collection into memory, one at a time,
     * yielding to the event loop between collections. Lazy-mode deployments
     * call this in the background after boot so no user request ever pays a
     * multi-second collection parse.
     */
    public warmAllModels() {
        if (this.warmupPromise) return this.warmupPromise;

        this.warmupPromise = (async () => {
            const startedAt = Date.now();
            await this.ensureLoaded();
            let warmed = 0;
            for (const model of this.models) {
                if (this.loadedModels.has(model.name)) continue;
                if (await this.loadModelState(model.name)) {
                    await this.persistModels([model.name]);
                }
                warmed += 1;
                await new Promise<void>((resolve) => {
                    setImmediate(resolve);
                });
            }

            // Migrate legacy single-file collections to the sharded layout in
            // the background so future writes only touch the shards they
            // change. Runs after the loop because in non-lazy mode every
            // model is already loaded by ensureLoaded (the loop skips them).
            if (VINDB_SHARDED_WRITES) {
                for (const model of this.models) {
                    if (
                        this.loadedModels.has(model.name) &&
                        !this.shardManifests.has(model.name) &&
                        this.getRows(model.name).length > 0
                    ) {
                        this.schedulePersist(model.name);
                    }
                }
            }
            if (warmed > 0) {
                this.log(
                    `VinDB background warmup loaded ${warmed} collection(s) in ${Date.now() - startedAt}ms.`,
                    "bot",
                );
            }
        })();

        this.warmupPromise.catch((error) => {
            this.warmupPromise = null;
            this.log(
                `VinDB background warmup failed: ${
                    error instanceof Error ? error.message : String(error)
                }`,
                "error",
            );
        });

        return this.warmupPromise;
    }

    public async getStatus() {
        await this.ensureLoaded();
        return {
            failoverActive: this.failoverActive,
            lastPrimarySuccessAt:
                this.lastPrimarySuccessAt > 0
                    ? new Date(this.lastPrimarySuccessAt).toISOString()
                    : null,
            lastSnapshotKey: this.lastSnapshotKey,
            journalDepth: this.journal.length,
            storageRoot: this.rootDir,
            liveDir: this.liveDir,
            snapshotDir: this.snapshotDir,
            backupDir: this.backupDir,
            models: this.models.map((model) => ({
                name: model.name,
                recordCount: this.getRows(model.name).length,
            })),
        };
    }

    public async execute(
        model: string,
        operation: DelegateOperation,
        args: unknown,
        options?: DirectExecuteOptions,
    ) {
        await this.ensureLoaded();
        const meta = this.getModelMeta(model);
        if (!SUPPORTED_OPERATIONS.has(operation)) {
            throw new Error(`VinDB does not support ${model}.${operation}.`);
        }

        if (options?.preferPrimary && !this.failoverActive) {
            const delegate = (this.primary as AnyRecord)[meta.delegate];
            if (!delegate?.[operation]) {
                throw new Error(
                    `Primary Prisma delegate does not support ${model}.${operation}.`,
                );
            }

            try {
                const result = await delegate[operation](args);
                this.notePrimarySuccess();

                if (WRITE_OPERATIONS.has(operation)) {
                    const touchedModels = this.collectTouchedModels(
                        model,
                        operation,
                        args,
                    );
                    const primaryRowsByModel =
                        await this.loadPrimaryRowsForModels(touchedModels);
                    await this.synchronizeModelsFromPrimary(primaryRowsByModel);
                } else {
                    await this.persistManifest();
                }

                return {
                    source: "primary" as const,
                    result,
                };
            } catch (error) {
                if (!this.isConnectivityError(error)) {
                    throw error;
                }

                this.markFailover(
                    `Primary database unavailable during direct VinDB execution for ${model}.${operation}`,
                    error,
                );
            }
        }

        return {
            source: "vindb" as const,
            result: await this.executeFallback(model, operation, args, {}),
        };
    }

    public async forceSynchronizeAllFromPrimary() {
        if (VINDB_FORCE_LOCAL_ONLY) {
            throw new Error("VinDB local-only mode is enabled.");
        }
        await this.ensureLoaded();
        if (!(await this.reconcilePrimaryState({ respectBackoff: false }))) {
            throw new Error("External database primary is unreachable.");
        }
        return this.getStatus();
    }

    public async forceReplayJournal() {
        if (VINDB_FORCE_LOCAL_ONLY) {
            throw new Error("VinDB local-only mode is enabled.");
        }
        await this.ensureLoaded();
        if (!(await this.pingPrimary())) {
            throw new Error("External database primary is unreachable.");
        }
        await this.replayJournal();
        await this.persistManifest();
        return this.getStatus();
    }

    public async forceSnapshot(snapshotKey?: string) {
        await this.ensureLoaded();
        const nextSnapshotKey =
            snapshotKey?.trim() ||
            new Date().toISOString().replace(/[:.]/g, "-");
        await this.writeSnapshot(nextSnapshotKey);
        return this.getStatus();
    }

    public async runCommandRaw<T = unknown>(
        command: unknown,
        primaryExecutor: (command: unknown) => Promise<T>,
    ): Promise<T> {
        await this.ensureLoaded();

        if (!VINDB_FORCE_LOCAL_ONLY) {
            if (this.failoverActive) {
                await this.recoverIfPrimaryReturns().catch((error) => {
                    this.logPrismaError(
                        "Primary database recovery check failed",
                        error,
                    );
                });
            }

            if (!this.failoverActive) {
                try {
                    const result = await primaryExecutor(command);
                    this.notePrimarySuccess();
                    return result;
                } catch (error) {
                    if (!this.isConnectivityError(error)) {
                        throw error;
                    }

                    this.markFailover(
                        "Primary database unavailable during raw command execution",
                        error,
                    );
                }
            }
        }

        return { ok: 1, skipped: true, source: "vindb" } as T;
    }

    public async intercept({
        model,
        operation,
        args,
        query,
    }: InterceptParams): Promise<unknown> {
        await this.ensureLoaded();

        if (
            !model ||
            !SUPPORTED_OPERATIONS.has(operation as DelegateOperation)
        ) {
            return query(args);
        }

        const delegateOperation = operation as DelegateOperation;
        if (!VINDB_FORCE_LOCAL_ONLY) {
            if (this.failoverActive) {
                await this.recoverIfPrimaryReturns().catch((error) => {
                    this.logPrismaError(
                        "Primary database recovery check failed",
                        error,
                    );
                });
            }

            if (!this.failoverActive) {
                try {
                    const result = await query(args);
                    this.notePrimarySuccess();

                    if (WRITE_OPERATIONS.has(delegateOperation)) {
                        void this.replayWriteToFallbackMirror(
                            model,
                            delegateOperation,
                            args,
                        );
                    }

                    return result;
                } catch (error) {
                    if (!this.isConnectivityError(error)) {
                        throw error;
                    }

                    this.markFailover(
                        `Primary database unavailable during ${model}.${operation}`,
                        error,
                    );
                }
            }
        }

        const tx = this.activeTx.getStore();
        if (tx?.open)
            return this.executeFallback(
                model,
                delegateOperation,
                args,
                tx.context,
            );
        return this.exclusive(() =>
            this.executeFallback(model, delegateOperation, args, {}),
        );
    }

    public async runTransaction<T>(
        executor: (tx: any) => Promise<T>,
        primaryTransaction: (callback: (tx: any) => Promise<T>) => Promise<T>,
    ): Promise<T> {
        await this.ensureLoaded();

        if (!VINDB_FORCE_LOCAL_ONLY) {
            if (this.failoverActive) {
                await this.recoverIfPrimaryReturns().catch((error) => {
                    this.logPrismaError(
                        "Primary database recovery check failed",
                        error,
                    );
                });
            }

            if (!this.failoverActive) {
                try {
                    const result = await primaryTransaction(executor);
                    this.notePrimarySuccess();
                    void this.persistManifest().catch((error) => {
                        this.logPrismaError(
                            "Failed to persist VinDB manifest after transaction",
                            error,
                        );
                    });
                    return result;
                } catch (error) {
                    if (!this.isConnectivityError(error)) {
                        throw error;
                    }

                    this.markFailover(
                        "Primary database unavailable during transaction",
                        error,
                    );
                }
            }
        }

        if (this.activeTx.getStore()?.open)
            throw new Error("Nested VinDB transactions are not supported.");
        return this.exclusive(() => this.runFallbackTransaction(executor));
    }

    public async runTransactionArray(
        items: unknown[],
        primaryTransaction: (items: unknown[]) => Promise<unknown>,
    ) {
        await this.ensureLoaded();

        if (!VINDB_FORCE_LOCAL_ONLY) {
            if (this.failoverActive) {
                await this.recoverIfPrimaryReturns().catch((error) => {
                    this.logPrismaError(
                        "Primary database recovery check failed",
                        error,
                    );
                });
            }

            if (!this.failoverActive) {
                try {
                    const result = await primaryTransaction(items);
                    this.notePrimarySuccess();
                    void this.persistManifest().catch((error) => {
                        this.logPrismaError(
                            "Failed to persist VinDB manifest after transaction",
                            error,
                        );
                    });
                    return result;
                } catch (error) {
                    if (!this.isConnectivityError(error)) {
                        throw error;
                    }

                    this.markFailover(
                        "Primary database unavailable during transaction",
                        error,
                    );
                }
            }
        }

        return Promise.all(items as Promise<unknown>[]);
    }

    private async bootstrapInitialBackup() {
        await this.ensureLoaded();
        if (this.failoverActive || this.journal.length > 0) return;
        const primaryRowsByModel = await this.loadPrimaryRowsForModels(
            this.models.map((model) => model.name),
        );
        await this.synchronizeModelsFromPrimary(primaryRowsByModel);
    }

    private async ensureLoaded() {
        if (this.initialized) return;
        if (this.loadingPromise) {
            await this.loadingPromise;
            return;
        }

        this.loadingPromise = (async () => {
            await fs.mkdir(this.rootDir, { recursive: true });
            await fs.mkdir(this.liveDir, { recursive: true });
            await fs.mkdir(this.snapshotDir, { recursive: true });
            await fs.mkdir(this.backupDir, { recursive: true });

            this.logStorageRootOnce();
            await this.restorePersistedStateIfNeeded();

            const modelsNeedingMigration = new Set<string>();
            if (!VINDB_LAZY_LOAD_MODE) {
                for (const model of this.models) {
                    if (await this.loadModelState(model.name)) {
                        modelsNeedingMigration.add(model.name);
                    }
                }
            }

            let journalNeedsMigration = false;
            if (PRIMARY_SYNC_JOURNAL_ENABLED) {
                try {
                    const parsed = parseVindbFile<VindbJournalPayload>(
                        await fs.readFile(this.journalPath),
                    );
                    const entries = Array.isArray(parsed.payload.entries)
                        ? parsed.payload.entries
                        : [];
                    this.journal = entries.map((entry) =>
                        fromSerializable(entry),
                    ) as JournalEntry[];
                } catch {
                    try {
                        const raw = await fs.readFile(
                            this.getLegacyRootFilePath(JOURNAL_BASENAME),
                            "utf8",
                        );
                        const parsed = JSON.parse(raw) as unknown[];
                        this.journal = Array.isArray(parsed)
                            ? (parsed.map((entry) =>
                                  fromSerializable(entry),
                              ) as JournalEntry[])
                            : [];
                        journalNeedsMigration = true;
                    } catch {
                        this.journal = [];
                    }
                }
            } else {
                this.journal = [];
            }

            let manifestNeedsMigration = false;
            try {
                const parsed = parseVindbFile<VindbManifestPayload>(
                    await fs.readFile(this.manifestPath),
                );
                this.lastSnapshotKey = parsed.payload.lastSnapshotKey ?? "";
                this.failoverActive = Boolean(parsed.payload.failoverActive);
                this.lastPrimarySuccessAt = parsed.payload.lastPrimarySuccessAt
                    ? new Date(parsed.payload.lastPrimarySuccessAt).getTime()
                    : 0;
            } catch {
                try {
                    const raw = await fs.readFile(
                        this.getLegacyLiveFilePath(MANIFEST_BASENAME),
                        "utf8",
                    );
                    const parsed = JSON.parse(raw) as {
                        lastSnapshotKey?: string;
                        failoverActive?: boolean;
                        lastPrimarySuccessAt?: string | null;
                    } | null;
                    this.lastSnapshotKey = parsed?.lastSnapshotKey ?? "";
                    this.failoverActive = Boolean(parsed?.failoverActive);
                    this.lastPrimarySuccessAt = parsed?.lastPrimarySuccessAt
                        ? new Date(parsed.lastPrimarySuccessAt).getTime()
                        : 0;
                    manifestNeedsMigration = true;
                } catch {
                    this.lastSnapshotKey = "";
                }
            }

            if (VINDB_FORCE_LOCAL_ONLY) {
                this.failoverActive = true;
            }

            // Recover any mutations that were only in the write-ahead log
            // when the previous process stopped.
            await this.replayWalIfPresent();

            this.initialized = true;

            if (modelsNeedingMigration.size) {
                await this.persistModels(modelsNeedingMigration);
            }
            if (journalNeedsMigration) {
                await this.persistJournal();
            }
            if (
                manifestNeedsMigration ||
                modelsNeedingMigration.size > 0 ||
                journalNeedsMigration
            ) {
                await this.persistManifest();
            }
        })();

        try {
            await this.loadingPromise;
        } finally {
            this.loadingPromise = null;
        }
    }

    private async loadModelState(modelName: string) {
        if (this.loadedModels.has(modelName)) return false;

        const existing = this.loadingModels.get(modelName);
        if (existing) {
            await existing;
            return false;
        }

        let needsMigration = false;
        const job = (async () => {
            const model = this.getModelMeta(modelName);
            const livePath = this.getLiveModelPath(model.name);
            const legacyPath = this.getLegacyLiveModelPath(model.name);

            // Sharded store takes precedence when enabled and a partition
            // manifest exists; otherwise fall through to the single-file reader
            // (so the first boot after enabling still loads existing data).
            if (VINDB_SHARDED_WRITES) {
                const sharded = await readShardedCollection(
                    this.getLiveModelShardDir(model.name),
                    true,
                );
                if (
                    !sharded &&
                    (await this.pathExists(
                        this.getLiveModelShardDir(model.name),
                    )) &&
                    !(await this.pathExists(this.walPath)) &&
                    !(await this.pathExists(this.walFlushingPath))
                ) {
                    throw new Error(
                        "Missing partition manifest for " + model.name,
                    );
                }
                if (sharded) {
                    if (sharded.manifest.collection !== model.name)
                        throw new Error("Unexpected VinDB collection.");
                    const normalized = this.normalizeLoadedRows(
                        model.name,
                        sharded.records.map((record) =>
                            this.reviveStoredRecord(model.name, record),
                        ),
                    );
                    this.state.set(model.name, normalized.rows);
                    this.shardChecksums.set(model.name, sharded.checksums);
                    this.shardManifests.set(model.name, sharded.manifest);
                    needsMigration = normalized.changed;
                    return;
                }
            }

            if (await this.pathExists(livePath)) {
                try {
                    const parsed = parseVindbFile<VindbCollectionPayload>(
                        await fs.readFile(livePath),
                    );
                    if (
                        parsed.kind !== "collection" ||
                        !Array.isArray(parsed.payload.records)
                    )
                        throw new Error("Invalid collection envelope.");
                    const records = parsed.payload.records;
                    const normalized = this.normalizeLoadedRows(
                        model.name,
                        records.map((record) =>
                            this.reviveStoredRecord(model.name, record),
                        ),
                    );
                    this.state.set(model.name, normalized.rows);
                    needsMigration = normalized.changed;
                    return;
                } catch (error) {
                    throw new Error(
                        `Failed to load VinDB collection ${model.name} from ${livePath}: ${
                            error instanceof Error
                                ? error.message
                                : String(error)
                        }`,
                    );
                }
            }

            if (await this.pathExists(legacyPath)) {
                try {
                    const raw = await fs.readFile(legacyPath, "utf8");
                    const parsed = JSON.parse(raw) as unknown[];
                    const normalized = this.normalizeLoadedRows(
                        model.name,
                        parsed.map((record) =>
                            this.reviveStoredRecord(model.name, record),
                        ),
                    );
                    this.state.set(model.name, normalized.rows);
                    needsMigration = true;
                    return;
                } catch {
                    throw new Error(
                        `Failed to load legacy collection ${model.name}`,
                    );
                }
            }

            this.state.set(model.name, []);
        })()
            .then(() => {
                this.loadedModels.add(modelName);
            })
            .finally(() => {
                this.loadingModels.delete(modelName);
            });

        this.loadingModels.set(modelName, job);
        await job;
        return needsMigration;
    }

    private collectModelDependencies(
        meta: ModelMeta,
        value: unknown,
        output: Set<string>,
    ) {
        if (!isPlainObject(value)) return;

        for (const [key, nested] of Object.entries(value)) {
            if (key === "AND" || key === "OR" || key === "NOT") {
                ensureArray(nested).forEach((entry) =>
                    this.collectModelDependencies(meta, entry, output),
                );
                continue;
            }

            const field = meta.fieldMap.get(key);
            if (!field || field.kind !== "object") continue;

            output.add(field.type);
            const relatedMeta = this.getModelMeta(field.type);
            if (isPlainObject(nested)) {
                this.collectModelDependencies(
                    relatedMeta,
                    nested.where,
                    output,
                );
                this.collectModelDependencies(
                    relatedMeta,
                    nested.select,
                    output,
                );
                this.collectModelDependencies(
                    relatedMeta,
                    nested.include,
                    output,
                );
                this.collectModelDependencies(relatedMeta, nested.some, output);
                this.collectModelDependencies(relatedMeta, nested.none, output);
                this.collectModelDependencies(
                    relatedMeta,
                    nested.every,
                    output,
                );
                this.collectModelDependencies(relatedMeta, nested.is, output);
                this.collectModelDependencies(
                    relatedMeta,
                    nested.isNot,
                    output,
                );
                this.collectModelDependencies(
                    relatedMeta,
                    nested.create,
                    output,
                );
            }
        }
    }

    private async ensureModelsForOperation(meta: ModelMeta, args: AnyRecord) {
        if (!VINDB_LAZY_LOAD_MODE) return;

        const requiredModels = new Set<string>([meta.name]);
        this.collectModelDependencies(meta, args.where, requiredModels);
        this.collectModelDependencies(meta, args.select, requiredModels);
        this.collectModelDependencies(meta, args.include, requiredModels);
        this.collectModelDependencies(meta, args.data, requiredModels);
        this.collectModelDependencies(meta, args.create, requiredModels);
        this.collectModelDependencies(meta, args.update, requiredModels);

        await Promise.all(
            Array.from(requiredModels).map(async (modelName) => {
                if (await this.loadModelState(modelName)) {
                    await this.persistModels([modelName]);
                }
            }),
        );
    }

    private logStorageRootOnce() {
        if (this.loggedStorageRoot) return;
        this.loggedStorageRoot = true;
        this.log(`VinDB storage root: ${this.rootDir}`, "bot");
    }

    private async restorePersistedStateIfNeeded() {
        if (await this.hasExistingLiveState()) {
            return false;
        }

        // A stale snapshot can omit recent data. Recover production data
        // explicitly from a verified copy, never by guessing the newest file.
        if (
            process.env.NODE_ENV === "production" ||
            process.env.VINDB_STRICT_RESTORE === "1"
        ) {
            if (
                (await fs.readdir(this.snapshotDir)).length ||
                (await fs.readdir(this.backupDir)).length
            )
                throw new Error(
                    "Missing live VinDB data. Verify backups before restoring.",
                );
            return false;
        }

        if (
            this.restoreFromLatestSnapshotOnBoot &&
            (await this.restoreFromLatestSnapshotDirectory())
        ) {
            return true;
        }

        if (
            this.restoreFromLatestBackupOnBoot &&
            (await this.restoreFromLatestBackupArchive())
        ) {
            return true;
        }

        if (VINDB_FORCE_LOCAL_ONLY) {
            this.log(
                "VinDB local-only mode found no live state and no restorable snapshot/archive.",
                "bot",
            );
        }

        return false;
    }

    private async hasExistingLiveState() {
        if (
            (await fs.readdir(this.liveDir, { withFileTypes: true })).some(
                (entry) => entry.isDirectory() && this.modelMeta.has(entry.name),
            )
        )
            return true;
        const candidates = [
            this.walPath,
            this.walFlushingPath,
            this.manifestPath,
            this.journalPath,
            ...this.models.flatMap((model) => [
                this.getLiveModelPath(model.name),
                this.getLegacyLiveModelPath(model.name),
            ]),
        ];

        for (const filePath of candidates) {
            if (!(await this.pathExists(filePath))) continue;
            try {
                const stat = await fs.stat(filePath);
                if (stat.isFile() && stat.size > 0) {
                    return true;
                }
            } catch {
                continue;
            }
        }

        return false;
    }

    private async restoreFromLatestSnapshotDirectory() {
        const entries = await this.listLatestPaths(this.snapshotDir, {
            directoryOnly: true,
        });

        for (const entry of entries) {
            const restored = await this.restoreLiveFromSnapshotDirectory(
                entry.fullPath,
                `snapshot ${entry.name}`,
            );
            if (restored) {
                return true;
            }
        }

        return false;
    }

    private async restoreFromLatestBackupArchive() {
        const entries = await this.listLatestPaths(this.backupDir, {
            filePattern: /\.json\.gz$/i,
        });

        for (const entry of entries) {
            try {
                const archiveBytes = await fs.readFile(entry.fullPath);
                const payload = JSON.parse(
                    (await gunzipAsync(archiveBytes)).toString("utf8"),
                ) as VindbBackupArchivePayload;
                const files = Array.isArray(payload.files) ? payload.files : [];
                if (!files.length) {
                    continue;
                }

                const snapshotKey = String(
                    payload.snapshotKey || `restored-${Date.now()}`,
                )
                    .replace(/[^a-z0-9._-]+/gi, "-")
                    .replace(/^-+|-+$/g, "");
                const targetDir = path.join(
                    this.snapshotDir,
                    snapshotKey || `restored-${Date.now()}`,
                );
                await fs.mkdir(targetDir, { recursive: true });

                for (const file of files) {
                    const fileName = String(file?.name ?? "").trim();
                    if (!fileName || typeof file?.content !== "string")
                        continue;
                    await this.writeFileAtomic(
                        path.join(targetDir, path.basename(fileName)),
                        file.content,
                    );
                }

                const restored = await this.restoreLiveFromSnapshotDirectory(
                    targetDir,
                    `backup archive ${entry.name}`,
                );
                if (restored) {
                    return true;
                }
            } catch (error) {
                this.log(
                    `Failed to restore VinDB from backup archive ${entry.name}: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    "error",
                );
            }
        }

        return false;
    }

    private async restoreLiveFromSnapshotDirectory(
        sourceDir: string,
        sourceLabel: string,
    ) {
        const collectionCopies = await Promise.all(
            this.models.map(async (model) => {
                const sourcePath = this.getSnapshotModelPath(
                    sourceDir,
                    model.name,
                );
                if (!(await this.pathExists(sourcePath))) {
                    return null;
                }
                return {
                    sourcePath,
                    targetPath: this.getLiveModelPath(model.name),
                };
            }),
        );

        const availableCollections = collectionCopies.filter(
            (entry): entry is { sourcePath: string; targetPath: string } =>
                Boolean(entry),
        );
        if (!availableCollections.length) {
            return false;
        }

        const manifestSourcePath = path.join(
            sourceDir,
            getVindbFileName(MANIFEST_BASENAME),
        );
        const journalSourcePath = path.join(
            sourceDir,
            getVindbFileName(JOURNAL_BASENAME),
        );

        await fs.mkdir(this.liveDir, { recursive: true });

        for (const entry of availableCollections) {
            const content = await fs.readFile(entry.sourcePath, "utf8");
            await this.writeFileAtomic(entry.targetPath, content);
        }

        if (await this.pathExists(manifestSourcePath)) {
            await this.writeFileAtomic(
                this.manifestPath,
                await fs.readFile(manifestSourcePath, "utf8"),
            );
        }

        if (await this.pathExists(journalSourcePath)) {
            await this.writeFileAtomic(
                this.journalPath,
                await fs.readFile(journalSourcePath, "utf8"),
            );
        }

        this.log(`Restored VinDB live store from ${sourceLabel}.`, "bot");
        return true;
    }

    private async listLatestPaths(
        directoryPath: string,
        options?: {
            directoryOnly?: boolean;
            filePattern?: RegExp;
        },
    ) {
        try {
            const entries = await fs.readdir(directoryPath, {
                withFileTypes: true,
            });
            const candidates = await Promise.all(
                entries
                    .filter((entry) =>
                        options?.directoryOnly
                            ? entry.isDirectory()
                            : entry.isFile() &&
                              (!options?.filePattern ||
                                  options.filePattern.test(entry.name)),
                    )
                    .map(async (entry) => {
                        const fullPath = path.join(directoryPath, entry.name);
                        const stat = await fs.stat(fullPath);
                        return {
                            name: entry.name,
                            fullPath,
                            mtimeMs: stat.mtimeMs,
                        };
                    }),
            );

            return candidates.sort(
                (left, right) => right.mtimeMs - left.mtimeMs,
            );
        } catch {
            return [];
        }
    }

    private async synchronizeAllModelsFromPrimary() {
        await this.ensureLoaded();
        await this.reconcilePrimaryState({ respectBackoff: false });
    }

    private async loadPrimaryRowsForModels(models: Iterable<string>) {
        const primaryRowsByModel = new Map<string, AnyRecord[]>();

        for (const modelName of new Set(models)) {
            const meta = this.getModelMeta(modelName);
            const delegate = (this.primary as AnyRecord)[meta.delegate];
            if (!delegate?.findMany) continue;

            const rows = await delegate.findMany();
            const normalized = this.normalizeLoadedRows(
                modelName,
                (rows as AnyRecord[]).map((row) =>
                    this.cloneStoredRecord(modelName, row),
                ),
            );
            primaryRowsByModel.set(modelName, normalized.rows);
        }

        return primaryRowsByModel;
    }

    private async replayWriteToFallbackMirror(
        modelName: string,
        operation: DelegateOperation,
        args: unknown,
    ) {
        try {
            await this.executeFallback(modelName, operation, args, {});
        } catch (error) {
            this.logPrismaError(
                `Failed to mirror primary write into VinDB after ${modelName}.${operation}`,
                error,
            );
        }
    }

    private async synchronizeModelsFromPrimary(
        primaryRowsByModel: Map<string, AnyRecord[]>,
    ) {
        const dirty = new Set<string>();

        for (const [modelName, rows] of primaryRowsByModel.entries()) {
            const meta = this.getModelMeta(modelName);
            this.state.set(modelName, this.mergeRowsFromPrimary(meta, rows));
            dirty.add(modelName);
        }

        if (dirty.size) {
            await this.persistModels(dirty);
            await this.persistManifest();
        }
    }

    private buildPreMergeSnapshotKey(
        prefix: "premerge-local" | "premerge-primary",
    ) {
        return `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    }

    private async buildCurrentModelRowsSnapshot() {
        await Promise.all(
            this.models.map((model) => this.loadModelState(model.name)),
        );
        return new Map(
            this.models.map((model) => [
                model.name,
                this.getRows(model.name).map((row) =>
                    this.cloneStoredRecord(model.name, row),
                ),
            ]),
        );
    }

    private async capturePreMergeBackups(
        primaryRowsByModel: Map<string, AnyRecord[]>,
    ) {
        const localSnapshotKey =
            this.buildPreMergeSnapshotKey("premerge-local");
        await this.writeSnapshotBundle({
            snapshotKey: localSnapshotKey,
            rowsByModel: await this.exclusive(() =>
                this.buildCurrentModelRowsSnapshot(),
            ),
            journalEntries: [...this.journal],
            updateLastSnapshotKey: false,
        });

        const primarySnapshotKey =
            this.buildPreMergeSnapshotKey("premerge-primary");
        await this.writeSnapshotBundle({
            snapshotKey: primarySnapshotKey,
            rowsByModel: new Map(
                Array.from(
                    primaryRowsByModel.entries(),
                    ([modelName, rows]) => [
                        modelName,
                        rows.map((row) =>
                            this.cloneStoredRecord(modelName, row),
                        ),
                    ],
                ),
            ),
            journalEntries: [],
            failoverActive: false,
            lastPrimarySuccessAt: new Date().toISOString(),
            updateLastSnapshotKey: false,
        });
    }

    private async recoverIfPrimaryReturns() {
        if (VINDB_FORCE_LOCAL_ONLY) return;
        await this.ensureLoaded();
        if (!this.failoverActive && this.journal.length === 0) return;
        await this.reconcilePrimaryState();
    }

    private async pingPrimary() {
        if (VINDB_FORCE_LOCAL_ONLY) {
            this.failoverActive = true;
            return false;
        }
        try {
            await this.primary.$runCommandRaw({ ping: 1 });
            this.notePrimarySuccess();
            return true;
        } catch (error) {
            if (this.isConnectivityError(error)) {
                this.maybeLogHealthError(error);
                return false;
            }

            this.logPrismaError("Primary database health check failed", error);
            return false;
        }
    }

    private maybeLogHealthError(error: unknown) {
        if (this.failoverActive) return;
        const key = "primary-health";
        const now = Date.now();
        const last = this.lastHealthError.get(key) ?? 0;
        if (now - last < 10 * 60_000) return;
        this.lastHealthError.set(key, now);
        this.logPrismaError("Primary database is still unreachable", error, {
            type: "error",
            throttleMs: 10 * 60_000,
        });
    }

    private markFailover(context: string, error: unknown) {
        this.failoverActive = true;
        this.notePrimaryRecoveryFailure();
        this.logPrismaError(context, error, { throttleMs: 5 * 60_000 });
        void this.persistManifest();
    }

    private notePrimarySuccess() {
        this.lastPrimarySuccessAt = Date.now();
        this.nextPrimaryRecoveryProbeAt = 0;
        this.primaryRecoveryBackoffMs = HEALTHCHECK_MS;
    }

    private notePrimaryRecoveryFailure() {
        const now = Date.now();
        const delayMs = Math.max(this.primaryRecoveryBackoffMs, HEALTHCHECK_MS);
        this.nextPrimaryRecoveryProbeAt = now + delayMs;
        this.primaryRecoveryBackoffMs = Math.min(
            delayMs * 2,
            MAX_HEALTHCHECK_BACKOFF_MS,
        );
    }

    private shouldProbePrimaryRecovery() {
        return Date.now() >= this.nextPrimaryRecoveryProbeAt;
    }

    private async reconcilePrimaryState(options?: {
        respectBackoff?: boolean;
    }) {
        if (VINDB_FORCE_LOCAL_ONLY) {
            this.failoverActive = true;
            return false;
        }
        if (
            options?.respectBackoff !== false &&
            !this.shouldProbePrimaryRecovery()
        ) {
            return false;
        }

        const wasFailoverActive = this.failoverActive;

        try {
            if (!(await this.pingPrimary())) {
                this.failoverActive = true;
                this.notePrimaryRecoveryFailure();
                return false;
            }

            if (this.journal.length > 0) {
                await this.replayJournal();
                if (this.failoverActive) {
                    return false;
                }
            }

            const primaryRowsByModel = await this.loadPrimaryRowsForModels(
                this.models.map((model) => model.name),
            );
            await this.capturePreMergeBackups(primaryRowsByModel);
            await this.synchronizeModelsFromPrimary(primaryRowsByModel);
            this.failoverActive = false;
            this.notePrimarySuccess();
            await this.writeDailySnapshotIfNeeded();

            if (wasFailoverActive) {
                this.log(
                    "VinDB synchronized with external database primary.",
                    "bot",
                );
            }

            return true;
        } catch (error) {
            if (this.isConnectivityError(error)) {
                this.markFailover(
                    "Primary database unavailable during scheduled reconciliation",
                    error,
                );
                return false;
            }

            this.logPrismaError("Scheduled reconciliation failed", error);
            return false;
        }
    }

    private async replayJournal() {
        const pending = [...this.journal];

        for (const entry of pending) {
            try {
                const meta = this.getModelMeta(entry.model);
                const delegate = (this.primary as AnyRecord)[meta.delegate];
                if (!delegate?.[entry.operation]) {
                    throw new Error(
                        `Primary Prisma delegate does not support ${entry.model}.${entry.operation}`,
                    );
                }

                await delegate[entry.operation](fromSerializable(entry.args));
                this.journal = this.journal.filter(
                    (item) => item.id !== entry.id,
                );
                await this.persistJournal();
            } catch (error) {
                if (this.isConnectivityError(error)) {
                    this.markFailover(
                        "Primary database failed while replaying fallback journal",
                        error,
                    );
                    return;
                }

                this.logPrismaError(
                    `Fallback journal replay failed for ${entry.model}.${entry.operation}`,
                    error,
                );
                return;
            }
        }
    }

    private async runFallbackTransaction<T>(
        executor: (tx: any) => Promise<T>,
    ): Promise<T> {
        const transactionId = crypto.randomUUID();
        const stagedJournal: JournalEntry[] = [];
        const dirtyModels = new Set<string>();
        const modelSnapshots = new Map<string, AnyRecord[]>();
        const recordSnapshots = new Map<AnyRecord, AnyRecord>();
        const touchedModels = new Set<string>();
        const stagedWal: WalEntry[] = [];

        const context: MutationContext = {
            transactionId,
            stagedJournal,
            dirtyModels,
            modelSnapshots,
            recordSnapshots,
            touchedModels,
            stagedWal,
        };
        const scope = { context, open: true };
        try {
            const result = await this.activeTx.run(scope, () =>
                executor(this.createTransactionClient(context)),
            );
            scope.open = false;
            if (PRIMARY_SYNC_JOURNAL_ENABLED && stagedJournal.length > 0) {
                stagedJournal.forEach((entry) => this.journal.push(entry));
                await this.persistJournal();
            }
            if (VINDB_WRITE_BEHIND_ENABLED) {
                if (stagedWal.length) {
                    await this.appendWal(stagedWal);
                }
                for (const model of dirtyModels) {
                    this.schedulePersist(model);
                }
            } else {
                await this.persistModels(dirtyModels);
                await this.persistManifest();
            }
            return result;
        } catch (error) {
            scope.open = false;
            // Membership first (restores the pre-transaction row arrays),
            // then in-place field patches on surviving records.
            for (const [model, rows] of modelSnapshots.entries()) {
                this.state.set(model, rows);
            }
            for (const [record, snapshot] of recordSnapshots.entries()) {
                this.restoreRecord(record, snapshot);
            }
            // Restored records may be keyed differently in the unique
            // indexes; drop the affected indexes and let them rebuild lazily.
            for (const model of touchedModels) {
                this.uniqueIndexes.delete(model);
            }
            for (const model of dirtyModels) {
                this.uniqueIndexes.delete(model);
            }
            throw error;
        }
    }

    // First-touch snapshot of a model's row ARRAY (membership only) inside a
    // transaction; cheap slice, no per-record cloning.
    private snapshotModelForTx(context: MutationContext, modelName: string) {
        context.touchedModels?.add(modelName);
        if (!context.modelSnapshots || context.modelSnapshots.has(modelName)) {
            return;
        }
        context.modelSnapshots.set(modelName, [...this.getRows(modelName)]);
    }

    // First-touch snapshot of an individual record's fields inside a
    // transaction. Accepts an existing clone so update/upsert can reuse the
    // snapshot they already made for their own error handling.
    private snapshotRecordForTx(
        context: MutationContext,
        modelName: string,
        record: AnyRecord,
        existingClone?: AnyRecord,
    ) {
        context.touchedModels?.add(modelName);
        if (!context.recordSnapshots || context.recordSnapshots.has(record)) {
            return;
        }
        context.recordSnapshots.set(
            record,
            existingClone ?? this.cloneStoredRecord(modelName, record),
        );
    }

    private createTransactionClient(context: MutationContext) {
        return new Proxy(
            {},
            {
                get: (_target, property) => {
                    if (typeof property !== "string") return undefined;

                    if (property === "$transaction") {
                        return async () => {
                            throw new Error(
                                "Nested VinDB transactions are not supported.",
                            );
                        };
                    }

                    const model = this.models.find(
                        (entry) => entry.delegate === property,
                    );
                    if (!model) return undefined;

                    return new Proxy(
                        {},
                        {
                            get: (_delegateTarget, operation) => {
                                if (typeof operation !== "string")
                                    return undefined;
                                return async (args: unknown) => {
                                    const scope = this.activeTx.getStore();
                                    if (
                                        !scope?.open ||
                                        scope.context !== context
                                    )
                                        throw new Error(
                                            "Expired VinDB transaction.",
                                        );
                                    return this.executeFallback(
                                        model.name,
                                        operation as DelegateOperation,
                                        args,
                                        context,
                                    );
                                };
                            },
                        },
                    );
                },
            },
        );
    }

    private async executeFallback(
        modelName: string,
        operation: DelegateOperation,
        args: unknown,
        context: MutationContext,
    ) {
        if (!SUPPORTED_OPERATIONS.has(operation)) {
            throw new Error(
                `VinDB primary database does not support ${modelName}.${operation}`,
            );
        }

        const meta = this.getModelMeta(modelName);
        const options = (args ?? {}) as AnyRecord;
        await this.ensureModelsForOperation(meta, options);

        switch (operation) {
            case "findUnique":
                return this.findUnique(meta, options);
            case "findUniqueOrThrow": {
                const record = this.findUnique(meta, options);
                if (!record) {
                    throw new Error(`${modelName} record not found.`);
                }
                return record;
            }
            case "findFirst":
                return this.findFirst(meta, options);
            case "findFirstOrThrow": {
                const record = this.findFirst(meta, options);
                if (!record) {
                    throw new Error(`${modelName} record not found.`);
                }
                return record;
            }
            case "findMany":
                return this.findMany(meta, options);
            case "count":
                return this.count(meta, options);
            case "aggregate":
                return this.aggregate(meta, options);
            case "create":
                return this.create(meta, options, context);
            case "createMany":
                return this.createMany(meta, options, context);
            case "update":
                return this.update(meta, options, context);
            case "updateMany":
                return this.updateMany(meta, options, context);
            case "upsert":
                return this.upsert(meta, options, context);
            case "delete":
                return this.delete(meta, options, context);
            case "deleteMany":
                return this.deleteMany(meta, options, context);
            default:
                throw new Error(
                    `Unsupported fallback operation: ${modelName}.${operation}`,
                );
        }
    }

    private findUnique(meta: ModelMeta, args: AnyRecord) {
        const record = this.findUniqueRecord(meta, args.where);
        return record ? this.projectRecord(meta, record, args) : null;
    }

    private findFirst(meta: ModelMeta, args: AnyRecord) {
        // Only the first row is returned; cap take so queryRaw never
        // materializes (or later clones) more than one match.
        const rows = this.queryRaw(
            meta,
            typeof args.take === "number" ? args : { ...args, take: 1 },
        );
        const first = rows[0];
        return first ? this.projectRecord(meta, first, args) : null;
    }

    private findMany(meta: ModelMeta, args: AnyRecord) {
        return this.queryRaw(meta, args).map((row) =>
            this.projectRecord(meta, row, args),
        );
    }

    private count(meta: ModelMeta, args: AnyRecord) {
        return this.queryRaw(meta, args).length;
    }

    private aggregate(meta: ModelMeta, args: AnyRecord) {
        const rows = this.queryRaw(meta, args);
        const result: AnyRecord = {};

        if (args._count) {
            if (args._count === true || args._count._all) {
                result._count = { _all: rows.length };
            } else {
                result._count = Object.fromEntries(
                    Object.keys(args._count).map((field) => [
                        field,
                        rows.reduce(
                            (count, row) =>
                                row[field] != null ? count + 1 : count,
                            0,
                        ),
                    ]),
                );
            }
        }

        if (args._avg) {
            const averages: AnyRecord = {};
            for (const field of Object.keys(args._avg)) {
                const values = rows
                    .map((row) => row[field])
                    .filter((value) => typeof value === "number");
                averages[field] = values.length
                    ? values.reduce((sum, value) => sum + value, 0) /
                      values.length
                    : null;
            }
            result._avg = averages;
        }

        return result;
    }

    private async create(
        meta: ModelMeta,
        args: AnyRecord,
        context: MutationContext,
    ) {
        const data = this.mergeWhereIntoCreateData(meta, {}, args.data ?? {});
        const record = this.instantiateRecord(meta, data);
        this.assertUniqueConstraints(meta, record);
        this.snapshotModelForTx(context, meta.name);
        this.getRows(meta.name).push(record);
        this.indexRow(meta, record);

        try {
            await this.applyNestedCreates(meta, record, data, context);
            this.touchUpdatedAt(meta, record, true);
            this.markRowDirty(meta, record);
            await this.finalizeMutation(
                meta.name,
                "create",
                { data },
                context,
                this.buildRowWalEntries(meta, record),
            );
        } catch (error) {
            const rows = this.getRows(meta.name);
            const index = rows.indexOf(record);
            if (index !== -1) {
                rows.splice(index, 1);
            }
            this.unindexRow(meta, record);
            throw error;
        }

        return this.projectRecord(meta, record, args);
    }

    private async createMany(
        meta: ModelMeta,
        args: AnyRecord,
        context: MutationContext,
    ) {
        const rows = ensureArray(args.data);
        let count = 0;
        const createdRecords: AnyRecord[] = [];
        this.snapshotModelForTx(context, meta.name);

        try {
            for (const row of rows) {
                const data = this.mergeWhereIntoCreateData(meta, {}, row ?? {});
                const record = this.instantiateRecord(meta, data);
                this.assertUniqueConstraints(meta, record);
                this.getRows(meta.name).push(record);
                this.indexRow(meta, record);
                createdRecords.push(record);
                await this.applyNestedCreates(meta, record, data, context);
                this.touchUpdatedAt(meta, record, true);
                this.markRowDirty(meta, record);
                count += 1;
            }
        } catch (error) {
            const targetRows = this.getRows(meta.name);
            for (const record of createdRecords) {
                const index = targetRows.indexOf(record);
                if (index !== -1) {
                    targetRows.splice(index, 1);
                }
                this.unindexRow(meta, record);
            }
            throw error;
        }

        await this.finalizeMutation(
            meta.name,
            "createMany",
            { data: rows },
            context,
            createdRecords.flatMap((record) =>
                this.buildRowWalEntries(meta, record),
            ),
        );
        return { count };
    }

    private async update(
        meta: ModelMeta,
        args: AnyRecord,
        context: MutationContext,
    ) {
        const record = this.findUniqueRecord(meta, args.where);
        if (!record) {
            throw new Error(`${meta.name} record not found for update.`);
        }

        const snapshot = this.cloneStoredRecord(meta.name, record);
        this.snapshotRecordForTx(context, meta.name, record, snapshot);

        try {
            this.applyDataPatch(meta, record, args.data ?? {});
            this.assertUniqueConstraints(meta, record, record);
            // Re-key synchronously (before any await) so concurrent
            // operations never observe index entries for pre-patch values.
            this.reindexRow(meta, record, snapshot);
            await this.applyNestedCreates(
                meta,
                record,
                args.data ?? {},
                context,
            );
            this.touchUpdatedAt(meta, record);
            this.markRowDirty(meta, record);
            this.markRowDirty(meta, snapshot);
            await this.finalizeMutation(
                meta.name,
                "update",
                args,
                context,
                this.buildRowWalEntries(meta, record, snapshot),
            );
        } catch (error) {
            this.unindexRow(meta, record);
            this.restoreRecord(record, snapshot);
            this.indexRow(meta, record);
            throw error;
        }

        return this.projectRecord(meta, record, args);
    }

    private async updateMany(
        meta: ModelMeta,
        args: AnyRecord,
        context: MutationContext,
    ) {
        const rows = this.getRows(meta.name).filter((row) =>
            this.matchesWhere(meta, row, args.where),
        );
        const snapshots = rows.map((row) =>
            this.cloneStoredRecord(meta.name, row),
        );
        rows.forEach((row, index) => {
            this.snapshotRecordForTx(context, meta.name, row, snapshots[index]);
        });

        try {
            for (const [index, row] of rows.entries()) {
                this.applyDataPatch(meta, row, args.data ?? {});
                this.assertUniqueConstraints(meta, row, row);
                this.reindexRow(meta, row, snapshots[index]!);
                await this.applyNestedCreates(
                    meta,
                    row,
                    args.data ?? {},
                    context,
                );
                this.touchUpdatedAt(meta, row);
                this.markRowDirty(meta, row);
                this.markRowDirty(meta, snapshots[index]!);
            }
        } catch (error) {
            rows.forEach((row, index) => {
                this.unindexRow(meta, row);
                this.restoreRecord(row, snapshots[index]!);
                this.indexRow(meta, row);
            });
            throw error;
        }

        await this.finalizeMutation(
            meta.name,
            "updateMany",
            args,
            context,
            rows.flatMap((row, index) =>
                this.buildRowWalEntries(meta, row, snapshots[index]),
            ),
        );
        return { count: rows.length };
    }

    private async upsert(
        meta: ModelMeta,
        args: AnyRecord,
        context: MutationContext,
    ) {
        const record = this.findUniqueRecord(meta, args.where);
        if (record) {
            const snapshot = this.cloneStoredRecord(meta.name, record);
            this.snapshotRecordForTx(context, meta.name, record, snapshot);

            try {
                this.applyDataPatch(meta, record, args.update ?? {});
                this.assertUniqueConstraints(meta, record, record);
                this.reindexRow(meta, record, snapshot);
                await this.applyNestedCreates(
                    meta,
                    record,
                    args.update ?? {},
                    context,
                );
                this.touchUpdatedAt(meta, record);
                this.markRowDirty(meta, record);
                this.markRowDirty(meta, snapshot);
                await this.finalizeMutation(
                    meta.name,
                    "upsert",
                    args,
                    context,
                    this.buildRowWalEntries(meta, record, snapshot),
                );
            } catch (error) {
                this.unindexRow(meta, record);
                this.restoreRecord(record, snapshot);
                this.indexRow(meta, record);
                throw error;
            }
            return this.projectRecord(meta, record, args);
        }

        const createData = this.mergeWhereIntoCreateData(
            meta,
            args.where,
            args.create ?? {},
        );
        const created = this.instantiateRecord(meta, createData);
        this.assertUniqueConstraints(meta, created);
        this.snapshotModelForTx(context, meta.name);
        this.getRows(meta.name).push(created);
        this.indexRow(meta, created);

        try {
            await this.applyNestedCreates(meta, created, createData, context);
            this.touchUpdatedAt(meta, created, true);
            this.markRowDirty(meta, created);
            await this.finalizeMutation(
                meta.name,
                "upsert",
                args,
                context,
                this.buildRowWalEntries(meta, created),
            );
        } catch (error) {
            const rows = this.getRows(meta.name);
            const index = rows.indexOf(created);
            if (index !== -1) {
                rows.splice(index, 1);
            }
            this.unindexRow(meta, created);
            throw error;
        }
        return this.projectRecord(meta, created, args);
    }

    private async delete(
        meta: ModelMeta,
        args: AnyRecord,
        context: MutationContext,
    ) {
        const rows = this.getRows(meta.name);
        const target = this.findUniqueRecord(meta, args.where);
        const index = target ? rows.indexOf(target) : -1;
        if (index === -1) {
            throw new Error(`${meta.name} record not found for delete.`);
        }

        this.snapshotModelForTx(context, meta.name);
        const [removed] = rows.splice(index, 1);
        this.unindexRow(meta, removed!);
        this.markRowDirty(meta, removed!);
        await this.finalizeMutation(meta.name, "delete", args, context, [
            this.buildDeleteWalEntry(meta, removed!),
        ]);
        return this.projectRecord(meta, removed, args);
    }

    private async deleteMany(
        meta: ModelMeta,
        args: AnyRecord,
        context: MutationContext,
    ) {
        const rows = this.getRows(meta.name);
        const keep: AnyRecord[] = [];
        const removed: AnyRecord[] = [];
        for (const row of rows) {
            if (this.matchesWhere(meta, row, args.where)) {
                removed.push(row);
            } else {
                keep.push(row);
            }
        }
        const count = removed.length;
        this.snapshotModelForTx(context, meta.name);
        this.state.set(meta.name, keep);
        for (const row of removed) {
            this.markRowDirty(meta, row);
        }
        await this.finalizeMutation(
            meta.name,
            "deleteMany",
            args,
            context,
            removed.map((row) => this.buildDeleteWalEntry(meta, row)),
        );
        return { count };
    }

    private async finalizeMutation(
        modelName: string,
        operation: DelegateOperation,
        args: unknown,
        context: MutationContext,
        walEntries?: WalEntry[],
    ) {
        if (PRIMARY_SYNC_JOURNAL_ENABLED) {
            const entry: JournalEntry = {
                id: crypto.randomUUID(),
                createdAt: new Date().toISOString(),
                model: modelName,
                operation,
                args: toSerializable(args),
                transactionId: context.transactionId,
            };

            if (context.stagedJournal) {
                context.stagedJournal.push(entry);
            } else {
                this.journal.push(entry);
                await this.persistJournal();
            }
        }

        if (context.dirtyModels) {
            context.dirtyModels.add(modelName);
            if (walEntries?.length && context.stagedWal) {
                context.stagedWal.push(...walEntries);
            }
            return;
        }

        if (VINDB_WRITE_BEHIND_ENABLED) {
            // Durability now, collection rewrite later: the WAL append is a
            // tiny sequential write, the (expensive) file rewrite coalesces
            // into one background flush per window.
            if (walEntries?.length) {
                await this.appendWal(walEntries);
            }
            this.schedulePersist(modelName);
            return;
        }

        await this.persistModels([modelName]);
        await this.persistManifest();
    }

    // Returns LIVE row references, callers must never hand these out or
    // mutate them. Every row that escapes the engine goes through
    // projectRecord, which makes the single defensive copy. Cloning here
    // (before skip/take) made every query pay a deep copy of the full match
    // set: count() cloned thousands of rows just to read .length.
    private queryRaw(meta: ModelMeta, args: AnyRecord) {
        const seededRows = Array.isArray(args.__seedRecords)
            ? args.__seedRecords
            : (this.uniqueSeedRows(meta, args.where) ??
              this.getRows(meta.name));

        let rows = seededRows.filter((row) =>
            this.matchesWhere(meta, row, args.where),
        );

        if (args.distinct) {
            rows = this.applyDistinct(rows, ensureArray(args.distinct));
        }

        if (args.orderBy) {
            rows = this.applyOrderBy(rows, args.orderBy);
        }

        if (args.cursor) {
            const cursorIndex = rows.findIndex((row) =>
                this.matchesUniqueWhere(meta, row, args.cursor),
            );
            if (cursorIndex >= 0) {
                rows = rows.slice(cursorIndex + (args.skip ?? 0));
            }
        } else if (args.skip) {
            rows = rows.slice(args.skip);
        }

        if (typeof args.take === "number") {
            rows = rows.slice(0, args.take);
        }

        return rows;
    }

    private projectRecord(meta: ModelMeta, record: AnyRecord, args: AnyRecord) {
        const select = args.select as AnyRecord | undefined;
        const include = args.include as AnyRecord | undefined;

        let result: AnyRecord;
        if (select) {
            result = {};
            for (const [fieldName, selection] of Object.entries(select)) {
                if (!selection) continue;
                const field = meta.fieldMap.get(fieldName);
                if (!field) continue;
                if (field.kind === "object") {
                    result[fieldName] = this.resolveRelationSelection(
                        meta,
                        record,
                        field,
                        selection,
                    );
                } else {
                    result[fieldName] = cloneValue(record[fieldName]);
                }
            }
            return result;
        }

        result = Object.fromEntries(
            meta.storedFields.map((field) => [
                field.name,
                cloneValue(record[field.name]),
            ]),
        );

        if (!include) {
            return result;
        }

        for (const [fieldName, selection] of Object.entries(include)) {
            if (!selection) continue;
            const field = meta.fieldMap.get(fieldName);
            if (!field || field.kind !== "object") continue;
            result[fieldName] = this.resolveRelationSelection(
                meta,
                record,
                field,
                selection,
            );
        }

        return result;
    }

    private resolveRelationSelection(
        meta: ModelMeta,
        record: AnyRecord,
        field: ModelField,
        selection: unknown,
    ) {
        const related = this.resolveRelatedRecords(meta, record, field);
        const relationArgs =
            selection === true ? {} : ((selection ?? {}) as AnyRecord);
        const relatedMeta = this.getModelMeta(field.type);

        if (field.isList) {
            return this.queryRaw(relatedMeta, {
                ...relationArgs,
                where: relationArgs.where,
                __seedRecords: related,
            }).map((row) => this.projectRecord(relatedMeta, row, relationArgs));
        }

        const candidate = related[0];
        if (!candidate) return null;

        if (
            relationArgs.where &&
            !this.matchesWhere(relatedMeta, candidate, relationArgs.where)
        ) {
            return null;
        }

        return this.projectRecord(relatedMeta, candidate, relationArgs);
    }

    private resolveRelatedRecords(
        meta: ModelMeta,
        record: AnyRecord,
        field: ModelField,
    ) {
        const relatedMeta = this.getModelMeta(field.type);

        // Live references: related rows only escape through projectRecord
        // (via resolveRelationSelection), which performs the defensive copy.
        if ((field.relationFromFields?.length ?? 0) > 0) {
            return this.getRows(relatedMeta.name).filter((candidate) =>
                (field.relationFromFields ?? []).every((fromField, index) => {
                    const toField = field.relationToFields?.[index];
                    return equalsValue(
                        record[fromField],
                        candidate[toField ?? ""],
                    );
                }),
            );
        }

        const inverse = this.getInverseRelationField(field);
        if (!inverse || !(inverse.relationFromFields?.length ?? 0)) {
            return [];
        }

        return this.getRows(relatedMeta.name).filter((candidate) =>
            (inverse.relationFromFields ?? []).every((fromField, index) => {
                const toField = inverse.relationToFields?.[index];
                return equalsValue(candidate[fromField], record[toField ?? ""]);
            }),
        );
    }

    private matchesWhere(
        meta: ModelMeta,
        record: AnyRecord,
        where: unknown,
    ): boolean {
        if (!where || !isPlainObject(where)) return true;

        for (const [key, value] of Object.entries(where)) {
            if (key === "AND") {
                const conditions = ensureArray(value);
                if (
                    !conditions.every((entry) =>
                        this.matchesWhere(meta, record, entry),
                    )
                ) {
                    return false;
                }
                continue;
            }

            if (key === "OR") {
                const conditions = ensureArray(value);
                if (
                    !conditions.some((entry) =>
                        this.matchesWhere(meta, record, entry),
                    )
                ) {
                    return false;
                }
                continue;
            }

            if (key === "NOT") {
                const conditions = ensureArray(value);
                if (
                    conditions.some((entry) =>
                        this.matchesWhere(meta, record, entry),
                    )
                ) {
                    return false;
                }
                continue;
            }

            const field = meta.fieldMap.get(key);
            if (!field) {
                if (!this.matchesCompositeWhere(record, key, value)) {
                    return false;
                }
                continue;
            }

            if (field.kind === "object") {
                if (!this.matchesRelationWhere(meta, record, field, value)) {
                    return false;
                }
                continue;
            }

            if (!this.matchesScalarWhere(record[field.name], value)) {
                return false;
            }
        }

        return true;
    }

    private matchesRelationWhere(
        meta: ModelMeta,
        record: AnyRecord,
        field: ModelField,
        condition: unknown,
    ) {
        const relatedMeta = this.getModelMeta(field.type);
        const related = this.resolveRelatedRecords(meta, record, field);

        if (field.isList) {
            const filter = isPlainObject(condition) ? condition : {};
            if ("some" in filter) {
                return related.some((entry) =>
                    this.matchesWhere(relatedMeta, entry, filter.some),
                );
            }
            if ("none" in filter) {
                return related.every(
                    (entry) =>
                        !this.matchesWhere(relatedMeta, entry, filter.none),
                );
            }
            if ("every" in filter) {
                return related.every((entry) =>
                    this.matchesWhere(relatedMeta, entry, filter.every),
                );
            }

            return related.some((entry) =>
                this.matchesWhere(relatedMeta, entry, condition),
            );
        }

        const candidate = related[0] ?? null;
        if (condition == null) return candidate == null;

        if (isPlainObject(condition)) {
            if ("is" in condition) {
                return (
                    candidate != null &&
                    this.matchesWhere(relatedMeta, candidate, condition.is)
                );
            }
            if ("isNot" in condition) {
                return candidate == null
                    ? true
                    : !this.matchesWhere(
                          relatedMeta,
                          candidate,
                          condition.isNot,
                      );
            }
        }

        return (
            candidate != null &&
            this.matchesWhere(relatedMeta, candidate, condition)
        );
    }

    private matchesScalarWhere(value: unknown, condition: unknown): boolean {
        if (!isPlainObject(condition)) {
            return equalsValue(value, condition);
        }

        const modeInsensitive = condition.mode === "insensitive";

        for (const [operator, expected] of Object.entries(condition)) {
            if (operator === "mode") continue;

            switch (operator) {
                case "isSet":
                    // Mongo: null is present; an omitted scalar is not.
                    if ((value !== undefined) !== expected) return false;
                    break;
                case "equals":
                    if (!equalsValue(value, expected)) return false;
                    break;
                case "in":
                    if (
                        !ensureArray(expected).some((entry) =>
                            equalsValue(value, entry),
                        )
                    ) {
                        return false;
                    }
                    break;
                case "notIn":
                    if (
                        ensureArray(expected).some((entry) =>
                            equalsValue(value, entry),
                        )
                    ) {
                        return false;
                    }
                    break;
                case "not":
                    if (this.matchesScalarWhere(value, expected)) return false;
                    break;
                case "contains": {
                    const haystack = value == null ? "" : String(value);
                    const needle = expected == null ? "" : String(expected);
                    const a = modeInsensitive
                        ? haystack.toLowerCase()
                        : haystack;
                    const b = modeInsensitive ? needle.toLowerCase() : needle;
                    if (!a.includes(b)) return false;
                    break;
                }
                case "startsWith": {
                    const haystack = value == null ? "" : String(value);
                    const needle = expected == null ? "" : String(expected);
                    const a = modeInsensitive
                        ? haystack.toLowerCase()
                        : haystack;
                    const b = modeInsensitive ? needle.toLowerCase() : needle;
                    if (!a.startsWith(b)) return false;
                    break;
                }
                case "endsWith": {
                    const haystack = value == null ? "" : String(value);
                    const needle = expected == null ? "" : String(expected);
                    const a = modeInsensitive
                        ? haystack.toLowerCase()
                        : haystack;
                    const b = modeInsensitive ? needle.toLowerCase() : needle;
                    if (!a.endsWith(b)) return false;
                    break;
                }
                case "has":
                    if (
                        !Array.isArray(value) ||
                        !value.some((entry) => equalsValue(entry, expected))
                    ) {
                        return false;
                    }
                    break;
                case "hasSome":
                    if (
                        !Array.isArray(value) ||
                        !ensureArray(expected).some((entry) =>
                            value.some((candidate) =>
                                equalsValue(candidate, entry),
                            ),
                        )
                    ) {
                        return false;
                    }
                    break;
                case "hasEvery":
                    if (
                        !Array.isArray(value) ||
                        !ensureArray(expected).every((entry) =>
                            value.some((candidate) =>
                                equalsValue(candidate, entry),
                            ),
                        )
                    ) {
                        return false;
                    }
                    break;
                case "gt":
                    if (
                        !(
                            compareValues(
                                normalizeDateValue(value),
                                normalizeDateValue(expected),
                            ) > 0
                        )
                    ) {
                        return false;
                    }
                    break;
                case "gte":
                    if (
                        !(
                            compareValues(
                                normalizeDateValue(value),
                                normalizeDateValue(expected),
                            ) >= 0
                        )
                    ) {
                        return false;
                    }
                    break;
                case "lt":
                    if (
                        !(
                            compareValues(
                                normalizeDateValue(value),
                                normalizeDateValue(expected),
                            ) < 0
                        )
                    ) {
                        return false;
                    }
                    break;
                case "lte":
                    if (
                        !(
                            compareValues(
                                normalizeDateValue(value),
                                normalizeDateValue(expected),
                            ) <= 0
                        )
                    ) {
                        return false;
                    }
                    break;
                default:
                    if (!equalsValue(value, condition)) return false;
                    break;
            }
        }

        return true;
    }

    private applyDistinct(rows: AnyRecord[], fields: string[]) {
        const seen = new Set<string>();
        return rows.filter((row) => {
            const key = fields
                .map((field) => serializeComparable(row[field]))
                .join("|");
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    private applyOrderBy(rows: AnyRecord[], orderBy: unknown) {
        const clauses = ensureArray(orderBy).filter(isPlainObject);
        if (!clauses.length) return rows;

        const sorted = [...rows];
        sorted.sort((left, right) => {
            for (const clause of clauses) {
                const [[field, direction]] = Object.entries(clause);
                const comparison = compareValues(left[field], right[field]);
                if (comparison === 0) continue;
                return direction === "desc" ? -comparison : comparison;
            }
            return 0;
        });
        return sorted;
    }

    private instantiateRecord(meta: ModelMeta, input: AnyRecord) {
        const record: AnyRecord = {};

        for (const field of meta.storedFields) {
            if (field.name in input) {
                record[field.name] = this.normalizeStoredFieldValue(
                    field,
                    input[field.name],
                );
                continue;
            }

            if (field.hasDefaultValue) {
                record[field.name] = this.resolveDefaultValue(field.default);
                continue;
            }

            if (field.isUpdatedAt) {
                record[field.name] = new Date();
                continue;
            }

            if (field.isList) {
                record[field.name] = [];
                continue;
            }

            if (!field.isRequired) {
                record[field.name] = null;
            }
        }

        for (const fieldName of meta.updatedAtFields) {
            record[fieldName] = new Date();
        }

        return record;
    }

    private applyDataPatch(
        meta: ModelMeta,
        record: AnyRecord,
        data: AnyRecord,
    ) {
        for (const [fieldName, incoming] of Object.entries(data)) {
            const field = meta.fieldMap.get(fieldName);
            if (!field || field.kind === "object" || incoming === undefined) {
                continue;
            }

            if (isPlainObject(incoming)) {
                if ("set" in incoming) {
                    record[fieldName] = this.normalizeStoredFieldValue(
                        field,
                        incoming.set,
                    );
                    continue;
                }
                if ("increment" in incoming) {
                    record[fieldName] =
                        Number(record[fieldName] ?? 0) +
                        Number(incoming.increment ?? 0);
                    continue;
                }
                if ("decrement" in incoming) {
                    record[fieldName] =
                        Number(record[fieldName] ?? 0) -
                        Number(incoming.decrement ?? 0);
                    continue;
                }
                if ("multiply" in incoming) {
                    record[fieldName] =
                        Number(record[fieldName] ?? 0) *
                        Number(incoming.multiply ?? 1);
                    continue;
                }
                if ("divide" in incoming) {
                    record[fieldName] =
                        Number(record[fieldName] ?? 0) /
                        Number(incoming.divide ?? 1);
                    continue;
                }
                if ("push" in incoming) {
                    const current = Array.isArray(record[fieldName])
                        ? record[fieldName]
                        : [];
                    record[fieldName] = current.concat(
                        cloneValue(incoming.push),
                    );
                    continue;
                }
            }

            record[fieldName] = this.normalizeStoredFieldValue(field, incoming);
        }
    }

    private async applyNestedCreates(
        meta: ModelMeta,
        parentRecord: AnyRecord,
        input: AnyRecord,
        context: MutationContext,
    ) {
        for (const field of meta.relationFields) {
            const nested = input[field.name];
            if (!isPlainObject(nested) || !("create" in nested)) continue;

            const createEntries = ensureArray((nested as AnyRecord).create);
            const inverse = this.getInverseRelationField(field);

            if (!inverse || !(inverse.relationFromFields?.length ?? 0)) {
                throw new Error(
                    `Fallback nested create for ${meta.name}.${field.name} requires an inverse relation field.`,
                );
            }

            for (const entry of createEntries) {
                const childInput = cloneValue(entry ?? {});
                for (const [index, fromField] of (
                    inverse.relationFromFields ?? []
                ).entries()) {
                    const toField = inverse.relationToFields?.[index];
                    childInput[fromField] = parentRecord[toField ?? ""];
                }

                await this.create(
                    this.getModelMeta(field.type),
                    { data: childInput },
                    context,
                );
            }
        }
    }

    private normalizeStoredFieldValue(field: ModelField, value: unknown) {
        if (value == null) return value;
        if (field.type === "DateTime") return normalizeDateValue(value);
        return cloneValue(value);
    }

    private resolveDefaultValue(definition: unknown) {
        if (Array.isArray(definition)) return cloneValue(definition);
        if (!isPlainObject(definition)) return cloneValue(definition);

        switch (definition.name) {
            case "now":
                return new Date();
            case "cuid":
                return cuid();
            case "uuid":
                return crypto.randomUUID();
            case "auto":
                return crypto.randomBytes(12).toString("hex");
            default:
                return definition.args?.[0] ?? null;
        }
    }

    private mergeWhereIntoCreateData(
        meta: ModelMeta,
        where: AnyRecord,
        data: AnyRecord,
    ) {
        const next = cloneValue(data ?? {});

        for (const [key, value] of Object.entries(where ?? {})) {
            const field = meta.fieldMap.get(key);
            if (field && !(key in next)) {
                next[key] = value;
                continue;
            }

            if (isPlainObject(value)) {
                for (const [childKey, childValue] of Object.entries(value)) {
                    if (!(childKey in next)) {
                        next[childKey] = childValue;
                    }
                }
            }
        }

        return next;
    }

    private matchesUniqueWhere(
        meta: ModelMeta,
        record: AnyRecord,
        where: unknown,
    ) {
        if (!isPlainObject(where)) return false;

        return Object.entries(where).every(([key, value]) => {
            const field = meta.fieldMap.get(key);
            if (field) {
                return equalsValue(record[key], value);
            }

            return this.matchesCompositeWhere(record, key, value);
        });
    }

    private matchesCompositeWhere(
        record: AnyRecord,
        key: string,
        value: unknown,
    ) {
        if (!isPlainObject(value)) return false;
        const parts = key.split("_");
        return parts.every((part) =>
            part in value
                ? equalsValue(record[part], (value as AnyRecord)[part])
                : true,
        );
    }

    private findUniqueRecord(meta: ModelMeta, where: unknown) {
        if (isPlainObject(where)) {
            const resolved = this.lookupUniqueIndex(meta, where);
            if (resolved !== undefined) return resolved;
        }

        return (
            this.getRows(meta.name).find((row) =>
                this.matchesUniqueWhere(meta, row, where),
            ) ?? null
        );
    }

    private mergeRowsFromPrimary(meta: ModelMeta, primaryRows: AnyRecord[]) {
        const mergedRows = this.getRows(meta.name).map((row) =>
            this.cloneStoredRecord(meta.name, row),
        );

        for (const primaryRow of primaryRows) {
            const candidate = this.cloneStoredRecord(meta.name, primaryRow);
            const existingIndex = this.findMatchingRowIndex(
                meta,
                mergedRows,
                candidate,
            );
            if (existingIndex === -1) {
                mergedRows.push(candidate);
                continue;
            }

            mergedRows[existingIndex] = this.mergeConflictingRecords(
                meta,
                mergedRows[existingIndex]!,
                candidate,
            );
        }

        return mergedRows;
    }

    private findMatchingRowIndex(
        meta: ModelMeta,
        rows: AnyRecord[],
        candidate: AnyRecord,
    ) {
        for (const uniqueFields of meta.uniqueFields) {
            if (
                !uniqueFields.length ||
                uniqueFields.some((field) => candidate[field] == null)
            ) {
                continue;
            }

            const index = rows.findIndex((row) =>
                uniqueFields.every((field) =>
                    equalsValue(row[field], candidate[field]),
                ),
            );
            if (index !== -1) {
                return index;
            }
        }

        return -1;
    }

    private normalizeLoadedRows(
        modelName: string,
        rows: AnyRecord[],
    ): NormalizedRowsResult {
        const meta = this.getModelMeta(modelName);
        // Duplicate detection must stay O(n): this runs against every loaded
        // collection on every boot, and rescanning all prior rows per row
        // (O(n²)) blocked the event loop for hours on production-sized
        // collections, failing the container health check.
        const combos = meta.uniqueFields.filter((fields) => fields.length > 0);
        const keyIndexes = combos.map(() => new Map<string, number>());
        const normalized: (AnyRecord | null)[] = [];
        let changed = false;

        const keysForRecord = (record: AnyRecord) =>
            combos.map((fields) => {
                const parts: string[] = [];
                for (const field of fields) {
                    const value = record[field];
                    if (value == null) return null;
                    parts.push(uniqueKeyPart(value));
                }
                // NUL never survives JSON escaping, so the joined key is
                // unambiguous for multi-field unique constraints.
                return parts.join("\u0000");
            });

        const indexRecord = (record: AnyRecord, index: number) => {
            const keys = keysForRecord(record);
            for (
                let comboIndex = 0;
                comboIndex < combos.length;
                comboIndex += 1
            ) {
                const key = keys[comboIndex];
                if (key != null) {
                    keyIndexes[comboIndex]!.set(key, index);
                }
            }
        };

        for (const rawRow of rows) {
            const row = this.cloneStoredRecord(modelName, rawRow);
            const keys = keysForRecord(row);
            const conflictIndexes = new Set<number>();
            for (
                let comboIndex = 0;
                comboIndex < combos.length;
                comboIndex += 1
            ) {
                const key = keys[comboIndex];
                if (key == null) continue;
                const existingIndex = keyIndexes[comboIndex]!.get(key);
                if (
                    existingIndex != null &&
                    normalized[existingIndex] != null
                ) {
                    conflictIndexes.add(existingIndex);
                }
            }

            if (!conflictIndexes.size) {
                normalized.push(row);
                indexRecord(row, normalized.length - 1);
                continue;
            }

            throw new Error("Duplicate persisted key in " + modelName + ". Reconcile before loading.");

        }

        const survivors = normalized.filter(
            (row): row is AnyRecord => row != null,
        );
        return {
            rows: survivors,
            changed: changed || survivors.length !== rows.length,
        };
    }

    private findConflictingRowIndexes(
        meta: ModelMeta,
        rows: AnyRecord[],
        candidate: AnyRecord,
        ignoreRecord?: AnyRecord,
    ) {
        const indexes = new Set<number>();

        rows.forEach((row, index) => {
            if (ignoreRecord && row === ignoreRecord) {
                return;
            }

            for (const uniqueFields of meta.uniqueFields) {
                if (
                    !uniqueFields.length ||
                    uniqueFields.some(
                        (field) =>
                            candidate[field] == null || row[field] == null,
                    )
                ) {
                    continue;
                }

                if (
                    uniqueFields.every((field) =>
                        equalsValue(row[field], candidate[field]),
                    )
                ) {
                    indexes.add(index);
                    return;
                }
            }
        });

        return [...indexes];
    }

    private mergeConflictingRecords(
        meta: ModelMeta,
        left: AnyRecord,
        right: AnyRecord,
    ) {
        const preferred =
            this.selectPreferredDuplicateRecord(meta, left, right) === left
                ? left
                : right;
        const secondary = preferred === left ? right : left;
        const merged = this.cloneStoredRecord(meta.name, preferred);

        for (const field of meta.storedFields) {
            const preferredValue = merged[field.name];
            const secondaryValue = secondary[field.name];

            if (field.isList) {
                merged[field.name] = this.mergeListValues(
                    preferredValue,
                    secondaryValue,
                );
                continue;
            }

            if (secondaryValue == null) {
                continue;
            }

            if (
                preferredValue == null ||
                (typeof preferredValue === "string" &&
                    preferredValue.length === 0)
            ) {
                merged[field.name] = cloneValue(secondaryValue);
                continue;
            }

            if (
                field.type === "DateTime" &&
                compareValues(
                    normalizeDateValue(secondaryValue),
                    normalizeDateValue(preferredValue),
                ) > 0
            ) {
                merged[field.name] = normalizeDateValue(secondaryValue);
                continue;
            }

            if (
                typeof preferredValue === "number" &&
                typeof secondaryValue === "number"
            ) {
                merged[field.name] = Math.max(preferredValue, secondaryValue);
            }
        }

        return merged;
    }

    private selectPreferredDuplicateRecord(
        meta: ModelMeta,
        left: AnyRecord,
        right: AnyRecord,
    ) {
        const leftUpdatedAt = this.getLatestUpdatedAt(meta, left);
        const rightUpdatedAt = this.getLatestUpdatedAt(meta, right);

        if (leftUpdatedAt !== rightUpdatedAt) {
            return rightUpdatedAt > leftUpdatedAt ? right : left;
        }

        const leftScore = this.scoreRecordRichness(meta, left);
        const rightScore = this.scoreRecordRichness(meta, right);
        return rightScore >= leftScore ? right : left;
    }

    private getLatestUpdatedAt(meta: ModelMeta, record: AnyRecord) {
        return meta.updatedAtFields.reduce((latest, fieldName) => {
            const value = normalizeDateValue(record[fieldName]);
            if (!(value instanceof Date)) {
                return latest;
            }
            return Math.max(latest, value.getTime());
        }, 0);
    }

    private scoreRecordRichness(meta: ModelMeta, record: AnyRecord) {
        return meta.storedFields.reduce((score, field) => {
            const value = record[field.name];
            if (value == null) {
                return score;
            }
            if (Array.isArray(value)) {
                return score + (value.length > 0 ? 1 + value.length : 0);
            }
            if (typeof value === "boolean") {
                return score + (value ? 1 : 0);
            }
            if (typeof value === "number") {
                return score + (value !== 0 ? 1 : 0);
            }
            if (value instanceof Date) {
                return score + 1;
            }
            if (typeof value === "string") {
                return score + (value.trim().length > 0 ? 1 : 0);
            }
            return score + 1;
        }, 0);
    }

    private mergeListValues(primaryValue: unknown, secondaryValue: unknown) {
        const merged: unknown[] = [];
        const seen = new Set<string>();

        for (const item of [
            ...ensureArray(primaryValue),
            ...ensureArray(secondaryValue),
        ]) {
            const key = serializeComparable(item);
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            merged.push(cloneValue(item));
        }

        return merged;
    }

    private assertUniqueConstraints(
        meta: ModelMeta,
        candidate: AnyRecord,
        ignoreRecord?: AnyRecord,
    ) {
        if (VINDB_UNIQUE_INDEX_ENABLED) {
            const index = this.getUniqueIndex(meta);
            for (const combo of index.combos) {
                const key = this.uniqueValueKey(meta, combo.fields, candidate);
                if (key == null) continue;
                const existing = combo.map.get(key);
                if (
                    existing &&
                    existing !== candidate &&
                    existing !== ignoreRecord
                ) {
                    throw new Error(
                        `${meta.name} unique constraint violation in VinDB fallback.`,
                    );
                }
            }
            return;
        }

        const conflicts = this.findConflictingRowIndexes(
            meta,
            this.getRows(meta.name),
            candidate,
            ignoreRecord,
        );
        if (!conflicts.length) {
            return;
        }

        throw new Error(
            `${meta.name} unique constraint violation in VinDB fallback.`,
        );
    }

    // ------------------------------------------------------------------
    // Unique hash indexes
    //
    // One Map per unique combo per model, keyed by the joined uniqueKeyPart
    // of the combo's values and pointing at the LIVE row. Rows with a null
    // component are not indexed (Prisma allows repeated nulls in unique
    // columns); lookups involving null fall back to the linear scan.
    // ------------------------------------------------------------------

    private getUniqueIndex(meta: ModelMeta): UniqueIndexState {
        const rows = this.getRows(meta.name);
        const existing = this.uniqueIndexes.get(meta.name);
        if (existing && existing.rowsRef === rows) {
            return existing;
        }

        const combos: UniqueIndexCombo[] = [];
        const byAlias = new Map<string, UniqueIndexCombo>();
        // The primary id is not part of meta.uniqueFields (DMMF reports a
        // single @id with isUnique=false and primaryKey=null), yet it is the
        // hottest lookup key of all, index it first.
        const comboSources: string[][] = meta.idFields.length
            ? [[...meta.idFields], ...meta.uniqueFields]
            : [...meta.uniqueFields];
        for (const fields of comboSources) {
            if (!fields.length) continue;
            const alias = fields.join("_");
            if (byAlias.has(alias)) continue;
            const combo: UniqueIndexCombo = { fields, map: new Map() };
            combos.push(combo);
            byAlias.set(alias, combo);
        }

        const state: UniqueIndexState = { rowsRef: rows, combos, byAlias };
        for (const row of rows) {
            for (const combo of combos) {
                const key = this.uniqueValueKey(meta, combo.fields, row);
                if (key != null) combo.map.set(key, row);
            }
        }

        this.uniqueIndexes.set(meta.name, state);
        return state;
    }

    private uniqueValueKey(
        meta: ModelMeta,
        fields: string[],
        source: AnyRecord,
    ): string | null {
        const parts: string[] = [];
        for (const fieldName of fields) {
            let value = source[fieldName];
            if (value == null) return null;
            if (meta.fieldMap.get(fieldName)?.type === "DateTime") {
                value = normalizeDateValue(value);
            }
            parts.push(uniqueKeyPart(value));
        }
        return parts.join(UNIQUE_KEY_SEPARATOR);
    }

    private indexRow(meta: ModelMeta, row: AnyRecord) {
        if (!VINDB_UNIQUE_INDEX_ENABLED) return;
        const state = this.uniqueIndexes.get(meta.name);
        if (!state || state.rowsRef !== this.getRows(meta.name)) return;
        for (const combo of state.combos) {
            const key = this.uniqueValueKey(meta, combo.fields, row);
            if (key != null) combo.map.set(key, row);
        }
    }

    private unindexRow(
        meta: ModelMeta,
        row: AnyRecord,
        // When a row was patched, its index entries live under the PREVIOUS
        // field values; pass those to remove the right keys.
        values: AnyRecord = row,
    ) {
        if (!VINDB_UNIQUE_INDEX_ENABLED) return;
        const state = this.uniqueIndexes.get(meta.name);
        if (!state || state.rowsRef !== this.getRows(meta.name)) return;
        for (const combo of state.combos) {
            const key = this.uniqueValueKey(meta, combo.fields, values);
            // Identity-checked delete: never evict another row's entry.
            if (key != null && combo.map.get(key) === row) {
                combo.map.delete(key);
            }
        }
    }

    private reindexRow(
        meta: ModelMeta,
        row: AnyRecord,
        previousValues: AnyRecord,
    ) {
        this.unindexRow(meta, row, previousValues);
        this.indexRow(meta, row);
    }

    // When a top-level where clause contains a scalar equality on a
    // single-field unique combo, the candidate set is at most that one row,
    // Prisma ANDs top-level keys, so every other condition can still be
    // applied by the normal matchesWhere pass over the seed. Turns
    // findFirst/findMany/count on unique fields into O(1) lookups.
    // Returns null when the where shape has no such handle.
    private uniqueSeedRows(
        meta: ModelMeta,
        where: unknown,
    ): AnyRecord[] | null {
        if (!VINDB_UNIQUE_INDEX_ENABLED || !isPlainObject(where)) return null;

        for (const [key, value] of Object.entries(where)) {
            if (value == null || isPlainObject(value) || Array.isArray(value)) {
                continue;
            }
            if (key === "AND" || key === "OR" || key === "NOT") continue;
            if (!meta.fieldMap.has(key)) continue;

            const state = this.getUniqueIndex(meta);
            const combo = state.byAlias.get(key);
            if (!combo || combo.fields.length !== 1) continue;

            const valueKey = this.uniqueValueKey(meta, combo.fields, {
                [key]: value,
            });
            if (valueKey == null) continue;

            const row = combo.map.get(valueKey);
            return row ? [row] : [];
        }

        return null;
    }

    // Resolves a Prisma unique-where through the hash index.
    // Returns a verified row, null for an authoritative miss, or undefined
    // when the where shape is not index-addressable (falls back to a scan).
    private lookupUniqueIndex(
        meta: ModelMeta,
        where: AnyRecord,
    ): AnyRecord | null | undefined {
        if (!VINDB_UNIQUE_INDEX_ENABLED) return undefined;

        const entries = Object.entries(where).filter(
            ([, value]) => value !== undefined,
        );
        if (entries.length !== 1) return undefined;

        const [whereKey, whereValue] = entries[0]!;
        const state = this.getUniqueIndex(meta);
        const combo = state.byAlias.get(whereKey);
        if (!combo) return undefined;

        let source: AnyRecord;
        if (combo.fields.length === 1 && meta.fieldMap.has(whereKey)) {
            // Nested filter objects ({ equals: ... }, { in: ... }) are not
            // plain values; let the scan handle them.
            if (isPlainObject(whereValue)) return undefined;
            source = { [whereKey]: whereValue };
        } else if (isPlainObject(whereValue)) {
            source = whereValue;
        } else {
            return undefined;
        }

        const key = this.uniqueValueKey(meta, combo.fields, source);
        if (key == null) return undefined;

        const row = combo.map.get(key);
        if (!row) return null;
        // Verify against the original where so equalsValue's cross-type
        // tolerance (Date vs ISO string) keeps identical semantics.
        return this.matchesUniqueWhere(meta, row, where) ? row : null;
    }

    private getRows(modelName: string) {
        return this.state.get(modelName) ?? [];
    }

    private getModelMeta(modelName: string) {
        const meta = this.modelMeta.get(modelName);
        if (!meta) {
            throw new Error(
                `Unknown Prisma model for fallback store: ${modelName}`,
            );
        }
        return meta;
    }

    private getInverseRelationField(field: ModelField) {
        const cacheKey = `${field.type}:${field.relationName}:${field.name}`;
        if (this.inverseRelationCache.has(cacheKey)) {
            return this.inverseRelationCache.get(cacheKey) ?? null;
        }

        const relatedMeta = this.getModelMeta(field.type);
        const inverse =
            relatedMeta.relationFields.find(
                (candidate) =>
                    candidate.relationName === field.relationName &&
                    candidate.name !== field.name &&
                    (candidate.relationFromFields?.length ?? 0) > 0,
            ) ??
            relatedMeta.relationFields.find(
                (candidate) =>
                    candidate.relationName === field.relationName &&
                    candidate.name !== field.name,
            ) ??
            null;

        this.inverseRelationCache.set(cacheKey, inverse);
        return inverse;
    }

    private collectTouchedModels(
        modelName: string,
        operation: DelegateOperation,
        args: unknown,
    ) {
        const touched = new Set<string>([modelName]);
        if (!WRITE_OPERATIONS.has(operation) || !isPlainObject(args)) {
            return touched;
        }

        const meta = this.getModelMeta(modelName);
        const visit = (currentMeta: ModelMeta, payload: AnyRecord) => {
            for (const field of currentMeta.relationFields) {
                const relationInput = payload[field.name];
                if (
                    !isPlainObject(relationInput) ||
                    !("create" in relationInput)
                )
                    continue;

                touched.add(field.type);
                const relatedMeta = this.getModelMeta(field.type);
                for (const child of ensureArray(
                    (relationInput as AnyRecord).create,
                )) {
                    if (isPlainObject(child)) {
                        visit(relatedMeta, child);
                    }
                }
            }
        };

        if (isPlainObject(args.data)) visit(meta, args.data);
        if (isPlainObject(args.create)) visit(meta, args.create);
        if (isPlainObject(args.update)) visit(meta, args.update);

        return touched;
    }

    private async writeDailySnapshotIfNeeded() {
        await this.ensureLoaded();
        const snapshotKey = new Date().toISOString().slice(0, 10);
        if (snapshotKey === this.lastSnapshotKey) return;
        await this.writeSnapshot(snapshotKey);
    }

    private async writeSnapshot(snapshotKey: string) {
        await this.writeSnapshotBundle({
            snapshotKey,
            rowsByModel: await this.exclusive(() =>
                this.buildCurrentModelRowsSnapshot(),
            ),
            journalEntries: [...this.journal],
            updateLastSnapshotKey: true,
        });
    }

    private async writeSnapshotBundle(input: {
        snapshotKey: string;
        rowsByModel: Map<string, AnyRecord[]>;
        journalEntries: JournalEntry[];
        updateLastSnapshotKey?: boolean;
        failoverActive?: boolean;
        lastPrimarySuccessAt?: string | null;
    }) {
        const { snapshotKey, rowsByModel } = input;
        const targetDir = path.join(this.snapshotDir, snapshotKey);
        await fs.mkdir(targetDir, { recursive: true });
        if (input.updateLastSnapshotKey !== false) {
            this.lastSnapshotKey = snapshotKey;
        }
        const updatedAt = new Date().toISOString();

        for (const model of this.models) {
            const rows = (rowsByModel.get(model.name) ?? []).map((row) =>
                toSerializable(row),
            );
            await this.writeFileAtomic(
                this.getSnapshotModelPath(targetDir, model.name),
                encodeVindbFile(
                    createVindbCollectionFile({
                        collection: model.name,
                        records: rows,

                        updatedAt,
                    }),
                ),
            );
        }

        await this.writeFileAtomic(
            path.join(targetDir, getVindbFileName(JOURNAL_BASENAME)),
            encodeVindbFile(
                createVindbJournalFile({
                    entries: toSerializable(input.journalEntries) as unknown[],
                    updatedAt,
                }),
            ),
        );

        await this.writeFileAtomic(
            path.join(targetDir, getVindbFileName(MANIFEST_BASENAME)),
            encodeVindbFile(
                createVindbManifestFile({
                    payload: this.buildManifestPayload(updatedAt, {
                        rowsByModel,
                        journalEntries: input.journalEntries,
                        failoverActive: input.failoverActive,
                        lastPrimarySuccessAt: input.lastPrimarySuccessAt,
                        lastSnapshotKey: snapshotKey,
                    }),
                    updatedAt,
                }),
            ),
        );
        if (input.updateLastSnapshotKey !== false) {
            await this.persistManifest();
        }
        this.log(
            `Created VinDB primary database snapshot for ${snapshotKey}.`,
            "bot",
        );

    }

    private persistModels(models: Iterable<string>) {
        const targets = Array.from(new Set(models));
        if (!targets.length) return Promise.resolve();

        return this.queueWrite(async () => {
            await fs.mkdir(this.liveDir, { recursive: true });
            for (const modelName of targets) {
                if (VINDB_SHARDED_WRITES) {
                    await this.persistModelSharded(modelName);
                    continue;
                }

                this.dirtyRowIds.delete(modelName);
                const rows = this.getRows(modelName).map((row) =>
                    toSerializable(row),
                );
                await this.writeFileAtomic(
                    this.getLiveModelPath(modelName),
                    encodeVindbFile(
                        createVindbCollectionFile({
                            collection: modelName,
                            records: rows,

                        }),
                    ),
                );
            }
        });
    }

    private async persistModelSharded(modelName: string) {
        const meta = this.getModelMeta(modelName);
        const idField = this.getModelIdField(meta);
        const shardDir = this.getLiveModelShardDir(modelName);
        const dirtyIds = this.dirtyRowIds.get(modelName);
        this.dirtyRowIds.delete(modelName);
        const previousManifest = this.shardManifests.get(modelName);

        // Dirty-shard fast path: only the shards containing changed rows are
        // serialized, encoded and written. CPU and IO become O(changed
        // shards) instead of O(collection).
        if (dirtyIds && dirtyIds.size > 0 && previousManifest) {
            const shardCount = previousManifest.shardCount;
            const dirtyShards = new Set<number>();
            for (const id of dirtyIds) {
                dirtyShards.add(assignShard(id, shardCount));
            }

            const dirtyBuckets = new Map<
                number,
                Array<Record<string, unknown>>
            >();
            for (const shard of dirtyShards) {
                dirtyBuckets.set(shard, []);
            }
            // Synchronous single pass so a concurrent mutation cannot change
            // the row set mid-serialization.
            for (const row of this.getRows(modelName)) {
                const shard = assignShard(
                    getRecordId(row, idField),
                    shardCount,
                );
                dirtyBuckets
                    .get(shard)
                    ?.push(toSerializable(row) as Record<string, unknown>);
            }

            const result = await writeShardedCollectionPartial(shardDir, {
                collection: modelName,
                idField,
                previousManifest,
                dirtyBuckets,
                previousChecksums: this.shardChecksums.get(modelName),
            });
            this.shardChecksums.set(modelName, result.checksums);
            this.shardManifests.set(modelName, result.manifest);
            return;
        }

        const rows = this.getRows(modelName).map(
            (row) => toSerializable(row) as Record<string, unknown>,
        );
        const result = await writeShardedCollection(shardDir, {
            collection: modelName,
            idField,
            shardCount: previousManifest?.shardCount ?? VINDB_SHARD_COUNT,
            records: rows,
            previousChecksums: this.shardChecksums.get(modelName),
        });
        this.shardChecksums.set(modelName, result.checksums);
        this.shardManifests.set(modelName, result.manifest);
    }

    // ------------------------------------------------------------------
    // Write-behind persistence + write-ahead log
    // ------------------------------------------------------------------

    private markRowDirty(meta: ModelMeta, source: AnyRecord) {
        const existing = this.dirtyRowIds.get(meta.name);
        if (existing === null) return; // already flagged for full rewrite

        const idValue = source[this.getModelIdField(meta)];
        if (idValue == null) {
            // Row without an addressable id, force a full rewrite.
            this.dirtyRowIds.set(meta.name, null);
            return;
        }

        const ids = existing ?? new Set<string>();
        ids.add(getRecordId(source, this.getModelIdField(meta)));
        this.dirtyRowIds.set(meta.name, ids);
    }

    private buildRowWalEntries(
        meta: ModelMeta,
        record: AnyRecord,
        previous?: AnyRecord,
    ): WalEntry[] {
        const idField = this.getModelIdField(meta);
        const entries: WalEntry[] = [];
        if (previous && !equalsValue(previous[idField], record[idField])) {
            entries.push({
                t: "del",
                m: meta.name,
                k: toSerializable(previous[idField]),
            });
        }
        entries.push({ t: "put", m: meta.name, r: toSerializable(record) });
        return entries;
    }

    private buildDeleteWalEntry(meta: ModelMeta, record: AnyRecord): WalEntry {
        return {
            t: "del",
            m: meta.name,
            k: toSerializable(record[this.getModelIdField(meta)]),
        };
    }

    private appendWal(entries: WalEntry[]) {
        if (!entries.length) return Promise.resolve();
        // One checksummed frame per commit. A torn final append cannot make
        // partially applied transactions.
        const digest = crypto
            .createHash("sha256")
            .update(JSON.stringify(entries))
            .digest("hex");
        const payload = JSON.stringify({ batch: entries, digest }) + "\n";
        const task = this.walChain
            .then(async () => {
                const file = await fs.open(this.walPath, "a", 0o600);
                try {
                    await file.writeFile(payload);
                    await file.sync();
                } finally {
                    await file.close();
                }
                await syncDirectory(this.rootDir);
            })
            .catch((cause) => {
                // An uncertain append requires a fresh replay before further access.
                this.storageFailure = new Error(
                    "VinDB commit failed. Restart for recovery.",
                    { cause },
                );
                throw this.storageFailure;
            });
        this.walChain = task.then(
            () => undefined,
            () => undefined,
        );
        return task;
    }

    private schedulePersist(modelName: string) {
        this.pendingPersistModels.add(modelName);
        if (this.persistTimer) return;

        const timer = setTimeout(() => {
            this.persistTimer = null;
            void this.flushPendingPersists().catch((error) => {
                this.log(
                    `VinDB write-behind flush failed: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    "error",
                );
            });
        }, VINDB_WRITE_BEHIND_MS);
        unrefTimer(timer);
        this.persistTimer = timer;
    }

    // Drains all pending write-behind work to disk. Public so shutdown paths
    // (and tools) can guarantee durability on demand.
    public flushPendingPersists(): Promise<void> {
        return this.exclusive(async () => {
            if (this.persistTimer) {
                clearTimeout(this.persistTimer);
                this.persistTimer = null;
            }
            if (!this.pendingPersistModels.size) return;

            const targets = Array.from(this.pendingPersistModels);
            this.pendingPersistModels.clear();
            // The exclusive queue holds all writers until checkpoint and
            // log retirement finish, including the legacy flushing segment.
            try {
                await this.persistModels(targets);
                await this.persistManifest();
                for (const file of [this.walFlushingPath, this.walPath]) {
                    await fs.rm(file, { force: true });
                    await syncDirectory(this.rootDir);
                }
            } catch (error) {
                // Re-queue so the next flush retries; the WAL segments stay
                // on disk for boot replay in the worst case.
                for (const model of targets) {
                    this.pendingPersistModels.add(model);
                    this.dirtyRowIds.set(model, null);
                }
                throw error;
            }
        });
    }

    // Applies WAL segments left by a previous process (crash or hard kill)
    // on top of the loaded collection files, then flushes and clears them.
    private async replayWalIfPresent() {
        const entries: WalEntry[] = [];
        for (const segmentPath of [this.walFlushingPath, this.walPath]) {
            let raw: string;
            try {
                raw = await fs.readFile(segmentPath, "utf8");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                    continue;
                throw error;
            }
            const lines = raw.split("\n");
            const tail = lines.pop()!;
            // Legacy frames lacked transaction boundaries. A torn legacy
            // record cannot prove the preceding operation was fully applied.
            if (
                tail &&
                !tail.startsWith('{"batch":') &&
                !'{"batch":'.startsWith(tail)
            ) {
                throw new Error(
                    "Incomplete legacy VinDB journal. Reconciliation required.",
                );
            }
            for (const line of lines) {
                if (!line.trim()) continue;
                const frame = JSON.parse(line);
                if (Array.isArray(frame.batch)) {
                    const digest = crypto
                        .createHash("sha256")
                        .update(JSON.stringify(frame.batch))
                        .digest("hex");
                    if (digest !== frame.digest)
                        throw new Error("VinDB journal checksum mismatch.");
                    for (const entry of frame.batch) entries.push(entry);
                } else entries.push(frame);
            }
            if (tail)
                await durableReplace(segmentPath, raw.slice(0, -tail.length));
        }
        if (!entries.length) return;

        const models = new Set<string>();
        for (const entry of entries) {
            if (
                !this.modelMeta.has(entry.m) ||
                (entry.t !== "put" && entry.t !== "del")
            ) {
                throw new Error("Unknown VinDB journal entry.");
            }
            models.add(entry.m);
        }
        for (const model of models) {
            await this.loadModelState(model);
        }

        let applied = 0;
        for (const entry of entries) {
            const meta = this.modelMeta.get(entry.m);
            if (!meta) continue;
            const idField = this.getModelIdField(meta);
            const rows = this.getRows(entry.m);

            if (entry.t === "put") {
                const record = this.reviveStoredRecord(entry.m, entry.r);
                const idValue = record[idField];
                const index = rows.findIndex((row) =>
                    equalsValue(row[idField], idValue),
                );
                if (index >= 0) {
                    rows[index] = record;
                } else {
                    rows.push(record);
                }
                this.markRowDirty(meta, record);
                applied += 1;
            } else {
                const idValue = fromSerializable(entry.k);
                const index = rows.findIndex((row) =>
                    equalsValue(row[idField], idValue),
                );
                if (index >= 0) {
                    const [removed] = rows.splice(index, 1);
                    if (removed) this.markRowDirty(meta, removed);
                    applied += 1;
                }
            }
            this.uniqueIndexes.delete(entry.m);
        }

        this.log(
            `VinDB WAL replay applied ${applied} change(s) across ${models.size} collection(s).`,
            "bot",
        );

        for (const model of models) {
            this.pendingPersistModels.add(model);
        }
        await this.flushPendingPersists();
    }

    private registerShutdownFlush() {
        if (this.shutdownHooksRegistered) return;
        this.shutdownHooksRegistered = true;

        const flush = () => {
            void this.flushPendingPersists().catch(() => undefined);
        };
        process.once("beforeExit", flush);
        for (const signal of ["SIGINT", "SIGTERM"] as const) {
            process.once(signal, () => {
                void this.flushPendingPersists()
                    .catch(() => undefined)
                    .finally(() => {
                        // Only take over process termination when nothing
                        // else handles the signal.
                        if (process.listenerCount(signal) === 0) {
                            process.exit(signal === "SIGINT" ? 130 : 143);
                        }
                    });
            });
        }
    }

    private persistJournal() {
        if (!PRIMARY_SYNC_JOURNAL_ENABLED) {
            return Promise.resolve();
        }
        return this.queueWrite(async () => {
            await this.writeFileAtomic(
                this.journalPath,
                encodeVindbFile(
                    createVindbJournalFile({
                        entries: toSerializable(this.journal) as unknown[],
                    }),
                ),
            );
        });
    }

    private persistManifest() {
        return this.queueWrite(async () => {
            const updatedAt = new Date().toISOString();
            await this.writeFileAtomic(
                this.manifestPath,
                encodeVindbFile(
                    createVindbManifestFile({
                        payload: this.buildManifestPayload(updatedAt),
                        updatedAt,
                    }),
                ),
            );
        });
    }

    private queueWrite(task: () => Promise<void>) {
        const next = this.ioQueue.then(task, task);
        this.ioQueue = next.then(
            () => undefined,
            () => undefined,
        );
        return next;
    }

    private getLiveModelPath(modelName: string) {
        return path.join(this.liveDir, getVindbFileName(modelName));
    }

    // A sharded collection lives in its own subdirectory (`live/<Model>/`),
    // which never collides with the single-file `live/<Model>.vindb`.
    private getLiveModelShardDir(modelName: string) {
        return path.join(this.liveDir, modelName);
    }

    private getModelIdField(meta: ModelMeta) {
        return meta.idFields[0] ?? "id";
    }

    private getLegacyLiveModelPath(modelName: string) {
        return path.join(this.liveDir, `${modelName}${LEGACY_JSON_EXTENSION}`);
    }

    private getLegacyLiveFilePath(baseName: string) {
        return path.join(this.liveDir, `${baseName}${LEGACY_JSON_EXTENSION}`);
    }

    private getLegacyRootFilePath(baseName: string) {
        return path.join(this.rootDir, `${baseName}${LEGACY_JSON_EXTENSION}`);
    }

    private getSnapshotModelPath(snapshotDir: string, modelName: string) {
        return path.join(snapshotDir, getVindbFileName(modelName));
    }

    private buildManifestPayload(
        updatedAt = new Date().toISOString(),
        options?: {
            rowsByModel?: Map<string, AnyRecord[]>;
            journalEntries?: JournalEntry[];
            failoverActive?: boolean;
            lastPrimarySuccessAt?: string | null;
            lastSnapshotKey?: string;
        },
    ): VindbManifestPayload {
        const rowsByModel = options?.rowsByModel;
        const journalEntries = options?.journalEntries ?? this.journal;
        const lastPrimarySuccessAt =
            options?.lastPrimarySuccessAt ??
            (this.lastPrimarySuccessAt > 0
                ? new Date(this.lastPrimarySuccessAt).toISOString()
                : null);

        return {
            updatedAt,
            lastPrimarySuccessAt,
            failoverActive: options?.failoverActive ?? this.failoverActive,
            lastSnapshotKey: options?.lastSnapshotKey ?? this.lastSnapshotKey,
            journalDepth: journalEntries.length,
            collections: this.models.map((model) => ({
                name: model.name,
                recordCount: (
                    rowsByModel?.get(model.name) ?? this.getRows(model.name)
                ).length,
                fileName: getVindbFileName(model.name),
            })),
        };
    }

    private async pathExists(filePath: string) {
        try {
            await fs.access(filePath);
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            return false;
        }
    }

    private reviveStoredRecord(modelName: string, raw: unknown) {
        const meta = this.getModelMeta(modelName);
        const revived = fromSerializable(raw) as AnyRecord;
        for (const field of meta.storedFields) {
            if (field.type === "DateTime" && revived[field.name] != null) {
                revived[field.name] = normalizeDateValue(revived[field.name]);
            }
        }
        return revived;
    }

    private cloneStoredRecord(modelName: string, row: AnyRecord) {
        // In-memory rows only ever contain JSON-compatible values plus Date
        // and BigInt, all of which structuredClone copies faithfully, far
        // cheaper than the custom serialize/revive round-trip. The fallback
        // covers any exotic value that slipped in through a legacy load.
        try {
            return structuredClone(row);
        } catch {
            return this.reviveStoredRecord(modelName, toSerializable(row));
        }
    }

    private restoreRecord(target: AnyRecord, snapshot: AnyRecord) {
        for (const key of Object.keys(target)) {
            delete target[key];
        }
        Object.assign(target, snapshot);
    }

    private touchUpdatedAt(
        meta: ModelMeta,
        record: AnyRecord,
        isCreate = false,
    ) {
        for (const fieldName of meta.updatedAtFields) {
            if (!isCreate || record[fieldName] == null) {
                record[fieldName] = new Date();
            }
        }
    }

    private writeFileAtomic = durableReplace;
}
