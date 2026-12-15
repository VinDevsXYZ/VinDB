# Native catalog snapshots

Write the catalog as **VDON**. Compile it to **one immutable .vindb file**. The file has no JSON index, per-document JSON blobs, or JSON read protocol. In-process TypeScript reads need only Node built-ins; Go is used to compile, unpack and verify. A compiled snapshot is not the mutable journal or the older three-file generation. Never overwrite an existing production or legacy .vindb file.

```text
^2 = {'kind': 'mesh', 'tags': ['studio', 'shared'], 'visible': True}

Assets(id):
  -
    id: 'hull'
    metadata: ^2
  -
    id: 'sail'
    metadata: ^2_delta({'visible': False})

Preview(id):
  -
    id: 1
    metadata: ^2
```

Save as `catalog.vdon` and run from the repo root:

```sh
npm run build:engine
node src/cli.ts pack catalog.vdon catalog.vindb
node src/cli.ts verify-packed catalog.vindb
node src/cli.ts unpack catalog.vindb restored.vdon
node src/cli.ts protect catalog.vindb catalog.vdr
```

The same three snapshot commands work directly with `bin/vindb`. Outputs must be new paths. The compiler stages, verifies, syncs and links the file into place. Protect the whole snapshot before damage, or use the unprotected file when independently rebuildable. A [protected archive](recovery.md) carries its own data copy; archived recovery and indexing are not performed during a regular lookup.

```ts
import { openPacked } from "./src/api.ts";

const db = await openPacked("catalog.vindb");
try {
    const assets = db.collection("Assets");
    console.log(db.collections, assets.count);
    console.log(assets.findUnique("hull"));
    console.log(assets.findMany(["sail", "absent", "sail"]));
    console.log(db.export()); // all collections in source order
} finally {
    db.close();
}
```

`openPackedBytes(bytes)` takes an owned copy synchronously. The wrappers `packVDON(source, newPath)`, `unpackVDON(source, newPath)`, and `verifyPacked(path)` are asynchronous. `findUnique`, `findMany` (up to 256 IDs), `records` and `export` are synchronous; missing IDs return null. No child process runs per read. The returned documents are independent copies, including when a nested structure was factored out. Text round trips preserve document values and record order, not source comments, quoting, whitespace, or original anchor numbers. Explicit deltas resolve when compiling, and the text writer can refactor shared values on unpack.

## Open a large catalog without loading every row

Use a P2 snapshot for sparse local reads. The default `pack` command continues to write P1. Both versions work with `openPacked`, `openPackedBytes`, `verify-packed`, `unpack` and byte-exact archive protection. For example:

```sh
node src/cli.ts pack-paged catalog.vdon catalog-paged.vindb
node src/cli.ts verify-packed catalog-paged.vindb
```

```ts
import { openPagedSync } from "./src/api.ts";

// Or compile once with await packPagedVDON(source, newFile).
const db = openPagedSync("catalog-paged.vindb");
try {
    console.log(db.collection("Assets").findUnique("hull"));
    console.log(db.readStats()); // verifiedPages, totalPages, bytesRead, etc.
} finally {
    db.close(); // release the descriptor and page cache
}
```

**Verification timing is a choice.** The default eager readers checksum all bytes and validate the dictionary and every index entry before returning. `openPagedSync` accepts only P2. It opens a fresh descriptor, validates the manifest and schema, and scans bounded dictionary addresses. Every touched 8 KiB body page is verified against the pinned manifest before any bytes from it are used. Shared dictionary values are decoded only on first use, or during a full export. Returned documents receive their own copies of shared nested values. An unrelated damaged page can remain undetected until touched. A damaged page throws, never returns a false miss. Run `verify-packed` before distributing files or when you need a full semantic check, including every ID and row. Digests detect accidental damage, not substitution of a file with another valid one.

Pages are private to one handle and retained until close. Replacing the path does not switch an existing handle to the new file. Reopen to see a new snapshot. Large dictionaries, many collections or whole scans reduce the startup and memory advantage. Calls are synchronous: prefer a worker thread if a page fault must not block your event loop.

## Encoding and limits

