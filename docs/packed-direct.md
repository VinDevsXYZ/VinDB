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
