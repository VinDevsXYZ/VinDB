# Where VinDB can beat SQLite, PostgreSQL, and MongoDB

## Pick a workflow, not a blanket claim

Lead with **offline game catalogs, prices, configuration, and app manifests that ship with the app**: edit a VDON source, compile and verify it, publish atomically, open it locally, retrieve decoded records, and restore or roll back exactly. That combines capabilities the current project actually has. A warm exact-key read win does not establish parity in arbitrary queries, multiwriter transactions, server availability, or transactional durability. Do not use the snapshot benchmark to recommend VinDB for balances or other live systems of record.

| Competitor | What alpha.4 tells us | What to measure next |
| --- | --- | --- |
| SQLite | Linux open-to-first was 0.765 ms vs SQLite 0.417 ms. Mac tests were close and flipped with the fixture and procedure; SQLite's embedded startup is the hardest category. | Compare default, prepared WITHOUT ROWID, mmap-enabled, and immutable modes only where files are actually immutable. Measure application open, first materialized record, and session totals, not just warmed reads. |
| PostgreSQL 17.6 | P2 delivered 4.14 µs vs 203 µs per warm read on the same Linux host. The PostgreSQL path included service transport and decoding. A fresh client includes protocol startup, authentication and preparation; not server boot. | Compare fresh, pooled and already-prepared handles. Compare batches of 1/32/256 with a single indexed array query. Match real nested filters against a suitable expression index. PostgreSQL's MVCC and indexing are real advantages for live concurrent work. |
| MongoDB 7.0.14 | P2 delivered 4.14 µs vs 839 µs per warm read on the same Linux host via the documented local client paths. Does not establish a storage-engine advantage. | Compare reused clients and batched requests; keep client time and server read counters separate. Compare queryable data+indexes after a checkpoint, and compare compact VDON backup against an equivalent compressed MongoDB dump separately. WiredTiger already offers caching, compression, checkpoints and journaling. |

Primary references: SQLite [WITHOUT ROWID](https://www.sqlite.org/withoutrowid.html), [mmap](https://www.sqlite.org/mmap.html), [immutable URI](https://www.sqlite.org/uri.html), [disk sync](https://www.sqlite.org/pragma.html#pragma_synchronous), [failure testing](https://www.sqlite.org/testing.html); PostgreSQL [protocol flow](https://www.postgresql.org/docs/current/protocol-flow.html), [prepared statements](https://www.postgresql.org/docs/current/sql-prepare.html), [array comparisons](https://www.postgresql.org/docs/current/functions-comparisons.html), [expression indexes](https://www.postgresql.org/docs/current/indexes-expressional.html), [MVCC](https://www.postgresql.org/docs/current/mvcc-intro.html); MongoDB [pools](https://www.mongodb.com/docs/drivers/node/current/connect/connection-options/connection-pools/), [server counters](https://www.mongodb.com/docs/manual/reference/command/serverstatus/), [compressed dump](https://www.mongodb.com/docs/database-tools/mongodump/), [WiredTiger](https://www.mongodb.com/docs/manual/core/wiredtiger/), [transactions](https://www.mongodb.com/docs/manual/core/transactions/), [replication](https://www.mongodb.com/docs/manual/replication/).

## Change tested: keep verified index blocks, not decoded objects

The candidate keeps a private reference to each validated index block for the life of the snapshot reader. It preserves the page hash and the exact typed-key comparison, returns independent documents, and drops block references on close. Blocks fully inside one page borrow its verified buffer; only boundary-spanning blocks need a contiguous copy. No storage format or checksum changes.

Two paired Mac runs used the same 54,888 documents, 480 opens per implementation and 19,200 warm reads per implementation per run (80% hits, 20% misses). They cover default SQLite and an explicit 256 MiB mmap setting. Results are medians unless noted.

| Metric | alpha.4 P2 | Block-cache candidate | SQLite default | SQLite mmap |
| --- | ---: | ---: | ---: | ---: |
| Warm hit, p50 | 1.50–1.54 µs | **1.13 µs** | 6.46–6.54 µs | 5.17–5.21 µs |
| Warm hit, p95 | 2.04–2.08 µs | **1.50–1.54 µs** | 8.62–8.71 µs | 6.92–6.96 µs |
| Warm miss, p50 | 0.92–0.96 µs | 0.88 µs | 4.17–4.29 µs | 3.67–3.71 µs |
| Open + first, p50 | 0.057 ms | 0.055 ms | 0.053–0.054 ms | 0.059–0.061 ms |

The new path is roughly 25–27% lower latency on warm hits. Default SQLite still narrowly won this open-to-first test, and the candidate's opening tail changed direction between runs. Do not claim a startup win. OS cache was not flushed, all readers were in one process, and the candidate has not run against PostgreSQL/MongoDB or on Linux. Raw [run 1](../benchmarks/mac-arm64.p2-cache-paired.run1.json) and [run 2](../benchmarks/mac-arm64.p2-cache-paired.run2.json). Reproduce after building with `node benchmarks/p2-cache-paired.ts /path/to/alpha4/src/packed.ts` where alpha.4 is commit `2bcf9d6`.

## Acceptance tests before claiming the win

1. **Startup:** Profile header/manifest reads, bytes verified, prefix bytes carried forward, dictionary decoding and allocations. Test a bounded coalesced read and lazy decoding while verifying every byte before use. Measure fresh-process and cold-filesystem runs separately. Require repeatable tail-latency gains on Mac and Linux; don't infer a true cold win from cached files.
2. **Whole sessions:** Measure edit-to-publish and open-to-last-result for 1, 10, 60, 500 and 12,000 reads. Vary key sizes, record shape, locality, hit rates, and datasets larger than memory. Use identical decoded records and misses; report p50/p95/p99, peak RSS and bytes read. At the old Linux medians, crossing SQLite by roughly 57 additional hits was a model, not an observed session result.
3. **Update and recovery:** Measure changed bytes, downtime, and recovery for 1, 100, and 10% changed records. Prototype smaller immutable segments only if full publish is the bottleneck. Preserve verified old-or-new publication, pinned readers, exact rollback, and independent backups. Compare rebuildable archives separately from immediately queryable files. Test write/sync errors and hardware or equivalent power-loss semantics before broader safety claims.
4. **Publish claims per workload:** Require repeatable wins on representative public, synthetic or consented datasets, with raw outputs and executable commands. Match batches and filters fairly. Avoid a global Bloom filter until misses justify its startup/space cost. Do not claim universal superiority on the strength of a single workload.