- P1 magic: `VINDBP1\n`. The file ends with the SHA-256 digest of every preceding byte. This detects accidental corruption, not an attacker replacing both file and digest. Use trusted local files. The TS reader validates this digest once on a private whole-file buffer, then validates dictionary and index layout; run `verify-packed` for a complete semantic scan of every row, ID and byte range.
- Integers in the layout use little-endian uint32. The header contains collection and dictionary counts. Shared top-level cells are stored once across collections only when they reduce total bytes. References are five bytes. Dictionary entries and UTF-8 text use a length prefix.
- In P1 each table stores its name and field list (key first), row count, data size, sorted index and typed row bytes in source order. The 12-byte index entry holds a 32-bit FNV-1a fingerprint of the typed key, a relative row offset and a row length. Binary search narrows to a fingerprint range. The reader compares **the actual typed key** to disambiguate collisions. A 16 KiB in-memory prefix table per collection avoids decoding unrelated index partitions. It does not materialize a map of documents.
- P2 starts with `VINDBP2\n`, body byte count and boundary count, followed by the SHA-256 of each consecutive body page (the last may be short), then one maximum fingerprint per 256-entry index block in collection order. A 32-byte SHA-256 over that entire manifest precedes the body. The body uses the same collection, dictionary and cell encoding, but an 8-byte index entry (fingerprint, offset) points to a canonical unsigned LEB128 row length and typed cells. Sparse lookups binary-search the boundary list, check the selected block and compare the actual ID even across a collision boundary. The eager reader builds its usual prefix table.
- Tags represent missing, null, false, true, unsigned integer, decimal literal, string, array, object, or a dictionary reference. Non-uint32 numeric literals keep their lexical representation in storage; JavaScript reads use Number semantics. Keep exact decimals and large integers as strings. String and number IDs are distinct.
- For trusted, rebuildable catalogs: 256 MiB source/packed size and 256 MiB expanded typed rows, 128 collections, 1 million total records, 1,024 fields, 16 million table cells, 16 MiB per encoded row, nesting up to 48. Compiler and full verification memory can substantially exceed file size. Eager TS reads hold the whole packed file in RAM. No live transactions, multi-host replication, authentication or production migration is implied.

## Same-machine P2 read comparison

Run `node benchmarks/packed-startup.ts` after building the engine. [Mac arm64 sample](../benchmarks/mac-arm64.packed-startup.sample.json): Node 25.2.1, SQLite 3.54.1, 54,888 synthetic documents. Every path was checked against every ID. The test balances all 120 orders of the five paths, repeated five times, after 120 untimed rounds. Startup is open through the first fully materialized hit, excluding close. It is **not** process startup or a cold-disk test: the OS cache was not purged. SQLite opens a read-only WITHOUT ROWID database and prepares its primary-key query per handle. The two layouts store JSON documents or typed columns with nested metadata as JSON.

| Read path | Open + first, median | Open + first, p95 | Warm median |
| --- | ---: | ---: | ---: |
| P2, verified on demand | 0.130 ms | 0.241 ms | 1.666 µs |
| P1, whole file | 3.042 ms | 4.820 ms | 1.166 µs |
| P2, whole file | 3.535 ms | 5.994 ms | 1.042 µs |
| SQLite, document | 0.141 ms | 0.284 ms | 8.625 µs |
| SQLite, columns | 0.148 ms | 0.332 ms | 7.083 µs |

The P2 file was **2,824,342 bytes**, including 439,104 index bytes and 11,916 manifest bytes. P1 was 2,977,130 bytes including a 658,656-byte index. P2 reads requested 20,108 bytes at open, 36,492 through the median first hit, and eventually the entire file for the all-ID check. These are application bytes, not physical disk traffic. Warm timings use 2,400 IDs over five passes after the all-ID check. The on-demand path traded some warmed speed for a much smaller initial read. Its startup lead over SQLite was narrow and may reverse elsewhere. These are immutable catalog lookups, not transaction, cache-cold or server benchmarks.

### Dictionary-heavy startup

