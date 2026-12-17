# Game catalog pilot and database benchmark

Run on a disposable checkout using Node 22.18+ and Go:

```sh
npm run build:engine
node benchmarks/catalog.ts 54888
```

The fixture is deterministic and entirely synthetic. The pilot compiles game asset metadata (meshes, materials, audio, tags, version, price) into a VinDB snapshot, then verifies every item and a missing ID through the TypeScript read path. This is a rebuildable catalog, not a live VinDevs migration or a source of truth for money or messages.

## Add the MongoDB comparison

Use only a throwaway server. The runner accepts a loopback port (not a production URI), creates a unique synthetic database, and drops that database at the end. For example, on a host with Docker:

```sh
docker run --rm -d --name vindb-bench-mongo -p 127.0.0.1:37017:27017 mongo:8.0
docker exec vindb-bench-mongo mongosh --quiet --eval 'db.runCommand({ping:1})'
deps="$(mktemp -d)"
npm install --prefix "$deps" --no-audit --no-fund mongodb@6
NODE_PATH="$deps/node_modules" VINDB_BENCH_MONGO_PORT=37017 node benchmarks/catalog.ts 54888
docker stop vindb-bench-mongo
rm -rf "$deps"
```

Wait for the ping to pass before running the benchmark. The optional driver lives outside VinDB and is not a runtime dependency of the engine. Capture the server, client, OS and filesystem versions when publishing results. For rigorous comparisons, pin the MongoDB image by digest and run on the same native host/filesystem; Docker VM overhead on macOS can affect MongoDB results.

## What is comparable

All engines store the same records and use the same deterministic sequence of indexed exact-ID requests. Missing IDs and full document equality are checked. Setup/import time includes index construction and each engine's documented write path: VinDB generation compilation, SQLite one full-sync transaction, MongoDB ordered batches with acknowledged journaled writes. This is **not** equal transactional semantics or a write-throughput comparison.

Startup numbers include opening the client's read path plus a first read (30 samples); warm numbers reuse that handle (1,200 samples). VinDB launches a Go child, SQLite runs in-process, and MongoDB connects to an already-running loopback service. The OS cache is not purged. These are application access costs, not intrinsic engine-only latency. File sizes count all VinDB generation files and the whole SQLite database; MongoDB reports allocated database storage plus indexes, not journals or server footprint. No durability, concurrent-write, aggregation, or live migration claim follows from this read benchmark.

## Recorded macOS arm64 sample

[Full output](mac-arm64.sample.json) (54,888 records, Node 25.2.1):

| Test | VinDB | SQLite |
| --- | ---: | ---: |
| Files incl. indexes | 8,017,055 bytes | 11,526,144 bytes |
| Open + first read p50 | 3.407 ms | 0.058 ms |
| Warm exact-ID p50 | 0.183 ms | 0.007 ms |

This fixture used about 30% less storage in VinDB; SQLite was faster at both read measurements. MongoDB was not installed on the test system, so there is no MongoDB number.

## Durable two-document update benchmark

Run `node benchmarks/durable.ts` after building the engine. This compares the transactional journal (not the read-only VDON generation) with SQLite WAL + FULL sync on 200 acknowledged updates of two documents and one secondary index. It verifies the final state after reopening both stores. [Recorded macOS output](mac-arm64.durable.sample.json): about 2.98 ms vs 3.03 ms median for VinDB and SQLite respectively. That small gap is not evidence of a performance lead. The VinDB log was 33,206 bytes vs 16,384 bytes for SQLite after close. This tiny database does not test compaction, throughput at scale, concurrent writes, or MongoDB durability.

## Why SQLite won single reads

The original benchmark opened a new reader every 40 warm requests. Reproducing its ID sequence and SHA-256 partition function shows **1,109 of 1,200** "warm" requests first touched a partition in that process. A first touch reads, checksums, and decodes the whole JSON partition (about 215 index entries on average). Then VinDB reads and verifies a row, expands its notation, and sends the result through the Node ↔ Go pipe. SQLite's prepared primary-key query runs in the Node process. Smaller files do not eliminate this work.

After `npm run build:engine`, run `node benchmarks/read-path.ts` for a fully warmed long-lived reader with the same 54,888-document fixture and 2,400 exact IDs. [Sample output](mac-arm64.read-path.sample.json), microseconds:

| Read path | Median |
| --- | ---: |
| VinDB Go lookup only | 2.50 µs |
| VinDB TypeScript, one ID | 14.42 µs |
| VinDB TypeScript, batch of 40 | 237.46 µs per batch, 5.94 µs amortized per row |
| SQLite TypeScript, one ID | 7.54 µs |

The pure Go figure excludes query serialization and IPC, so it is diagnostic, not a direct contest. A batch favors throughput; an individual caller waits for the full batch. Do not compare amortized batch throughput to single-request latency as a speedup claim across engines. Not a MongoDB comparison.

