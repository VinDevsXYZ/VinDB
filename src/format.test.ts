import { describe, expect, it } from "bun:test";
import {
    VINDB_EXTENSION,
    createVindbCollectionFile,
    createVindbJournalFile,
    createVindbManifestFile,
    encodeVindbFile,
    getVindbFileName,
    isVindbFileName,
    parseVindbFile,
    stripVindbExtension,
    type VindbCollectionPayload,
    type VindbJournalPayload,
    type VindbManifestPayload,
} from "./index.ts";

// These cover the on-disk format the fallback database relies on: a corrupt or
// version-mismatched snapshot must be rejected, and a well-formed one must
// round-trip losslessly with a valid checksum.

type Vuukie = { id: string; balance: number };

describe("vindb collection round-trip", () => {
    it("encodes and parses a collection without data loss", () => {
        const records: Vuukie[] = [
            { id: "a", balance: 100 },
            { id: "b", balance: 250 },
        ];
        const file = createVindbCollectionFile({
            collection: "vuukies",
            records,
        });
        const encoded = encodeVindbFile(file);
        const parsed = parseVindbFile<VindbCollectionPayload<Vuukie>>(encoded);

        expect(parsed.kind).toBe("collection");
        expect(parsed.name).toBe("vuukies");
        expect(parsed.payload.recordCount).toBe(2);
        expect(parsed.payload.records).toEqual(records);
        expect(parsed.checksum).toBe(file.checksum);
    });
});

describe("vindb journal round-trip", () => {
    it("preserves journal entries and entry count", () => {
        const entries = [
            { op: "insert", id: "a" },
            { op: "update", id: "b" },
        ];
        const file = createVindbJournalFile({ entries });
        const parsed = parseVindbFile<VindbJournalPayload<(typeof entries)[number]>>(
            encodeVindbFile(file)
        );
        expect(parsed.kind).toBe("journal");
        expect(parsed.payload.entryCount).toBe(2);
        expect(parsed.payload.entries).toEqual(entries);
    });
});

describe("vindb manifest round-trip", () => {
    it("preserves manifest fields", () => {
        const payload: VindbManifestPayload = {
            updatedAt: "2026-06-23T00:00:00.000Z",
            lastPrimarySuccessAt: null,
            failoverActive: true,
            lastSnapshotKey: "snap-123",
            journalDepth: 4,
            collections: [
                { name: "vuukies", recordCount: 2, fileName: "vuukies.vindb" },
            ],
        };
        const parsed = parseVindbFile<VindbManifestPayload>(
            encodeVindbFile(createVindbManifestFile({ payload }))
        );
        expect(parsed.kind).toBe("manifest");
        expect(parsed.payload).toEqual(payload);
    });
});

describe("vindb integrity & validation", () => {
    it("rejects a tampered payload via checksum mismatch", () => {
        const encoded = encodeVindbFile(
            createVindbCollectionFile({
                collection: "vuukies",
                records: [{ id: "a", balance: 100 }],
            })
        );
        // Mutate a balance without recomputing the checksum.
        const tampered = encoded.replace('"balance":100', '"balance":999999');
        expect(tampered).not.toBe(encoded);
        expect(() => parseVindbFile(tampered)).toThrow(/checksum mismatch/i);
    });

    it("rejects an unsupported version", () => {
        const file = createVindbCollectionFile({
            collection: "x",
            records: [],
        });
        const bumped = { ...file, version: 999 };
        expect(() => parseVindbFile(JSON.stringify(bumped))).toThrow(
            /unsupported format or version/i
        );
    });

    it("rejects invalid JSON", () => {
        expect(() => parseVindbFile("{ not json ")).toThrow(/failed to parse JSON/i);
    });

    it("rejects a non-object root", () => {
        expect(() => parseVindbFile("[]")).toThrow(/root value must be an object/i);
    });
});

describe("vindb file-name helpers", () => {
    it("adds, detects and strips the extension", () => {
        expect(getVindbFileName("vuukies")).toBe(`vuukies${VINDB_EXTENSION}`);
        expect(isVindbFileName(`vuukies${VINDB_EXTENSION}`)).toBe(true);
        expect(isVindbFileName("vuukies.json")).toBe(false);
        expect(stripVindbExtension(`vuukies${VINDB_EXTENSION}`)).toBe("vuukies");
    });
});
