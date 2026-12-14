# VDON as a standalone format

**Positioning:** Write the shared data once. Change only what differs. VDON is readable, reference-aware source; VinDB is the compiled, indexed runtime. Neither depends on putting it into VinDevs.


The review recognized two independent wins: a human can read the shared baseline and local changes; an indexed engine can serve fast point reads after compiling. It called out startup, p95/tail latency, batched reads, compile speed, and unproven enterprise behavior. Its format advice was to benchmark real parsing and writing and specify reference immutability, delta depth, cycles, determinism, and recovery. The review was based on our prior report, not an independent replication.

## What writing looks like

```text
^2 = {'tier': 'standard', 'audit': True, 'retentionDays': 30}
Policies(id):
  -
    id: 'eu-default'
    settings: ^2
  -
    id: 'eu-extended'
    settings: ^2_delta({'retentionDays': 90})
```

JSON would normally repeat the complete settings object in both records. YAML supports reusable anchors and, in implementations that enable merge keys, a field override. TOML emphasizes sections and human-editable settings, and has no built-in equivalent. This test uses ordinary MessagePack and CBOR encoders for binary interchange, without application-level reference/delta conventions.

### Exact 450-byte user catalog, including the native key declarations

The collection-keyed JSON representation without the key declaration is 533 bytes minified or 966 bytes formatted. That independently reproduces the earlier 15.6% and 53.4% raw size savings. A hand-written YAML version using anchors and enabled merge keys is 386 bytes, also omitting the key declaration. After gzip level 6, the exact VDON is 254 B, the grouped JSON 211 B, and the hand-written YAML 222 B. This is a writing-model example, not proof of smallest file on every workload.

## Original catalog (exact hand-written VDON)

| Format | Raw bytes | Gzip bytes | Parse ms p50 | Write ms p50 |
|---|---:|---:|---:|---:|
| JSON minified | 629 | 241 | 0.015 | 0.013 |
| JSON pretty | 1,329 | 290 | 0.009 | 0.009 |
| VDON | 450 | 254 | 2.570 | 3.673 |
| YAML | 858 | 238 | 1.469 | 0.648 |
| TOML | 1,016 | 258 | 0.256 | 0.239 |
| MessagePack | 470 | 229 | 0.124 | 0.062 |
| CBOR | 503 | 228 | 0.031 | 0.028 |

## Mock contacts, original 50k

| Format | Raw bytes | Gzip bytes | Parse ms p50 | Write ms p50 |
|---|---:|---:|---:|---:|
| JSON minified | 8,283,911 | 1,430,136 | 33.607 | 32.642 |
| JSON pretty | 13,383,961 | 1,587,238 | 38.950 | 56.586 |
| VDON | 7,889,667 | 1,399,030 | 745.475 | 1,880.234 |
| YAML | 10,033,908 | 1,517,825 | 4,982.111 | 1,833.070 |
| TOML | 10,282,897 | 1,507,377 | 430.231 | 373.889 |
| MessagePack | 6,796,536 | 1,458,588 | 88.950 | 54.085 |
| CBOR | 6,942,907 | 1,464,006 | 50.714 | 47.567 |

## Enterprise policies, synthetic 10k

| Format | Raw bytes | Gzip bytes | Parse ms p50 | Write ms p50 |
|---|---:|---:|---:|---:|
| JSON minified | 3,558,964 | 37,958 | 17.451 | 12.361 |
| JSON pretty | 7,749,014 | 70,079 | 19.694 | 25.537 |
| VDON | 509,619 | 29,209 | 140.279 | 377.125 |
| YAML | 5,668,961 | 66,476 | 2,427.933 | 781.017 |
| TOML | 5,797,950 | 54,256 | 316.434 | 166.866 |
| MessagePack | 2,669,675 | 40,078 | 23.800 | 20.091 |
| CBOR | 2,789,783 | 42,389 | 14.688 | 15.522 |

