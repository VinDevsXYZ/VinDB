import * as crypto from "node:crypto";

export const VINDB_FORMAT = "vindb";
export const VINDB_VERSION = 1;
export const VINDB_EXTENSION = ".vindb";
export const VINDB_MIME = "application/vnd.vindb+json";

export type VindbOperation =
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

export type VindbKind = "collection" | "journal" | "manifest" | "partition";

export type VindbEnvelope<TPayload = unknown, TKind extends VindbKind = VindbKind> = {
    format: typeof VINDB_FORMAT;
    version: typeof VINDB_VERSION;
    kind: TKind;
    name: string;
    createdAt: string;
    updatedAt: string;
    checksum: string;
    payload: TPayload;
};

export type VindbCollectionPayload<TRecord = unknown> = {
    collection: string;
    recordCount: number;
    records: TRecord[];
    schema?: VindbCollectionSchema | null;
};

export type VindbFieldCategory =
    | "identity"
    | "state"
    | "financial"
    | "temporal"
    | "relation"
    | "content"
    | "trust"
    | "system";

export type VindbFieldPresentation = {
    key: string;
    label: string;
    type: string;
    category: VindbFieldCategory;
    color: string;
    groupKey: string;
    groupLabel: string;
    groupDescription?: string;
    isList: boolean;
    isRequired: boolean;
    isUnique: boolean;
    isId: boolean;
    relationModel?: string | null;
};

export type VindbSchemaGroup = {
    key: string;
    label: string;
    description: string;
    color: string;
};

export type VindbCollectionSchema = {
    model: string;
    entityLabel: string;
    description: string;
    titleField: string | null;
    subtitleFields: string[];
    identityFields: string[];
    relationModels: string[];
    groups: VindbSchemaGroup[];
    fields: VindbFieldPresentation[];
};

export type VindbJournalPayload<TEntry = unknown> = {
    entryCount: number;
    entries: TEntry[];
};

export type VindbManifestPayload = {
    updatedAt: string;
    lastPrimarySuccessAt: string | null;
    failoverActive: boolean;
    lastSnapshotKey: string;
    journalDepth: number;
    collections: Array<{
        name: string;
        recordCount: number;
        fileName: string;
    }>;
};

type EnvelopeInput<TPayload, TKind extends VindbKind> = {
    kind: TKind;
    name: string;
    payload: TPayload;
    createdAt?: string;
    updatedAt?: string;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);

const stableValue = (value: unknown): unknown => {
    if (Array.isArray(value)) {
        return value.map((entry) => stableValue(entry));
    }
    if (isPlainObject(value)) {
        return Object.fromEntries(
            Object.keys(value)
                .sort((left, right) => left.localeCompare(right))
                .map((key) => [key, stableValue(value[key])])
        );
    }
    return value;
};

const createChecksum = (payload: unknown) =>
    `sha256:${crypto
        .createHash("sha256")
        .update(JSON.stringify(stableValue(payload)))
        .digest("hex")}`;

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;
const UTF16_LE_BOM = [0xff, 0xfe] as const;
const UTF16_BE_BOM = [0xfe, 0xff] as const;

const stripUnicodeBom = (value: string) =>
    value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;

const hasBytePrefix = (bytes: Uint8Array, prefix: readonly number[]) =>
    bytes.length >= prefix.length &&
    prefix.every((value, index) => bytes[index] === value);

const toUint8Array = (
    input: ArrayBuffer | ArrayBufferView | Uint8Array
): Uint8Array => {
    if (input instanceof Uint8Array) {
        return input;
    }

    if (input instanceof ArrayBuffer) {
        return new Uint8Array(input);
    }

    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
};

const decodeUtf16Be = (bytes: Uint8Array) => {
    const swapped = new Uint8Array(bytes.length);
    for (let index = 0; index < bytes.length - 1; index += 2) {
        swapped[index] = bytes[index + 1]!;
        swapped[index + 1] = bytes[index]!;
    }
    if (bytes.length % 2 === 1) {
        swapped[bytes.length - 1] = bytes[bytes.length - 1]!;
    }
    return new TextDecoder("utf-16le").decode(swapped);
};

