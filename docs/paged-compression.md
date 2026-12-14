# Optional compressed snapshots (VINDBP3)

Choose P2 for an uncompressed page read, or P3 for a smaller directly queryable file. Both store the same typed rows, indexed IDs, and page hashes. This is not a change to VDON text syntax or to the default pack/rewrite formats.

```sh
npm run build:engine
node src/cli.ts pack-paged catalog.vdon catalog.vindb
node src/cli.ts compress-paged catalog.vindb catalog-smaller.vindb
node src/cli.ts verify-packed catalog-smaller.vindb
node src/cli.ts expand-paged catalog-smaller.vindb catalog-restored.vindb
cmp catalog.vindb catalog-restored.vindb
```

Compression and expansion create new files and verify the result before publishing; neither modifies its source or replaces an existing destination. If compression cannot produce a smaller file, it refuses the conversion, so retain the original. Older VinDB versions can read the restored P2. Use `openPagedSync` to look up records in either P2 or P3 with bounded per-page reads. Use `openPacked` or `verify-packed` to verify the entire file. Use `unpack` to export VDON. The guarded `rewrite` and `rollback` commands still operate only on P1/P2; expand P3 to a new P2 before planning a mutable deployment or rewrite.

The P3 header records logical body length and fence count. The manifest stores SHA-256 hashes of its logical 8 KiB pages, an array of little-endian uint32 end offsets of corresponding stored pages, then original index fences and a SHA-256 digest of the whole manifest. When a stored page is shorter than its expected decoded length, decode one bounded RAW DEFLATE stream; otherwise the page is stored raw. Compressed input must end exactly at the stream end and decode to the exact expected length. Each decoded page must match its original digest before it reaches the reader cache. File lengths, page counts, offsets and decompression outputs are bounded. Integrity hashes are not signatures; they do not authenticate an adversarial writer. Corruption recovery still requires a separate protected archive or backup.

For reproducible footprint and latency measurements, run `node benchmarks/packed-compression.ts`. The harness checks the same 54,888 record IDs and documents across both paths over deterministic warmup and measurements, plus exact restoration of original P2 bytes. The first-document timing includes opening a new reader and reading/decoding its required pages. Warm timings reuse a reader, and both include verification of any newly touched pages. This is not a cold OS cache test. Whole-file gzip is a distribution-only control, not a searchable format or parity backup.

## Observed footprint and latency

One [Linux x64 / Node 24.24.0 run](../benchmarks/linux-x64.packed-compression.sample.json), with 54,888 documents per fixture:

| Fixture | P2 bytes | P3 bytes | Whole-file gzip-9 bytes (not queryable) | p50 open + first hit, P2 → P3 | p50 warmed lookup, P2 → P3 |
|---|---:|---:|---:|---:|---:|
| Catalog, repeated metadata | 2,824,342 | 828,461 (−70.7%) | 774,800 | 0.162 → 0.379 ms | 2.533 → 2.183 µs |
| Same catalog + unique SHA-256 text per record | 6,626,408 | 2,980,261 (−55.0%) | 2,959,314 | 0.188 → 0.419 ms | 3.706 → 3.616 µs |

The compact variant has a real first-read decompression cost even though it reads less from disk. On these small synthetic fixtures, warmed medians were close after the reader had already verified and cached relevant pages. Compression benefit is data-dependent; these are not production guarantees or evidence that P3 improves read latency.
