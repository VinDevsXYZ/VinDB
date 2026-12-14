# VinDB scaling benchmark | mock contacts

**Input:** 50,000 original mock records, 10,683,843 bytes. SHA-256: `d9739d8865eacfe0110cdc38c1f9a62281d97783d7d0212242fc846175edf80a`.
**Host and engines:** linux x64, AMD EPYC 9V74 80-Core Processor, kernel 6.18.64, Node v24.24.0, SQLite 3.54.1, PostgreSQL 17.6 (pg 8.16.3), MongoDB 7.0.14 (driver 6.20.0).
**VinDB:** Candidate reader commit `de41388dfa1c0c4415b58ce153dc6cc846b8bd53`; verified Linux P2 compiler binary SHA-256 `44f505ceeb67164df715e940e8458fff8ad4bb18e4189b25d1d9b5cc43659303`. This binary is from the earlier P2 matrix with identical pack/format code paths. No production changes.

The 5k tier is the original prefix and 50k is the untouched file. The 200k and 500k tiers cycle the original payloads under new numeric IDs. A separate 500k pass creates deterministic, different synthetic emails and phone values for the additional records while keeping the same other distributions. It is a compression sensitivity check, not a dataset of half a million individually authored records.

## Single warm hit (µs), p50

| Rows | VinDB | SQLite | SQLite mmap | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 1.993 | 5.518 | 5.087 | 47.291 | 279.582 |
| 50,000 | 2.604 | 6.630 | 5.479 | 43.115 | 292.010 |
| 200,000 | 2.914 | 7.010 | 5.568 | 49.545 | 288.335 |
| 500,000 | 3.946 | 7.060 | 5.969 | 58.678 | 296.648 |
| 500,000 diverse | 3.796 | 7.041 | 6.029 | 58.257 | 294.605 |

## Single warm hit (µs), p95

| Rows | VinDB | SQLite | SQLite mmap | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 11.607 | 16.625 | 15.974 | 131.739 | 381.976 |
| 50,000 | 4.447 | 13.410 | 8.092 | 139.029 | 498.532 |
| 200,000 | 5.929 | 18.048 | 15.183 | 127.903 | 367.975 |
| 500,000 | 14.502 | 18.247 | 17.527 | 162.655 | 470.280 |
| 500,000 diverse | 16.515 | 13.450 | 14.913 | 175.715 | 445.312 |

## Fresh handle to first decoded document (ms), p50

| Rows | VinDB | SQLite | SQLite mmap | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 0.609 | 0.233 | 0.123 | 5.367 | 3.460 |
| 50,000 | 2.033 | 0.208 | 0.113 | 4.915 | 2.640 |
| 200,000 | 16.981 | 0.285 | 0.137 | 5.298 | 3.000 |
| 500,000 | 17.626 | 0.266 | 0.129 | 5.231 | 3.062 |
| 500,000 diverse | 2.317 | 0.231 | 0.123 | 5.065 | 2.946 |

## Fresh handle to first decoded document (ms), p95

| Rows | VinDB | SQLite | SQLite mmap | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 1.581 | 0.429 | 0.297 | 8.142 | 6.316 |
| 50,000 | 3.957 | 0.436 | 0.320 | 8.029 | 3.927 |
| 200,000 | 19.918 | 0.559 | 0.399 | 7.897 | 4.028 |
| 500,000 | 22.053 | 0.368 | 0.395 | 8.341 | 4.373 |
| 500,000 diverse | 3.635 | 0.448 | 0.354 | 9.493 | 7.286 |

## Batch of 32 decoded documents (µs total), p50

| Rows | VinDB | SQLite | SQLite mmap | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 34.753 | 62.144 | 77.387 | 265.160 | 533.265 |
| 50,000 | 49.485 | 87.933 | 68.253 | 298.381 | 586.555 |
| 200,000 | 63.716 | 199.961 | 67.692 | 379.472 | 609.970 |
| 500,000 | 113.762 | 116.345 | 99.941 | 456.940 | 646.715 |
| 500,000 diverse | 188.715 | 111.899 | 92.459 | 392.753 | 658.433 |

## Batch of 32 decoded documents (µs total), p95

| Rows | VinDB | SQLite | SQLite mmap | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 106.821 | 176.817 | 202.635 | 330.188 | 728.108 |
| 50,000 | 118.859 | 175.124 | 149.205 | 503.289 | 1,226.270 |
| 200,000 | 152.860 | 305.280 | 196.907 | 587.246 | 793.137 |
| 500,000 | 431.761 | 180.242 | 192.420 | 675.639 | 926.367 |
| 500,000 diverse | 443.028 | 215.875 | 197.588 | 549.719 | 1,024.746 |

