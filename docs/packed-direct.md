# Direct P2 compilation

Compile a JSON catalog straight into the same read-only, page-verified P2 format used by `pack-paged`:

```sh
node src/cli.ts pack-json-paged catalog.json catalog.vindb
```

Input is an array of catalog objects, for example `[{"collection":"Contacts","idField":"id","records":[{"id":1,"name":"Ada"}]}]`. TypeScript callers can use `packPagedJSON(source, destination)`. There is no VDON intermediate, and no format or reader update is needed. The compiler still validates the staged bytes, every page and cell, and exact key/index coverage before publishing. New files never overwrite an existing destination.

The same compiler speeds up existing VDON imports: common integers, booleans and plain strings go straight to typed cells, packed cells share a contiguous buffer, and staged verification avoids reconstructing JSON maps for scalar records. Escaped and nested values still take the established decoding path. The current importer materializes the raw record catalog and the typed output in memory; it is not a streaming importer or a mutable-store build. Distinct decimal spellings such as `1e-5` and `0.00001` can give logically equal values but a different binary representation.

## Measured build times

Apple M3 Pro, 500,000 deterministic synthetic contact records with eight fields, two alternating trials:

| Input and compiler | Native compile and staged validation |
| --- | ---: |
| Existing VDON, `044fdaa` | 3.97–4.93 s |
| Same VDON, new compiler | 1.79–2.50 s |
| Existing JSON, new direct compiler | 1.86–2.23 s |

The older route first took another 3.75 s to format and write VDON from the same in-memory records. Input preparation is excluded from the three compile timings. All six outputs had the same 36,631,935 bytes and SHA-256 digest. Every output was independently verified and sampled through the public indexed reader. This is a new fixture, not the earlier 28.49 s workload or a latency claim about queries.

```sh
node benchmarks/packed-direct.ts /path/to/044fdaa-vindb bin/vindb 500000 2
```

## Peak process memory

Measured on an M3 Pro with Go 1.24.4 and Node 25.2.1. This is the same deterministic 500,000-contact fixture, with three rotated trials per lane and two Go scheduler threads. The clock includes the native compiler, staged verification and publication. It excludes generating the inputs and separately checking the completed output. Peak RSS covers the compiler process, not the Node runner or system page cache.

| Compile path | Median time | Median peak RSS |
| --- | ---: | ---: |
| Existing VDON → P2, `044fdaa` | 5.98 s | 1,735 MiB |
| Same VDON → P2, `c596e23` | 2.05 s | 885 MiB |
| Existing JSON → P2, `c596e23` | 2.07 s | 868 MiB |
| Same JSON → opt-in P4, `c596e23` | 2.08 s | 859 MiB |
| Same JSON → P4, `GOGC=60` for this process | 2.20 s | 740 MiB |

The new VDON-to-P2 path cut median peak RSS by 49% without changing a byte of the output. P4 had the same complete packed body as the three P2 lanes, with a different manifest. The `GOGC=60` trial reduced peak RSS by another 14% relative to P4's unchanged runtime defaults, at about 6% more build time on this fixture. That setting is optional, not a hard memory limit. The compiler still materializes the catalog, so the benchmark does not establish bounded memory or predict the memory footprint on arbitrary data.

Raw [results](../benchmarks/performance-candidate-results/packed-rss-500k-m3pro.json) include every trial and body and file checksums. Run:

```sh
node benchmarks/packed-rss.ts /path/to/044fdaa-vindb bin/vindb 500000 3
```
