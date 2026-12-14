# Native catalog snapshots

Write the catalog as **VDON**. Compile it to **one immutable .vindb file**. The file has no JSON index, per-document JSON blobs, or JSON read protocol. In-process TypeScript reads need only Node built-ins; Go is used to compile, unpack and verify. A compiled snapshot is not the mutable journal or the older three-file generation. Never overwrite an existing production or legacy .vindb file.

```text
^2 = {'kind': 'mesh', 'tags': ['studio', 'shared'], 'visible': True}

Assets(id):
  -
    id: 'hull'
    metadata: ^2
  -
    id: 'sail'
    metadata: ^2_delta({'visible': False})

Preview(id):
  -
    id: 1
    metadata: ^2
```

Save as `catalog.vdon` and run from the repo root:

```sh
npm run build:engine
node src/cli.ts pack catalog.vdon catalog.vindb
node src/cli.ts verify-packed catalog.vindb
node src/cli.ts unpack catalog.vindb restored.vdon
node src/cli.ts protect catalog.vindb catalog.vdr
```

The same three snapshot commands work directly with `bin/vindb`. Outputs must be new paths. The compiler stages, verifies, syncs and links the file into place. Protect the whole snapshot before damage, or use the unprotected file when independently rebuildable. A [protected archive](recovery.md) carries its own data copy; archived recovery and indexing are not performed during a regular lookup.

```ts
import { openPacked } from "./src/api.ts";

const db = await openPacked("catalog.vindb");
try {
    const assets = db.collection("Assets");
    console.log(db.collections, assets.count);
    console.log(assets.findUnique("hull"));
    console.log(assets.findMany(["sail", "absent", "sail"]));
    console.log(db.export()); // all collections in source order
} finally {
    db.close();
}
```

`openPackedBytes(bytes)` takes an owned copy synchronously. The wrappers `packVDON(source, newPath)`, `unpackVDON(source, newPath)`, and `verifyPacked(path)` are asynchronous. `findUnique`, `findMany` (up to 256 IDs), `records` and `export` are synchronous; missing IDs return null. No child process runs per read. The returned documents are independent copies, including when a nested structure was factored out. Text round trips preserve document values and record order, not source comments, quoting, whitespace, or original anchor numbers. Explicit deltas resolve when compiling, and the text writer can refactor shared values on unpack.

## Encoding and limits

- Magic: `VINDBP1\n`. The file ends with the SHA-256 digest of every preceding byte. This detects accidental corruption, not an attacker replacing both file and digest. Use trusted local files. The TS reader validates this digest once on a private whole-file buffer, then validates dictionary and index layout; run `verify-packed` for a complete semantic scan of every row, ID and byte range.
- Integers in the layout use little-endian uint32. The header contains collection and dictionary counts. Shared top-level cells are stored once across collections only when they reduce total bytes. References are five bytes. Dictionary entries and UTF-8 text use a length prefix.
- Each table stores its name and field list (key first), row count, data size, sorted index and typed row bytes in source order. The 12-byte index entry holds a 32-bit FNV-1a fingerprint of the typed key, a relative row offset and a row length. Binary search narrows to a fingerprint range. The reader compares **the actual typed key** to disambiguate collisions. A 16 KiB in-memory prefix table per collection avoids decoding unrelated index partitions. It does not materialize a map of documents.
- Tags represent missing, null, false, true, unsigned integer, decimal literal, string, array, object, or a dictionary reference. Non-uint32 numeric literals keep their lexical representation in storage; JavaScript reads use Number semantics. Keep exact decimals and large integers as strings. String and number IDs are distinct.
- For trusted, rebuildable catalogs: 256 MiB source/packed size and 256 MiB expanded typed rows, 128 collections, 1 million total records, 1,024 fields, 16 million table cells, 16 MiB per encoded row, nesting up to 48. Compiler and full verification memory can substantially exceed file size. Normal TS reads hold the whole packed file in RAM. No partial loading, live transactions, multi-host replication, authentication or production migration is implied.

## Same-machine read comparison

Run `node benchmarks/packed.ts` after building. [Recorded sample](../benchmarks/mac-arm64.packed.sample.json): Node 25.2.1, Darwin arm64, SQLite 3.54.1; 54,888 synthetic items, all checked by ID. Ten open/first trials and five passes over 2,400 exact IDs (12,000 warm single-document reads per path). The OS cache was not flushed. SQLite uses a prepared primary-key lookup on a WITHOUT ROWID table and parses the stored document; it does not read and checksum the entire database at startup.

| Path | Median warm read | Open + first median |
| --- | ---: | ---: |
| Packed VinDB, whole snapshot in process | 1.042 µs | 2.743 ms |
| SQLite, prepared query plus document materialization | 6.666 µs | 0.198 ms |
| Previous VinDB generation via Go subprocess | 18.333 µs | 3.804 ms |
| Prebuilt Map of JSON strings with fresh parse | 1.084 µs | Not measured |
| Parsed JSON Map returning shared objects | 0.458 µs | 33.939 ms |

On this workload, packed VinDB outperformed the measured SQLite path on warmed lookups, but **SQLite opened faster**. The difference from the indexed fresh JSON result is small enough to treat as a tie, and a map of already-parsed objects has less work to do. These are application paths with different memory and durability trade-offs, not rankings of languages or engines.

The file occupied 2,977,130 bytes including the index; its protected archive was 3,386,682 bytes. The VDON source used 5,614,398 bytes, minified JSON 9,492,822 bytes, and SQLite 11,526,144 bytes. Keeping both the snapshot and a local protected archive consumes their **sum**. Repetition and field shape affect all ratios. This does not benchmark writes, joins, large working sets, or MongoDB.
