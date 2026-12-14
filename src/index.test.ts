import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    createVindbCollectionFile,
    encodeVindbFile,
    parseVindbFile,
    type VindbCollectionPayload,
} from "./index.ts";

const createSampleBytes = () => {
    const raw = encodeVindbFile(
        createVindbCollectionFile({
            collection: "UserProfile",
            records: [{ discordId: "123" }],
        })
    );

    return {
        raw,
        utf8: Buffer.from(raw, "utf8"),
        utf16le: Buffer.from(raw, "utf16le"),
    };
};

describe("parseVindbFile", () => {
    test("parses UTF-8 bytes with a BOM", () => {
        const sample = createSampleBytes();
        const input = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), sample.utf8]);
        const parsed = parseVindbFile<VindbCollectionPayload<{ discordId: string }>>(input);

        assert.equal(parsed.kind, "collection");
        assert.deepEqual(parsed.payload, {
            collection: "UserProfile",
            recordCount: 1,
            records: [{ discordId: "123" }],
            schema: null,
        });
    });

    test("parses UTF-16LE bytes with a BOM", () => {
        const sample = createSampleBytes();
        const input = Buffer.concat([Buffer.from([0xff, 0xfe]), sample.utf16le]);
        const parsed = parseVindbFile<VindbCollectionPayload<{ discordId: string }>>(input);

        assert.equal(parsed.kind, "collection");
        assert.equal(parsed.name, "UserProfile");
        assert.equal(parsed.payload.recordCount, 1);
    });

    test("parses UTF-16LE bytes without a BOM when null-byte patterns match", () => {
        const sample = createSampleBytes();
        const parsed = parseVindbFile<VindbCollectionPayload<{ discordId: string }>>(
            sample.utf16le
        );

        assert.equal(parsed.kind, "collection");
        assert.deepEqual(parsed.payload.records, [{ discordId: "123" }]);
    });
});