## Storage (decimal MB)

| Rows | json | VDON | VinDB | SQLite | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|---:|---:|
| 5,000 | 0.82 | 0.84 | 0.47 | 0.90 | 1.34 | 0.39 |
| 50,000 | 8.28 | 7.89 | 4.15 | 8.94 | 12.88 | 3.83 |
| 200,000 | 33.27 | 29.19 | 11.52 | 35.84 | 51.37 | 15.81 |
| 500,000 | 83.34 | 68.72 | 24.78 | 89.75 | 128.35 | 39.40 |
| 500,000 diverse | 84.62 | 81.20 | 43.91 | 92.91 | 131.03 | 42.89 |

## Initial build or load (seconds)

| Rows | VinDB | SQLite | PostgreSQL | MongoDB |
|---:|---:|---:|---:|---:|
| 5,000 | 0.360 | 0.011 | 0.037 | 0.097 |
| 50,000 | 3.128 | 0.087 | 0.322 | 0.301 |
| 200,000 | 11.230 | 0.327 | 1.340 | 1.337 |
| 500,000 | 28.493 | 0.940 | 2.963 | 3.003 |
| 500,000 diverse | 30.069 | 0.802 | 3.083 | 3.041 |

## How to read the results

- At each tier, all engines received the same fields, IDs and lookup sequence. Counts were checked, the complete VinDB snapshot verified with its native verifier, and every sampled hit, miss and 32-document batch compared against the in-memory JSON oracle.
- Each tier and engine measured 100 fresh opens, 3,000 timed warmed hits, 400 misses and 200 32-hit batches after warmup. Order was rotated; lookups were sequential; cache was not flushed. p95 is roughly the time under which 95% of samples fell.
- VinDB and SQLite are embedded with a local file. PostgreSQL and MongoDB used already-running standalone loopback services; their numbers include client/protocol/decoding overhead. PostgreSQL used prepared indexed lookup on an integer key and held a persistent connection in warm tests. MongoDB used its built-in numeric _id index and a one-connection warm pool. Fresh handle is not daemon boot or a cold-disk test.
- SQLite stored the document as JSON text and used an INTEGER PRIMARY KEY; the mmap variant used the same file, with memory mapping enabled. Batch queries use SQLite IN, PostgreSQL ANY, MongoDB $in and 32 indexed reads in VinDB. Client results are decoded in each case.
- File lengths are reported for embedded engines. PostgreSQL reports allocated table, indexes and TOAST; MongoDB reports checkpointed allocated collection plus indexes. Neither server's figure includes WAL, journals or the server itself. These are useful dataset footprint indicators, not equal backup or infrastructure costs.
- Initial build timings have different semantics: VinDB compiles JSON through VDON into a readable snapshot; SQLite and PostgreSQL load inside a transaction and MongoDB bulk inserts with journal acknowledgement. VinDB full verification ran separately; PostgreSQL ANALYZE and MongoDB forced checkpoint were outside their load time.
- At 500k with varied contact values, VinDB read 522,776 bytes across the verified manifest and 42 payload pages just to open. The reader still eagerly decodes its shared-value dictionary, which is a concrete startup path to profile; this run did not time individual functions.
- Four sizes can expose a trend, not prove a complexity class. This run does not measure live concurrent writes, replication, large scans, complex joins, distributed performance or working-set memory.

## Reproduce

Place `mock-scale.ts` into the benchmark directory of the VinDB candidate checkout, build the compiler with `npm run build:engine`, and use Node 24. Install pg 8.16.3 and mongodb 6.20.0 in a disposable directory and point NODE_PATH to its node_modules. The script expects **local, disposable only** PostgreSQL 17.6 on 127.0.0.1:35432 (database vindb_bench, user vindb, benchmark password local-matrix-only), and MongoDB 7.0.14 on 127.0.0.1:37017. See the candidate repo's benchmarks/matrix.md for Docker examples.

From that checkout:

```sh
RESULTS="$PWD/results.json" node --max-old-space-size=3500 benchmarks/mock-scale.ts /absolute/path/to/data.json 5000,50000,200000,500000
DISTINCT_CONTACTS=1 RESULTS="$PWD/diverse.json" node --max-old-space-size=3500 benchmarks/mock-scale.ts /absolute/path/to/data.json 500000
```

The original data is not included in this bundle. The inputs stay local; the outputs contain only timings, counts and size information.
