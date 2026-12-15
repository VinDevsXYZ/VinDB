# VinDB

Edit documents in `.vdon`, an indentation-based text format. Compile them to `.vindb` for indexed reads. The TypeScript reader opens the typed snapshot directly in your process, without starting Go or decoding JSON for each lookup. Import and export JSON and supported SQL dumps to move data between tools.

**Status: alpha.** Packed `.vindb` is immutable. For mutable single-writer storage, use the [native VDON journal](docs/journal.md) with atomic commits, field patches, ordered index queries, and verified backups. The extracted v1 TypeScript engine opens legacy collections and is a separate compatibility path. The default journal keeps one collection in memory. [Try the paged journal](docs/journal.md#keep-records-and-indexes-on-disk) to read records and named indexes from disk. [Compact a closed journal](docs/journal.md#compact-a-closed-journal) to skip old updates on reopen. Read [journal queries and limits](docs/journal.md#update-fields-and-read-an-indexed-range).

## Try the native formats

```sh
npm run build:engine
node src/cli.ts pack examples/catalog.vdon catalog.vindb
node src/cli.ts verify-packed catalog.vindb
npm run explore -- catalog.vindb
# To edit and recompile a snapshot, export a fresh source file:
node src/cli.ts unpack catalog.vindb catalog-edit.vdon
```

[Packed snapshots](docs/packed.md) support typed exact IDs and cross-collection shared values. Unpacking preserves the documents and types, not the original whitespace or anchor numbering. A bare packed file and a protected copy are distinct files. Protect before damage with `node src/cli.ts protect-compact catalog.vindb catalog.vdr` (packing still does not overwrite). See [verified rewrites and rollback](docs/rewrite.md) for replacing an existing snapshot.

```ts
import { openPacked } from "./src/api.ts";
const db = await openPacked("catalog.vindb");
try {
  console.log(db.collection("Assets").findUnique("steel-crane"));
} finally {
  db.close();
}
```

For fast application startup, try the opted-in **paged** snapshot reader:

```sh
node src/cli.ts pack-paged examples/catalog.vdon catalog-paged.vindb
```

Open it with `openPagedSync("catalog-paged.vindb")` from the TypeScript API. It verifies the manifest and each page as it reaches it. For an up-front full check, use `verify-packed` or the ordinary `openPacked()` API. The paged reader intentionally doesn't claim unopened pages are intact.

### Pattern snapshots (opt in)

Keep your usual snapshot format unless you want to try pattern storage. This
preview compiles one immutable collection from newline-delimited JSON:

    node src/cli.ts pack-pattern-jsonl readings.ndjson readings.vindb Readings id
    node src/cli.ts verify-pattern-packed readings.vindb
    node src/cli.ts get-pattern-packed readings.vindb 42 temperature
    node src/cli.ts get-pattern-packed readings.vindb '"42"'
    node src/cli.ts export-pattern-jsonl readings.vindb readings-back.ndjson

To go directly from a framed VDON stream to an indexed snapshot, verify its
declared collection and ID field as part of compilation:

    bin/vindb encode-vdon-stream Readings id < readings.ndjson > readings.vdonstream
    node src/cli.ts pack-pattern-vdon-stream readings.vdonstream readings.vindb Readings id

The decoded NDJSON is temporary. A failed frame or footer, schema mismatch,
duplicate ID across frames, or existing destination prevents publication.

Numbers and strings are distinct IDs. The field reply separates missing IDs,
missing fields and explicit nulls. From TypeScript, use
`openPatternPacked(path)`, then `findUnique(id)` or `findField(id, field)` on
the returned reader, and call `close()` when done. It keeps one native process
open for repeated reads. Use `findMany(ids)` or `findFields(ids, field)` for
a single request of up to 256 IDs (16 MiB reply limit). Exact numeric JSON tokens (including `-0` and trailing
decimal places) are available through `readRaw(id, field?)`, the CLI or
NDJSON export; ordinary JavaScript results still use JavaScript numbers.

A leaf keeps source order so formulas and shared text have a chance to help.
The writer chooses a literal leaf when the ordered encoding costs more or
does not fit. An index routes other IDs to their leaf; consecutive integer IDs
can go directly to a row. The 1,024-row bound is per leaf, not a collection
row cap. Row size, JSON nesting, hash collision and metadata budgets still
apply. Mixed-ID builds and full verification spill sorted routes to disk
(12 bytes per routed row, with extra space while splitting a large bucket).
Standalone verification uses the system temporary directory; set `TMPDIR`
to a disk with room for large mixed-ID snapshots. One lookup verifies the pages it actually reads, not unread pages.
Full verification and export check the whole file; neither build nor export
overwrites an existing path.

This is a separate, experimental on-disk format. It needs a matching native
binary, does not change P1–P5, and is not opened by the older packed readers,
rewrite/rollback CLI, journal or Explorer. It is not necessarily smaller or
faster than P5 on unique or scattered data. Keep the original input until
you have checked the export.

## VDON Studio for macOS

[Build Studio](macos/README.md) for a native, syntax-highlighted editor and preview pane. [Run VDON queries](docs/interpreter.md) with field filters such as `where item.rarity == 'rare' and price <= 25`. The bundled `run-vdon` interpreter runs VDON data queries directly without compiling them to `.vindb`.

## Legacy generation API

Build with Go 1.24+ and use Node 22.18+ or Bun for TypeScript. The Go engine uses only the standard library. To run the TypeScript client on another machine, provide the matching compiled executable; Go is not needed on that machine. The client launches the binary itself, not a separate service you have to start.

    npm run build:engine
    npm test

```ts
import { buildVDON, openVDON } from "./src/api.ts";

await buildVDON("./profiles-v2", {
  collection: "Profile",
  idField: "id",
  records: [
    { id: "101", role: "environment developer", visible: true },
    { id: "102", role: "environment developer", visible: null },
    { id: "103", role: "environment developer" },
  ],
});

const db = await openVDON("./profiles-v2");
try {
  console.log(await db.findUnique("101"));
} finally {
  await db.close();
}
```

`migrateV1({ input, output, idField })` verifies a v1 collection and writes a new generation; pass `sharded: true` for a directory containing `partition.vindb`. It verifies each record before publishing the generation. Use a quiesced copy; it does not import unflushed WAL records or replace the input. VDON supports non-empty string and safe-integer IDs and distinguishes them. See [VDON 2](docs/vdon.md) for the format, tradeoffs, and roadmap.

`VinDB` in `./src/legacy.ts` is the v1 query engine with injected model metadata and an explicit storage directory. It preserves its Prisma-style operations without requiring Prisma. Run it with a single writer, never against a live shared store. Call `flushPendingPersists()` before orderly shutdown. The v1 smoke test supplies a schema, creates a record, persists it, reopens it, and migrates its shards.

Run the benchmark with `node tests/bench.ts 54888`. On a Mac with a warm OS file cache, a 54,888-record synthetic run measured 2.80 ms median and 3.87 ms p99 to the first ID lookup, including Go startup. Data plus index used 7.55 MB vs. 10.58 MB of compact uncompressed JSON. This isn't a MongoDB comparison. The benchmark records process-start-to-first-ID time and total directory bytes, including the offset index; the OS page cache is not purged.

See the reproducible [SQLite/MongoDB game catalog benchmark and pilot](benchmarks/) for the same-workload read comparison and the separate durable-write benchmark. MongoDB was not measured in the recorded sample.

## Explore data locally

Run `npm run explore` after building the engine. Open the private loopback URL it prints to browse sample collections or load local files. The optional path argument opens a specific snapshot or document file: `npm run explore -- PATH`. [Explorer details](explorer/README.md).

## Protect a backup

Create a [VDR protected copy](docs/recovery.md) of VDON text or a closed journal backup before damage. It stores redundant chunks in the same file; on recovery it verifies the original byte-level hash and writes to a new path. This complements, rather than replaces, independent backups.

## Move data in and out

Convert JSON arrays, one-table SQL dumps, or hand-written VDON:

    node src/cli.ts from-json profiles.json new-generation Profile id
    node src/cli.ts to-json new-generation profiles-back.json
    node src/cli.ts to-sql new-generation profiles.sql
    node src/cli.ts from-sql profiles.sql from-sql-generation
    node src/cli.ts to-text new-generation profiles.vdon
    node src/cli.ts from-text profiles.vdon from-text-generation

SQL interchange handles literal CREATE TABLE and INSERT dumps, not arbitrary SQL or SQL queries. VinDB-generated dumps load into SQLite. Reimporting the original dump preserves absent fields, nulls, and nested values. A third-party re-dump may lose these details because SQL systems apply their own type rules and may discard comments.

## Share one value across records or collections

A VDON catalog is one editable file with footnotes shared across collections. Run from-catalog FILE NEW_ROOT or to-catalog ROOT NEW_FILE to exchange it. Each compiled collection opens independently.

    ^2 = {'name': 'Studio canvas', 'price': 100}

    Inventory(id):
      -
        id: 101
        item: ^2

    Storefront(id):
      -
        id: 201
        item: ^2_delta({'price': 80})

Write footnotes by hand or let VinDB factor out repeats and shared object fields when that reduces text size. The delta doesn't edit the anchor or any other row. Use indented text for editing; the engine maintains the indexed generation.

## Benchmarks

- [Performance candidate](docs/performance-candidate.md): VDON parsing and writing, lazy dictionary decoding, opt-in indexed batches, and [queryable P3 compression](docs/paged-compression.md).
- [Verified startup](docs/boot-read-ahead.md): dictionary boundary storage and optional verified read-ahead, with paired timings and caveats.
- [Kubernetes reference benchmark](docs/kubernetes-reference-benchmark.md): standalone text format versus reference-aware JSON, and when indexed projection helps.
- [VDON Studio for macOS](macos/README.md): native editor and interpreter built from this source.

This repository is the standalone VinDB/VDON toolchain. The VinDevs application and its production data are not included.
