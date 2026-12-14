# Verified dictionary read-ahead

No P1, P2, P3, or VDON file bytes changed. P2 and P3 keep the same manifest and per-page verification. The Go converter, full verification, and guarded rewrite and rollback paths are unchanged.

The sparse reader replaces a pair of dictionary offset and length arrays with a single boundary vector. It walks the fixed-size length words in the current verified page and only switches pages when needed. The same bounds, including the maximum anchor length, are checked before any shared value is interpreted. The offset vector needs about half as much storage for dictionary position metadata; this is not a claim that the entire reader uses half the memory.

For a dictionary-heavy immutable snapshot, optionally coalesce physical reads during the dictionary walk:

```ts
import { openPagedSync } from "../src/api.ts";
const db = openPagedSync("catalog.vindb", { dictionaryReadAhead: true });
try {
    console.log(db.collection("Contacts").findUnique(7001));
    console.log(db.readStats()); // bytesRead and readCalls are process-level I/O counts.
} finally {
    db.close();
}
```

- The hint uses at most an eight-page window (64 KiB) while walking the dictionary; it does not coalesce unrelated random reads. If the file cannot supply a speculative window, it falls back to the exact requested page.
- Prefetched bytes remain untrusted. Before use, a page is independently hashed and, on P3, decompressed with the existing output bound. A page cannot become visible in the verified cache merely because the I/O window touched it. Unverified prefetched material is discarded after the dictionary walk.
- The exposed `readCalls` counts `readSync` calls that returned a byte count, including any short reads. It does not measure device operations or whether the operating system hit its cache.
- Batch strategies, full export validation, typed IDs, and close behavior are unchanged. Read-ahead stays **opt-in**: on the small fixture it read ahead of useful work, and on compressed files fewer calls didn't guarantee better tail latency.

## Measured results

On a 500,000-row fixture with repeated values, median open plus first read fell from 4.83 ms to 3.69 ms and reader calls fell from 329 to 44. A second run measured 5.38 ms and 4.29 ms. The current reader checked all 327 pages it needed and fetched 16 KiB extra. On the 5,000-row fixture, the old reader was faster: 0.32 ms versus 0.44 ms.

These are Linux x64 measurements with Node 24 and a warm OS file cache, not cold SSD reads. The [raw results](../benchmarks/boot-results/) include tail latencies and the P3 runs.

## Reproduce

From this source root, build the native engine with `npm run build:engine` and use Node 24. Supply an unchanged copy of the preceding candidate's `src/packed.ts` entry point and the 50,000-contact fixture:

```sh
node --max-old-space-size=2400 benchmarks/boot-compare.ts /absolute/data.json /absolute/prior/src/packed.ts /absolute/result.json
```

The runner can optionally take a fifth argument for row sizes, e.g. `50000,500000,500000d`. Values are repeated under new numeric IDs; the `d` variant varies generated contact details. The paired timing is fresh read-only handles on a warm OS cache, not cold SSD startup. The input dataset is not included.

The next structural test is moving dictionary boundaries next to schema metadata in a separately versioned, reversible read format. That would let files with large dictionaries avoid reading payload pages merely to find their offsets. It is distinct from the compatible optimization in this package.