## Ordered-leaf snapshot preview

From the root of a fresh VinDB clone, compare the historical P5 engine with the checked-out pattern engine:

```sh
git worktree add --detach ../vindb-p5-baseline 98d2f0238473110304e3c8f08ac06ae8d901d3b2
(cd ../vindb-p5-baseline && npm run build:engine)
npm run build:engine
GOMAXPROCS=2 node benchmarks/ordered-leaf-paired.ts --smoke ../vindb-p5-baseline .
GOMAXPROCS=2 node benchmarks/ordered-leaf-paired.ts ../vindb-p5-baseline . 12288 3
```

This compares the current pattern implementation, not the frozen historical candidates below. Record the candidate checkout's commit alongside any new result.

The runner builds and counts the entire snapshot, including indexes, then times native verification and export separately. Each fresh-process sample splits Node import, reader open, first read and total elapsed time. The long-lived row and field samples each issue the same 2,048 seeded IDs after warming the same handle. The P5 field result comes from reading the row and projecting the requested field; the pattern reader requests that field directly. P5 reads in the Node process; the pattern API sends requests to a persistent Go process over stdio. This is an application-level comparison, not a ranking of the two decoding kernels.

The synthetic fixtures cover dense regular IDs, scattered IDs with mostly regular values and exceptions, unrelated SHA-256-derived values of comparable widths, and mixed typed values. The runner checks all exported rows, source order in the new format, exact typed IDs and field presence. It also checks the published CLI, requires the default P5 output to remain byte-identical, and reads that file with the candidate.

The first pilot used P5 from `9eea22f` (the same source tree is reachable as `98d2f023`; the benchmark checkout differs only in benchmark files) and an isolated frozen pattern implementation `0c1063c` with eight active leaves. Both readers ran on the same shared Linux x64 host with a warm OS cache. The [4,097-row run](performance-candidate-results/ordered-leaf-public-4097-linux.json) and the [12,288-row run](performance-candidate-results/ordered-leaf-public-12288-linux.json) completed three alternating-order trials per fixture. At 12,288 rows the new file was 46% smaller for regular, 34% for scattered, 19% for unique and 17% for mixed records (rounded). These sizes include both row and routing data; the unique-data result does not establish discovery of random patterns.

This version did not beat P5 for steady-state latency. With 4,097 rows (five leaves) the median of trial warm field p95s was 44–61 µs across the four pattern workloads versus 2.9–3.9 µs for P5. At 12,288 rows (12 leaves), it was 684–846 µs versus 14.6–17.4 µs. The old pattern cache has eight slots, so even warming the handle leaves misses on the larger fixtures. Both runs verified every result, but neither establishes cache-cold, mutable database, or 200-million-row performance.

The [64-slot candidate run](performance-candidate-results/ordered-leaf-tuned-12288-linux.json) repeats the 12,288-row comparison with commit `0a5ad11`. It keeps the 32 MiB cap on **packed bytes** in the leaf cache, but lets more small leaves fit under that cap. This does not imply the same actual RAM usage. The byte counts stayed the same. End-to-end results through the public read APIs were:

| Fixture | P5 bytes | Pattern bytes | P5 field p95 (µs) | Pattern field p95 (µs) |
| --- | ---: | ---: | ---: | ---: |
| Regular | 1,715,156 | 931,600 | 15.85 | 55.96 |
| Scattered | 1,714,144 | 1,135,622 | 26.22 | 117.10 |
| Unique | 1,715,156 | 1,395,654 | 17.92 | 68.76 |
| Mixed | 1,507,615 | 1,246,029 | 14.17 | 58.68 |

In this run pattern file builds were faster, but standalone verification and export were slower. The first verified read after opening was faster, but the native worker took longer to start, so this is not a first-result latency win. The single-field path remains slower than in-process P5. Later changes to other entry points were not part of this comparison.

The original pattern commits `0c1063c`, `d9dbe5c` and `0a5ad11` are not reachable from the public default branch. They identify the historical runs; a fresh clone does not provide those checkouts. Do not substitute the current pattern engine and treat it as an exact reproduction.

If you already have the original sources, isolate the cache change from format and transport by comparing `d9dbe5c` with `0a5ad11`:

```sh
GOMAXPROCS=2 node benchmarks/ordered-leaf-paired.ts --cache-pair /path/to/d9dbe5c /path/to/0a5ad11 12288 3
```

In the [same-file cache run](performance-candidate-results/ordered-leaf-cache-12288-linux.json) each format fixture had 12 leaves. Both readers fully verified and read the same immutable bytes. The median trial p95 for field reads dropped from **698–1,000 µs** across the four fixtures to **72–96 µs**, an 88–93% reduction. The effect is specific to removing repeated leaf opens when more of these small leaves fit. This is not a ratio against P5, not a change in file size, and not a promise for files whose leaves still exceed the cache.
