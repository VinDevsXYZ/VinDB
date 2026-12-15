# VDON 2 experimental format

A collection header preserves field names once. A tuple holds each row in that field order. A reference such as `^2` points to a repeated literal defined in the generation dictionary. The encoder references repeated values only when the text savings exceed the definition cost. Short examples may show the grammar without meeting the encoder's saving threshold.

```
# VDON 2
Profile(id, locale, role, visible)
^2 = 'environment developer'
^3 = 'english'
('101', ^3, ^2, True)
('102', ^3, ^2, None)
('103', ^3, ^2, ?)
```

The notation is Python-inspired, not Python code. Hand-editable interchange uses an indented Collection(id): block. A top-level footnote can be referenced by any later collection block. Definitions are literal and cannot reference one another. A delta copies the base object's top-level fields and replaces or adds the listed fields without mutating the base. Assigning None is not deletion. The automatic planner considers exact duplicates and single-field variations. Hand-written deltas can override multiple fields. Shared catalogs keep one copy of common values in transit; compiled collections keep separate dictionaries so they can open independently. Export preserves record order, IDs and the distinction between omitted and null fields.

 It supports quoted strings, JSON-style backslash escapes plus escaped apostrophes, numbers, lists, dictionaries with quoted keys, and `True`, `False`, `None`. The top-level `?` is missing, distinct from `None`. Legacy Date and BigInt tags remain ordinary objects in v2, not automatically reconstructed language objects.

Each generation currently contains one UTF-8 data file and a small, checksummed metadata file and a 256-partition offset index. Startup reads just the metadata and dictionary. A first lookup loads one checksummed hash partition and reads one checksummed data row; fetched partitions are kept in memory. This is integrity detection, not authentication. The sidecar is an internal JSON encoding; document storage is VDON. The alpha is single-generation, safe for concurrent immutable readers, with an exclusive build destination. The source application, datasets, infrastructure configuration and Git history are not part of this repo.

## Next engineering gates

1. Consider shard-local dictionaries and a compact binary index encoding if benchmarks justify further work.
2. Add framed append-only writes and atomic index checkpoints. Test writer exclusion, forced stops, torn frames and compaction before enabling mutable v2 storage.
3. Add ordered indexes and maintained views for actual product queries, not a full query language by default.
4. Benchmark p50/p99 for first lookup, warm lookup, and incremental writes against v1, compressed JSON, and MongoDB with equivalent durability and indexes. Report index bytes, startup, wire overhead and OS cache conditions separately.

## Baseline measurement

A local macOS arm64 run with 54,888 synthetic documents measured 2.80 ms median and 3.87 ms p99 (30 starts) from TypeScript starting Go to the first ID lookup. With the same inputs the earlier full-index-load prototype measured 65.44 ms median. OS file caches were not flushed. Data and index together were 7.55 MB versus 10.58 MB for compact uncompressed JSON alone. This is not a comparison to MongoDB or production data.

## Positional catalogs

Use positional rows when many records share the same fields. The layout appears once, directly below the collection header:

```vdon
Tickets(id):
  @columns(id,state,owner,closed)
  (101,'open','Amira')
  (102,'closed',~,None)
```

A `~` in the middle means the field is absent. `None` is an explicit null. Omit trailing absent fields. The ID is always first and cannot be missing. Nest arrays and objects normally, or use existing footnotes (`^2`) inside a cell. A collection uses either positional rows or traditional named rows, not both. Both collection styles may occur in one catalog.

Generate this representation explicitly with `formatVDONPositionalCatalog(input)` or `bin/vindb encode-catalog-positional < data.json` (a JSON array of catalog collections). Existing format calls keep writing the original syntax. The current decoder, interpreter, and packer read both; older engines do not read positional layouts.

The new writer orders common fields before sparse ones, preserves numeric tokens, scans literals directly, and caps the exact-repeat candidate table. It writes a reference only when that reference and its definition save bytes. It is not a global optimum search or a different compiled file format. The reader still returns documents for APIs that request them.

Reproduce the four 100,000-row JSON comparisons from `engine` with `GOMAXPROCS=2 VINDB_POSITIONAL_MATRIX=1 go test -run '^TestPositionalMatrix$' -v -count=1`. The fixtures include shared objects, unique nested data, sparse fields, and exact large numbers. Use the matrix for individual results rather than assuming all catalogs are faster or smaller.

## Faster legacy text path

The existing keyed writer remains the default. It counts up to 8,192 distinct eligible raw values and investigates at most 256 nested objects for deltas. If the search cannot prove savings, it writes an ordinary literal. Nested JSON values with ordinary field names go through a native scanner without materializing a generic value tree; escaped or duplicate keys and unusually wide objects use the general parser. Scalar numbers stay exact, including their source precision. Bounded search can produce fewer anchors without changing the data.