The table wraps the same collection metadata and documents for every format. For the small example VDON size and decode use the original hand-written file, while its encode timing is current automatic output. The policy fixture deliberately repeats a full policy in 10,000 records; plain YAML above doesn't insert anchors automatically. Gzip is applied equally after writing and is not queryable directly. Format timer covers in-memory work, not disk or file sync. The TypeScript VDON path includes a Go subprocess, conversion through JSON, and creation of JS objects; it is an integration measurement, not a Go parser-only measurement.

## Native Go comparison: exact 50,000 contacts

| Same-process implementation | Decode p50 | Encode p50 | Allocated per encode |
|---|---:|---:|---:|
| Go encoding/json, control | 152.29 ms | 123.65 ms | 39.1 MB |
| VDON, control | 445.11 ms | 1492.55 ms | 1688.7 MB |
| VDON, ASCII candidate | 351.99 ms | 377.80 ms | 189.0 MB |
| Go encoding/json, candidate pass control | 129.86 ms | 103.54 ms | 39.1 MB |

Allocation is cumulative allocator work during an encode, not peak RSS. Same Go runtime and program-local functions, seven samples in separate sequential passes; no child process here. JSON decoding and VDON decoding both produce the engine's record representation (raw JSON fields); they do not fully materialize JavaScript objects in this test. Go 1.24.11, Node v24.24.0, Linux x64, AMD EPYC 9V74 80-Core Processor. The first broad sweep compared Node JSON, YAML, TOML, MessagePack, CBOR, and the existing TypeScript→Go adapter; simdjson and yyjson have not been run.

## What we actually changed

An isolated candidate recognizes only simple unescaped printable ASCII quoted strings and bypasses the general scalar parser for them. Every escape, control byte, HTML-sensitive character, and non-ASCII value still uses the old path. The hand-written catalog decodes byte-for-byte identically, and the automatic 50k VDON encode and resulting decoded document stream are byte-identical to the unmodified compiler. The candidate passed the Go regression suite, vet, and added ASCII/Unicode/escape/malformed tests. Patch and tests are included; not merged, shipped or installed.

Verified on the exact catalog: a delta overrides a top-level field; mutating a decoded item does not change its siblings; missing references, cyclic definitions and duplicate fields fail; encoding the same input twice is deterministic for this case. Do not assume recursive merge, live shared objects, or automatic recovery from a bare corrupted text file. A stable VDON 2 format still needs an independent conformance corpus, error/limit rules and a documented protected-storage model.

## Engineering order

1. Freeze VDON semantics and JSON round trips. Publish the standalone spec with golden fixtures for references, shallow deltas, quoting, Unicode, limits and deterministic output.
2. Eliminate repeated work in the writer and cache validated decoded reference values before claiming parser parity. Compare with optimized parsers on equal output, then measure peak memory and selective reads separately.
3. Keep VinDB's separate release gates: lazy dictionary initialization with integrity unchanged, page-local batch reads, first-read tails, and more demanding durability/concurrency/restore workloads. Start by beating the existing embedded baseline on named workloads, not by claiming general database replacement.

## Reproduce privately

Put format-interop.ts in the standalone candidate's benchmarks directory and format_compare_test.go in engine. Use the same private input data.json and 450-byte catalog.vdon; neither is in this bundle. Install the pinned YAML/TOML/MessagePack/CBOR packages: yaml@2.8.2, @iarna/toml@2.2.5, @msgpack/msgpack@3.1.2, cbor-x@1.6.0. Run Node 24 with NODE_PATH pointing to those deps, FORMAT_RESULTS set to an output path, and pass data.json then catalog.vdon. For the in-process comparison, from engine set FORMAT_ORIGINAL, FORMAT_EXACT_CATALOG, FORMAT_GO_RESULTS and run go test -run '^TestFormatCompareNative$' -count=1. To recreate the candidate apply format-fast-candidate.patch in the repo root and place format_fast_test.go beside the engine tests. catalog-conformance.cjs uses VINDB_TOOL, FORMAT_EXACT_CATALOG and FORMAT_CONFORMANCE.