const inferUtf16Encoding = (bytes: Uint8Array) => {
    const sampleSize = Math.min(bytes.length, 512);
    if (sampleSize < 4) return null;

    let evenNullCount = 0;
    let oddNullCount = 0;

    for (let index = 0; index < sampleSize; index += 1) {
        if (bytes[index] !== 0x00) continue;
        if (index % 2 === 0) {
            evenNullCount += 1;
        } else {
            oddNullCount += 1;
        }
    }

    const evenSlots = Math.ceil(sampleSize / 2);
    const oddSlots = Math.floor(sampleSize / 2);
    const evenNullRatio = evenSlots > 0 ? evenNullCount / evenSlots : 0;
    const oddNullRatio = oddSlots > 0 ? oddNullCount / oddSlots : 0;

    if (oddNullRatio >= 0.3 && evenNullRatio <= 0.05) {
        return "utf-16le" as const;
    }
    if (evenNullRatio >= 0.3 && oddNullRatio <= 0.05) {
        return "utf-16be" as const;
    }

    return null;
};

export const decodeVindbText = (
    input: string | ArrayBuffer | ArrayBufferView | Uint8Array
) => {
    if (typeof input === "string") {
        return stripUnicodeBom(input);
    }

    const bytes = toUint8Array(input);
    if (!bytes.length) return "";

    if (hasBytePrefix(bytes, UTF8_BOM)) {
        return stripUnicodeBom(
            new TextDecoder("utf-8", { fatal: true }).decode(
                bytes.subarray(UTF8_BOM.length)
            )
        );
    }

    if (hasBytePrefix(bytes, UTF16_LE_BOM)) {
        return stripUnicodeBom(
            new TextDecoder("utf-16le").decode(bytes.subarray(UTF16_LE_BOM.length))
        );
    }

    if (hasBytePrefix(bytes, UTF16_BE_BOM)) {
        return stripUnicodeBom(
            decodeUtf16Be(bytes.subarray(UTF16_BE_BOM.length))
        );
    }

    const inferredUtf16Encoding = inferUtf16Encoding(bytes);
    if (inferredUtf16Encoding === "utf-16le") {
        return stripUnicodeBom(new TextDecoder("utf-16le").decode(bytes));
    }
    if (inferredUtf16Encoding === "utf-16be") {
        return stripUnicodeBom(decodeUtf16Be(bytes));
    }

    try {
        return stripUnicodeBom(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        );
    } catch (error) {
        throw new Error("Invalid VinDB file: unable to decode text as UTF-8 JSON.", {
            cause: error,
        });
    }
};

export const getVindbFileName = (name: string) => `${name}${VINDB_EXTENSION}`;

export const isVindbFileName = (name: string) => name.endsWith(VINDB_EXTENSION);

export const stripVindbExtension = (name: string) =>
    isVindbFileName(name) ? name.slice(0, -VINDB_EXTENSION.length) : name;

export const createVindbEnvelope = <TPayload, TKind extends VindbKind>({
    kind,
    name,
    payload,
    createdAt,
    updatedAt,
}: EnvelopeInput<TPayload, TKind>): VindbEnvelope<TPayload, TKind> => {
    const resolvedUpdatedAt = updatedAt ?? new Date().toISOString();
    return {
        format: VINDB_FORMAT,
        version: VINDB_VERSION,
        kind,
        name,
        createdAt: createdAt ?? resolvedUpdatedAt,
        updatedAt: resolvedUpdatedAt,
        checksum: createChecksum(payload),
        payload,
    };
};

