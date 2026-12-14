# VinDB

VinDB is an embedded-oriented document database extracted from the storage engine used by VinDevs. Its focus is a first exact-ID lookup after restart, without deserializing a whole collection.

**Status: alpha.** The extracted TypeScript engine reads and writes checksummed v1 collections with the original sharding and WAL formats. The Go-backed VDON v2 implementation builds immutable generations, then opens them for exact-ID lookups. VDON v2 does not yet provide incremental writes, transactions, secondary indexes, or live upgrades. Do not point this alpha at a production directory.

## Run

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

`migrateV1({ input, output, idField })` verifies a v1 collection and writes a new generation; pass `sharded: true` for a directory containing `partition.vindb`. It verifies each record before publishing the generation. Use a quiesced copy; it does not import unflushed WAL records or replace the input. String IDs are required in v2. See [VDON 2](docs/vdon.md) for the format, tradeoffs, and roadmap.

`VinDB` in `./src/legacy.ts` is the v1 query engine with injected model metadata and an explicit storage directory. It preserves its Prisma-style operations without requiring Prisma. Run it with a single writer, never against a live shared store. Call `flushPendingPersists()` before orderly shutdown. The v1 smoke test supplies a schema, creates a record, persists it, reopens it, and migrates its shards.

Run the benchmark with `node tests/bench.ts 54888`. No claim is made about beating MongoDB. The benchmark records process-start-to-first-ID time and total directory bytes, including the offset index; the OS page cache is not purged.