On the 100,000-record native Go matrix (Mac M3 Pro), the unique-nested case took 120 ms to write versus 2,259 ms in the earlier VDON run and 108 ms for JSON in the new run. The keyed output was still larger than JSON in that case. Use the opt-in positional layout when reducing recurring field overhead matters. Reproduce from `engine` with `GOMAXPROCS=2 VINDB_TEXT_MATRIX=1 go test -run '^TestVDONTextMatrix$' -v -count=1`.

## Exact arithmetic runs

Opt in with `bin/vindb encode-catalog-series < data.json` or `formatVDONSeriesCatalog(input)`. A run is an alternative to ordinary positional rows:

```vdon
Points(id):
  @columns(id,height)
  @series(8,(0,1,0),(10,3,2))
  (8,81)
```

The tuples give each column's start, first difference and second difference. This example stores IDs 0 to 7 and heights 10, 13, 18, 25, 34, 45, 58 and 73 before the literal row. It is a data directive, not executable code.

The writer considers independent blocks of up to 1,024 rows and only stores a run if every column is a canonical safe integer, every original value is reproduced exactly, and the directive is shorter than the positional rows. A block can contain several exact runs separated by ordinary rows, so isolated outliers do not discard the surrounding pattern. Runs do not cross block boundaries, compress an individual column of mixed data, or approximate decimals. Negative zero, exponents, large integers, missing cells and null stay literal. The reader rejects out-of-range arithmetic, duplicate IDs, and runs that would exceed the expansion budget. Existing format functions still write their original syntax. Older engines do not read the new directive.

The text decoder expands the runs. You can pack the result into ordinary indexed VinDB and use the existing random lookup API; the compiled representation is unchanged. This version does not seek directly into a VDON file or store formulas in compiled P1–P5 snapshots. The [opt-in pattern snapshot](../README.md#pattern-snapshots-opt-in) independently recognizes exact patterns when compiling verified rows.

To compare against positional text on 100,000 synthetic integer records, run `GOMAXPROCS=2 VINDB_SERIES_MATRIX=1 go test -run '^TestVDONSeriesMatrix$' -v -count=1` from `engine`. The benchmark includes a quadratic fixture, alternating quadratic and irregular blocks, and entirely irregular data. It verifies every field byte for byte.

On the [UCI Appliances Energy Prediction dataset](https://archive.ics.uci.edu/dataset/374/appliances-energy-prediction), the complete 19,735-row catalog used 6,601,042 bytes with either writer. Series encoding emitted no formulas for those mixed sensor rows, produced byte-identical literal output, and preserved every numeric token. The timestamp-only projection shrank from 296,065 bytes to 739 bytes. The timestamp labels were parsed as integer seconds on a fixed grid; the original measurements were not rounded or otherwise changed. This projection measures regular timestamps, not compression of the sensor values. Reproduce with `python3 benchmarks/vdon-series-energy.py PATH_TO_ENERGYDATA_COMPLETE.csv` after building the engine. The benchmark pins the source file by SHA-256 and includes [four alternating trials](../benchmarks/performance-candidate-results/vdon-series-energy-m3pro.json).

## Exact text patterns

Use `bin/vindb encode-catalog-patterns < data.json` or
`formatVDONPatternCatalog(input)` to try arithmetic runs and text patterns.
For strings that share a prefix or suffix, the writer can store the shared
text once and write only the changing part on each matching row. A block
can still contain ordinary strings, nulls and missing values. The writer
measures the actual savings after dictionary references and keeps literals
when they are smaller. It does not shorten the data by guessing at it.

The new `@text` directive requires an updated decoder. The original
`encode-catalog-series` remains compatible with arithmetic-only readers.

### Large row streams

For one ordered stream of NDJSON records, use:

```sh
bin/vindb encode-vdon-stream Measurements id < measurements.jsonl > measurements.vdonstream
bin/vindb import-vdon-stream measurements.roundtrip.jsonl < measurements.vdonstream
```

A stream contains bounded, checksummed positional VDON catalogs. Each uses the
same exact numeric and text pattern encoder as a pattern catalog. The stream has no fixed
total row limit. Individual input rows are limited to 1 MiB, and frames hold
at most 8,192 rows. The decoder validates and writes one frame at a time.
Number tokens and row order survive the round trip; JSON whitespace and member
order need not. A repeated ID starts a new frame, so the stream can carry
repeated IDs but does **not** enforce database-wide uniqueness.

This is a sequential interchange format, not an indexed VinDB snapshot or a
drop-in input to `decode-catalog`. Checksums detect corruption, not a forged
stream or a substituted source.

Use `import-vdon-stream` for a new NDJSON file in a directory you control.
The importer stages the decoded rows privately in that directory and checks
every frame, the footer and the end of the input. Only then does it sync
the file, link it into place without overwriting an existing path, and sync
the directory. Leave room for the decoded file. The filesystem must support
hard links. If the final directory sync fails, a complete file may already
be visible; check it before retrying.

For a pipeline, `bin/vindb decode-vdon-stream < measurements.vdonstream`
still writes to standard output immediately. It can emit a valid prefix
before a later error. Never treat that prefix as a complete import.