[Paired Linux sample](../benchmarks/linux-x64.p2-dictionary-paired.sample.json): 50,000 synthetic contact rows, 10,282 shared values. Same immutable snapshot, same program, alternating 600 fresh opens per reader, OS cache not purged. Deferring dictionary materialization cut median open + first materialized hit from **1.8406 ms to 0.5632 ms**; both modes read 352,864 bytes at open. Warm medians were effectively unchanged (1.272 µs and 1.282 µs, 24,000 samples per reader). The improvement is mostly less decoding and allocation, not fewer reads. The check at open is still proportional to the number of shared values.

Reproduce against the previous reader with `node benchmarks/p2-dictionary-paired.ts BASELINE/src/packed.ts SYNTHETIC-DOCUMENTS.json`. The fixture must be a JSON array of records keyed by a unique string or safe-integer `id`. The bench prints hashes and measurements only, not records.

## Earlier P1 read comparison

Run `node benchmarks/packed.ts` after building. [Recorded sample](../benchmarks/mac-arm64.packed.sample.json): Node 25.2.1, Darwin arm64, SQLite 3.54.1; 54,888 synthetic items, all checked by ID. Ten open/first trials and five passes over 2,400 exact IDs (12,000 warm single-document reads per path). The OS cache was not flushed. SQLite uses a prepared primary-key lookup on a WITHOUT ROWID table and parses the stored document; it does not read and checksum the entire database at startup.

| Path | Median warm read | Open + first median |
| --- | ---: | ---: |
| Packed VinDB, whole snapshot in process | 1.042 µs | 2.743 ms |
| SQLite, prepared query plus document materialization | 6.666 µs | 0.198 ms |
| Previous VinDB generation via Go subprocess | 18.333 µs | 3.804 ms |
| Prebuilt Map of JSON strings with fresh parse | 1.084 µs | Not measured |
| Parsed JSON Map returning shared objects | 0.458 µs | 33.939 ms |

On this workload, packed VinDB outperformed the measured SQLite path on warmed lookups, but **SQLite opened faster**. The difference from the indexed fresh JSON result is small enough to treat as a tie, and a map of already-parsed objects has less work to do. These are application paths with different memory and durability trade-offs, not rankings of languages or engines.

The file occupied 2,977,130 bytes including the index; its protected archive was 3,386,682 bytes. The VDON source used 5,614,398 bytes, minified JSON 9,492,822 bytes, and SQLite 11,526,144 bytes. Keeping both the snapshot and a local protected archive consumes their **sum**. Repetition and field shape affect all ratios. This does not benchmark writes, joins, large working sets, or MongoDB.

## Automatic formula blocks (prototype)

The prototype in `engine/internal/formulablock` accepts a full integer column block. It tries constant, linear and quadratic formulas from three short runs, using up to 24 samples per distinct candidate to discard weak fits. It then checks each value in a surviving candidate. Keep the formula only when it saves space after counting the header and exact exceptions. It also checks exact repeating motifs, with or without a fixed drift per cycle, and exact multiplicative recurrences modulo 2⁶⁴. Otherwise use raw values or subtract the block minimum and bit-pack the differences. A point read computes just the requested value and checks a small sorted list of exceptions.

Measured on 1,024-value synthetic blocks, including headers:

| Block | Prototype baseline | Single-width delta estimate, without a seek index | Automatic |
|---|---:|---:|---:|
| Linear | 1,676 B | 20 B | 20 B |
| Quadratic | 2,700 B | 1,427 B | 28 B |
| Quadratic with four exceptions | 6,540 B | 6,670 B | 68 B |
| Full-width random integers | 8,195 B | 8,204 B | 8,195 B |

