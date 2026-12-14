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