export const createVindbCollectionFile = <TRecord>(input: {
    collection: string;
    records: TRecord[];
    schema?: VindbCollectionSchema | null;
    createdAt?: string;
    updatedAt?: string;
}) =>
    createVindbEnvelope<VindbCollectionPayload<TRecord>, "collection">({
        kind: "collection",
        name: input.collection,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
        payload: {
            collection: input.collection,
            recordCount: input.records.length,
            records: input.records,
            schema: input.schema ?? null,
        },
    });

export const createVindbJournalFile = <TEntry>(input: {
    name?: string;
    entries: TEntry[];
    createdAt?: string;
    updatedAt?: string;
}) =>
    createVindbEnvelope<VindbJournalPayload<TEntry>, "journal">({
        kind: "journal",
        name: input.name ?? "journal",
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
        payload: {
            entryCount: input.entries.length,
            entries: input.entries,
        },
    });

export const createVindbManifestFile = (input: {
    name?: string;
    payload: VindbManifestPayload;
    createdAt?: string;
    updatedAt?: string;
}) =>
    createVindbEnvelope<VindbManifestPayload, "manifest">({
        kind: "manifest",
        name: input.name ?? "manifest",
        createdAt: input.createdAt,
        updatedAt: input.updatedAt ?? input.payload.updatedAt,
        payload: input.payload,
    });

// Single-pass encode: the payload is serialized once and that exact string
// both feeds the checksum and is embedded in the output, replacing the old
// double stableValue+stringify (checksum pass + envelope pass). Output is
// compact JSON, parseVindbFile is whitespace-agnostic and the header readers
// (src/utils/vindbHeader.ts, extractEnvelopeChecksum) use whitespace-tolerant
// regexes, which shrinks files ~40% versus the pretty-printed form. Envelope
// keys are emitted in stableValue's alphabetical order so header extraction
// keeps working from a small prefix read.
export const encodeVindbFile = (envelope: VindbEnvelope) => {
    const payloadJson = JSON.stringify(stableValue(envelope.payload));
    const checksum = `sha256:${crypto
        .createHash("sha256")
        .update(payloadJson)
        .digest("hex")}`;

    const serializeEntries = (entries: Array<[string, unknown]>) =>
        entries
            .filter(([, value]) => value !== undefined)
            .map(
                ([key, value]) =>
                    `${JSON.stringify(key)}:${JSON.stringify(value)}`,
            )
            .join(",");

    const head = serializeEntries([
        ["checksum", checksum],
        ["createdAt", envelope.createdAt],
        ["format", envelope.format],
        ["kind", envelope.kind],
        ["name", envelope.name],
    ]);
    const tail = serializeEntries([
        ["updatedAt", envelope.updatedAt],
        ["version", envelope.version],
    ]);

    return `{${head},"payload":${payloadJson}${tail ? `,${tail}` : ""}}\n`;
};

export const parseVindbFile = <TPayload = unknown>(
    raw: string | ArrayBuffer | ArrayBufferView | Uint8Array
): VindbEnvelope<TPayload> => {
    const normalized = decodeVindbText(raw);
    let parsed: VindbEnvelope<TPayload>;
    try {
        parsed = JSON.parse(normalized) as VindbEnvelope<TPayload>;
    } catch (error) {
        const hint = normalized.includes("\u0000")
            ? " The file appears to contain UTF-16 or binary data."
            : "";
        throw new Error(`Invalid VinDB file: failed to parse JSON.${hint}`, {
            cause: error,
        });
    }

    if (!isPlainObject(parsed)) {
        throw new Error("Invalid VinDB file: root value must be an object.");
    }
    if (parsed.format !== VINDB_FORMAT || parsed.version !== VINDB_VERSION) {
        throw new Error("Invalid VinDB file: unsupported format or version.");
    }
    if (typeof parsed.kind !== "string" || typeof parsed.name !== "string") {
        throw new Error("Invalid VinDB file: missing required envelope fields.");
    }

    const expectedChecksum = createChecksum(parsed.payload);
    if (parsed.checksum !== expectedChecksum) {
        throw new Error("Invalid VinDB file: checksum mismatch.");
    }

    return parsed;
};