On an Apple M3 Pro, the median of three local encoder runs was 1.82 µs per random block with detection and 1.69 µs without it. These compare memory-only kernels, not import or disk-read times. The delta numbers are an estimate for one simple encoding, not a Parquet or other engine result. [Parquet's delta encoding](https://parquet.apache.org/docs/file-format/data-pages/encodings/) can use different bit widths across miniblocks.

Run `cd engine && go test -v ./internal/formulablock && go test ./internal/formulablock -run '^$' -bench BenchmarkDetector -benchmem`. The current prototype does not alter any VinDB or VDON file format. It does not fit floating-point data, promise monotonic ranges, or expose a public stable reader for external artifacts. Test real coordinate and field arrays, floating-point bit identity, and competing compressed formats before integrating it.

### Repeating and multiplicative patterns

A period of two to 32 stores one cycle and an optional drift value. The reader uses the position within that cycle and the index of the cycle. The geometric mode stores a base and multiplier and uses repeated squaring for a direct point read over a block of at most 1,024 rows. Multiplication wraps modulo 2⁶⁴; it is not floating-point exponentiation and does not accept a prime-modulus recurrence as a match. The geometric payload must be at least twice as small as the current best option to justify its extra read work.

Both modes reject nonmatches using a small fixed set of checks before verifying every value, and neither accepts exceptions. The experimental bytes can be copied out and reopened with bounds checks. There is no checksum or version marker in those isolated bytes, and no change to the published VDON or VinDB file formats.

| 1,024 generated values | Raw/bitpack | Detected |
| --- | ---: | ---: |
| Repeating seven-slot calendar | 1,164 B | 68 B |
| Four-slot motif plus fixed drift | 8,195 B | 44 B |
| Exact multiplicative sequence with wrap | 8,195 B | 19 B |

On an M3 Pro, synthetic point reads were about 2.34 ns for the calendar motif versus 4.51 ns for its bit-packed baseline; geometric reads were 5.75 ns versus 2.04 ns raw. Full-width noise stayed raw at 8,195 B, with a small encode cost for rejection (single-machine measurements, not database queries). Run `go test ./internal/formulablock -run TestNewPatterns -v` and `go test ./internal/formulablock -run '^$' -bench BenchmarkNewPatterns -count=3` from `engine`.

### NOAA sea-surface temperature: real grid, mixed result

The [NOAA ERSST v5 ASCII grid](https://www.ncei.noaa.gov/pub/data/cmb/ersst/v5/ascii/Readme) provides 180 longitudes, 89 latitudes and 12 monthly grids. The temperature field uses integer hundredths of a degree, with `-9999` for missing cells. The test decoded every original integer including missing cells. This is not a floating-point test.

| Field | Automatic | Seekable integer bit-pack | Block DEFLATE |
|---|---:|---:|---:|
| Longitude + latitude axes | 40 B | 316 B | 534 B |
| 192,240 temperature entries | 338,676 B | 338,676 B | 299,457 B |

Only the two coordinate axes selected formulas. All 188 temperature blocks fell back to ordinary bit-packing. A schema that already describes the equally spaced axes can also store them as two ranges; the advantage here is discovering the rule without that hint. Sizes are block payloads, including codec headers, and exclude the identical in-memory directory of block offsets.

Median of three Apple M3 Pro runs: two random longitude values, about 0.40 µs for formula or bit-pack and 6.48 µs for block DEFLATE. Two random temperature positions took 0.83 µs for the automatic fallback, 0.84 µs for bit-pack, and 48.30 µs for DEFLATE. Each method reads a block once when the two positions share it. Reads use the warm OS file cache, not cold device I/O. Encoding and writing the temperature field into the OS cache took 1.13, 1.09 and 12.00 ms respectively, without fsync. This tests a small local codec, not whole-database performance, Parquet or zfp.

```sh
curl -fL 'https://www.ncei.noaa.gov/pub/data/cmb/ersst/v5/ascii/ersst.v5.2020.asc' -o /tmp/ersst.v5.2020.asc
cd engine
export VINDB_NOAA_GRID=/tmp/ersst.v5.2020.asc
export VINDB_NOAA_SHA256=efbfe4c988e6961c7b49daf9ecab61d365f3e84eb500b07e3da81613a9ad207e
go test -v ./internal/formulablock -run TestNOAAExactGrid
go test ./internal/formulablock -run '^$' -bench BenchmarkNOAAExactGrid -benchtime 120ms -count=3
```

## Opt-in indexed dictionary snapshots (P4)

`node src/cli.ts pack-indexed INPUT.vdon NEW_FILE.vindb` (or `packIndexedVDON()`) creates a P4 snapshot. Use `node src/cli.ts pack-json-indexed INPUT.json NEW_FILE.vindb` or `packIndexedJSON()` to compile one directly from JSON without VDON text. `openPagedSync` opens it directly, while `openPacked`, `openPackedBytes`, and the native `verify-packed` and `unpack` commands check the full file. P2 remains the default for `pack-paged`. P4 is not supported by older binaries or by the P2-only compression or rewrite commands.

P4 uses the same uncompressed body as P2, plus an authenticated schema offset and one four-byte offset per 64 dictionary entries in the manifest. The sparse reader skips unused dictionary pages on open. On the first reference into a group, it verifies the required pages and checks that every prefix in the group fits its exact boundary. Eager readers check every group and value. The checksums detect damage and are not signatures.

On an M3 Pro with Node 25.2.1, one synthetic 500,000-row catalog and 100,000 dictionary entries used 6,260 extra bytes of manifest metadata. Median fresh handle plus first full record fell from 7.30 ms to 0.30 ms, and p95 fell from 9.36 ms to 0.53 ms. The median number of reads was 943 versus 8. The OS cache was warm, 70 opens per format, alternating order. p99 for P4 was 1.10 ms. Warm lookup p95 rose from 2.08 to 2.54 µs on this high-cardinality fixture; the startup improvement is not a blanket read speedup. A separate 25,000-entry experiment was 1.76 versus 0.17 ms median. Reproduce with `node benchmarks/paged-index-paired.ts BASELINE/src/packed.ts 500000 100000 p4`; use a baseline containing the same existing P2 read optimizations.

After merging the direct compiler, a separate replay on the same 500,000-row fixture measured 7.27→0.27 ms median and 9.11→0.49 ms p95 for fresh handles. Warm point p95 was 2.21→2.33 µs. A dictionary-light workload dominated by opening many separate files will not necessarily see this gain.

### Large single-file snapshot (P5 preview)

Use the large builder for a single collection whose immutable snapshot is wider than P4's limits. This is **one** `.vindb` file, not a folder of shards. Feed it a UTF-8 NDJSON file (one JSON record per line) so the compiler doesn't have to load the whole input into memory:

```sh
bin/vindb pack-large-jsonl orders.jsonl orders.vindb Orders id
bin/vindb verify-large-packed orders.vindb
```

```ts
import { openLargePagedSync } from "@vindevs/vindb";

const db = openLargePagedSync("./orders.vindb");
try {
  const orders = db.collection("Orders");
  console.log(orders.count, orders.findUnique(123));
  console.log(orders.findMany([123, 456], { strategy: "index" }));
} finally {
  db.close();
}
```

Applications can call `packLargeJSONL(source, destination, {collection, idField})` and `verifyLargePacked(path)` directly. The builder uses 1 to 8,192 internal segments. It keeps one segment when the source fits the row, expanded-cell and staging byte budgets. The hashed typed ID selects a segment; missing IDs don't trigger a scan of the other segments, and a hash match doesn't substitute for the original ID. `iterateRecords()` traverses segment order, materializing one segment at a time; it does **not** preserve the original interleaved NDJSON order. Point lookup and batch results are independent of scan order.

The checksummed directory uses 64-bit segment offsets and binds each P4 manifest hash. The lazy reader keeps one file handle, verifies pages before use, and bounds page, index and dictionary caches within each open segment. The default segment cache is eight (configurable from 1 to 16). A full native verify checks all rows and their partition placement. The builder validates the staged file before publishing it; it does not overwrite an existing destination.

The earlier P1–P4 APIs and on-disk limits are unchanged. P5 has a finite, validated directory (up to 8,192 segments, each up to P4's 256 MiB and 1 million rows, with tighter builder budgets). It streams the source through temporary files, so leave disk space for the input, spools and output. Per-segment work memory can still be substantial. Wide, very large, or unusually skewed inputs that cannot fit those budgets fail cleanly. This preview doesn't make journals mutable at that scale, support several collections in one P5, or turn a single file into a distributed database.

Run the real 1,000,003-row integration test with `npm run build:engine && VINDB_LARGE_SCALE=1 node --test tests/packed-large.test.ts`. It verifies all rows through the native verifier and checks exact lookups, typed IDs, null versus missing, and both batch strategies through the public reader. A separate sparse fixture checks an actual read past the 32-bit file offset boundary; it does not represent a full multi-gigabyte benchmark.

For a longer run, use `GOMAXPROCS=2 node benchmarks/packed-large.ts 10000000 2`. On an M3 Pro the benchmark built and verified 10 million synthetic two-field records in 30.22 s. The snapshot was 190.90 MB with 16 segments. Across two alternating 20,000-lookup trials with a warm OS cache, keeping all 16 segment readers cut p95 from 69–92 µs to 22–23 µs, and reduced segment reader initializations from 10,084 to 16. The larger cache retains more state; the default is unchanged. See the [recorded results](../benchmarks/performance-candidate-results/p5-cache-10m-m3pro.json). This is a single-file cache comparison, not evidence in favor of external shards or a SQLite comparison.


P5 also keeps a per-open cache of already-verified segment manifests, separate from the active segment readers. If the segment count fits in the configured reader cache, the extra cache is not used. Otherwise it is limited to 512 manifests and 16 MiB of manifest bytes. Reopening an evicted reader can reuse those bytes, but its body pages are read and checked again against the original trusted hashes. This does not share bytes across file handles or copy whole segments into the metadata cache. `stats()` reports manifest loads, cached manifest count and manifest bytes separately from segment opens.

In the [paired 6-million-row run](../benchmarks/performance-candidate-results/p5-metadata-6m-m3pro.json) on an M3 Pro, the same 12,000 IDs were issued to each reader in three alternating-order trials with warm OS cache. With one active segment, p95 was 73–76 µs before vs 37–39 µs after (rounded). With two, it was 73–74 µs vs 39–42 µs. When all eight segments fit in the active-reader cache, both lanes were at 20–21 µs. Manifest loads fell to eight, retaining 539,684 bytes in the smaller-cache runs and no extra bytes when all eight readers fit. These results are for this synthetic fixture and do not predict 200-million-row timings.

```sh
GOMAXPROCS=2 node benchmarks/paired-p5-metadata.ts /path/to/32dc218/src/api.ts 6000000 3
```

#### Making P5 reader eviction cheaper

On little-endian machines P5 reads block boundaries straight from the checked manifest. It checks their order once per manifest load. Each active reader keeps its collection binding. When there are more segments than readers, the page and index caches each start with a compact list and switch to direct indexing on the ninth distinct entry. When all segments fit, indexing is direct from the start. The FIFO limits stay at 96 pages and 128 blocks per reader. Evicting a reader drops its body pages. Reopening it still verifies every page it reads.

The table shows the median of five trials’ p95 lookup latencies in microseconds. The baseline is `7c896ed`, which already caches manifests. The runner calls the new lane `metadata`. Each pair used fresh readers, a warm OS cache and the same 12,000 seeded IDs. Trial order alternated. Every returned ID and value was checked. These are synthetic two-field records on a shared Linux x64 host running Node 24.24.0, not cold-disk or 200M results.

| Records (raw trials) | One active reader | Two active readers | Eight readers (all fit) |
| --- | ---: | ---: | ---: |
| [2.1M, 4 segments](../benchmarks/performance-candidate-results/p5-slots-2100k-linux.json) | 91.75 → 89.99 | 91.87 → 69.10 | 49.99 → 51.22 |
| [6M, 8 segments](../benchmarks/performance-candidate-results/p5-slots-6m-linux.json) | 111.16 → 75.68 | 111.53 → 74.00 | 56.61 → 50.85 |

The number of reader opens did not change. At 6M, both versions opened readers 10,518 times with one slot and 9,004 times with two, retaining 539,684 manifest bytes in both cases. At 2.1M those counts were 9,029 and 6,027, with 188,976 bytes. Neither version kept extra manifests when all readers fit. The smaller one-slot case shows why the median alone is insufficient: the median of trial p50s improved from 45.23 to 32.39 µs but the median of trial p99s rose from 148.05 to 200.78 µs. There is no uniform tail-latency win.

```sh
GOMAXPROCS=2 node benchmarks/paired-p5-metadata.ts /path/to/7c896ed/src/api.ts 2100000 5
GOMAXPROCS=2 node benchmarks/paired-p5-metadata.ts /path/to/7c896ed/src/api.ts 6000000 5
```
