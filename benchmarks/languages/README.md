# Lookup kernels: layout before language

Run from the repository root: `python3 benchmarks/languages/run.py`. Requires Python 3.9+ on a little-endian Unix host. The runner uses locally available `cc`, `go`, `rustc` and `bash`, reports absent toolchains, never downloads packages, and builds in a private temporary directory. The programs are synthetic benchmarks, not data readers or added VinDB runtime dependencies.

## What ran on the Mac

[Captured output](mac-arm64.sample.json): 54,888 synthetic 16-byte (uint64 key, uint64 value) rows. Values stand in for offsets. An identical seeded sequence contains 7/8 successful lookups and 1/8 misses. C and Go read the same little-endian bytes. Each kernel builds **both** a sorted array and a 131,072-slot open-addressed hash table (about 42% full, linear probing, no deletions). Both compare the entire numeric key. Hashing costs 2,097,152 bytes for this table vs. 878,208 bytes for the sorted array, before any row payload. It is not a free disk optimization. A real string-ID index must verify the original ID and handle hash collisions, even when using fingerprints.

| Kernel | Sorted lower bound | Hash lookup | Fresh process through first answer |
| --- | ---: | ---: | ---: |
| C (Apple Clang 17, -O3) | 37.38 ns | 5.52 ns | 4.96 ms |
| Go 1.24.4 (normal optimized build) | 87.27 ns | 7.50 ns | 6.58 ms |
| Bash 3.2 (shorter prefix, shell arrays) | 975.58 µs | not run | not compared |
| Rust (optional rustc -C opt-level=3) | not installed | not installed | not installed |

**Method.** The nanosecond results are median pass times divided by 65,536 requests, after two warm-ups and eleven mixed-order measured passes per kernel. Each pass includes one command/response pipe round trip; no time is subtracted. The harness checks the position-weighted sum of the entire result stream against an independent Python mapping on every pass and records the fixture SHA-256. Bash processes the same first 2,048 requests using numeric subscripts and decimal text input, one warm-up plus three timed passes. Bash's arrays have different access costs; its result is a practical check, not the byte-for-byte native benchmark. Use Bash for orchestration, not this per-key loop. Rust source is optional; no result is claimed without a working compiler.

Fresh-process startup is the median of seven launches including process start, loading the full fixture and requests, building both indexes, and returning the first binary-search result. There were large first-launch outliers (see raw values). The OS cache was not flushed, so this is **not cold disk latency**. Pipes are Python-to-native and back; a separate empty command measured roughly 10 µs per round trip on this run. These numbers are not the cost of VinDB's TypeScript API.

**Interpretation.** On this fixture, changing Go's index from sorted to hash saved about 80 ns per key; switching the hash kernel from Go to C saved only about 2 ns. C won both kernels here, but crossing a process boundary for that small saving could dominate it. The kernel excludes file fetches during warm timing, row decoding, document checksums, durable writes, database transactions and serialization of full documents. These are not SQLite, JSON, or VinDB end-to-end results; compare those separately. No compiler wins every workload.
