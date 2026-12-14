# Transactional journal preview

Use the transactional journal when a **single local writer** needs small atomic updates to a pilot collection, with more than exact-ID reads. Use an immutable VDON generation for compact, shareable, rebuildable catalogs. Publish a generation from a selected journal revision with `export()` and `buildVDON()`. New journals (`VINDBJ2`) uses checksummed, native typed VDON binary frames rather than JSON documents; it is not hand-editable. Use `.vdon` for the human-editable form. Existing `VINDBJ1` journals remain readable/writable as legacy. Upgrade a **closed, verified** backup to a new native file with `node src/cli.ts upgrade-journal old.vj new.vj`; it preserves revision history, schema, values and indexes and doesn't replace the original. The TypeScript protocol still accepts and returns JSON-shaped documents; that's not the storage format.

```ts
import { createJournal, openJournal, restoreJournal, verifyJournal } from "./src/api.ts";

await createJournal("./catalog.vj", {collection:"Catalog", idField:"id", indexes:["rarity"]});
const db = await openJournal("./catalog.vj");
try {
  const {revision} = await db.get("canvas");
  await db.commit(revision, [
    {put:{id:"canvas",rarity:"common",version:1}},
    {put:{id:"helmet",rarity:"rare",version:1}},
  ]);
  console.log(await db.find("rarity","rare",25));
  const backup = await db.backup("./catalog.backup.vj");
  console.log(backup.revision);
} finally {
  await db.close();
}
await verifyJournal("./catalog.backup.vj");
await restoreJournal("./catalog.backup.vj", "./catalog-restored.vj");
```

- One Go owner holds a nonblocking OS advisory lock on the journal inode. A second writer is refused, not queued. Do not rename, replace, or edit an open journal. Use a private directory on a local macOS/Linux filesystem that honors file locks and sync, not a network share or a multi-host volume. The TS handle queues concurrent callers.
- Commits batch up to 10,000 puts/deletes and 16 MiB of framed payload. Every commit requires an expected global revision. On a conflict, reread and recompute the intended update. Intentionally unacknowledged writes can still have committed; on an uncertain result, reopen and check the record/revision before deciding whether to retry. There is no exactly-once retry guarantee.
- Acknowledgment follows file sync (`F_FULLFSYNC` on Darwin; `fsync` on Linux). Reopening discards only an incomplete final frame, reports discarded bytes, and fails closed on complete checksum failures or invalid frame headers. A single batch cannot replay partly.
- Secondary indexes support equality for strings, safe integers, booleans and explicit null. Missing fields are not indexed. They are rebuilt on every open. Use `range()` to traverse one of these indexes in value order.
- Backups made through the owner capture one committed revision and never overwrite. Restore verifies a complete backup under a shared lock and atomically installs a fresh file. This is an offline copy and recovery procedure, **not** multi-host replication or automatic failover. Keep independent backups and drill actual restores.
- This alpha keeps one collection and its indexes in RAM. File size and restart time grow as commits accumulate. There are no cross-collection transactions or automatic failover. Process-kill tests do not certify power-loss behavior.

## Compact a closed journal

Keep applications that write to the journal stopped while you compact and switch paths. The command refuses to compact while an owner holds the writer lock and never replaces the source or an existing destination.

```sh
npm run build:engine
node src/cli.ts compact-journal catalog.vj catalog-checkpoint.vj
bin/vindb journal-verify catalog-checkpoint.vj
```

Open `catalog-checkpoint.vj` with `openJournal()` to resume writing. The new journal preserves the committed revision, current records, and index definitions. It does not carry over old transaction frames. Keep the source or an independent backup if you need that history. After writing to the new file, switching back to the old one would drop those new writes.

The new file uses the `VINDBJ3` header. VinDB checks its ordered checkpoint frames and the checksum that binds them to the starting revision. It then replays only the commits made after that point. An incomplete checkpoint will not open. An incomplete final transaction after a verified checkpoint can still be discarded under the existing recovery rules. Checksums alone cannot detect removal of complete tail frames; keep an independent backup or a separate record of the expected revision.

The compactor verifies the new file before publishing it. If it reports a directory sync error after linking the result, verify the destination and retry with a fresh path if needed. Existing J1 and J2 journals still open normally. Older VinDB builds cannot open J3. Compaction does not run in the background, and the compacted journal still builds indexes in memory on open.

### A repeated-update test

On macOS arm64 with Node 25, 3,000 commits repeatedly updated 128 records. The journal shrank from 1,387,349 bytes to 53,727 bytes. Median open-to-first-read fell from 10.58 ms to 3.02 ms; p95 fell from 10.92 ms to 3.43 ms. Each result comes from 40 paired opens with a warm OS file cache, including the native process startup. Compaction took 22 ms on that run.

Run `node benchmarks/journal-checkpoint.ts 3000` after building the engine. Expect the biggest gains when a small set of records has accumulated a long edit history. Append-only collections can see smaller gains.

## Update fields and read an indexed range

A patch names an existing ID and changes top-level fields. Use `set` to replace a value (including an object or array) and `unset` to remove a field. Explicit null stays a value. A patch cannot change an ID. The whole batch fails if the revision is stale, a patch names a missing record, or two changes name the same ID. The journal writes the resulting document, so existing file formats and replay rules still apply.

```ts
const { revision } = await db.get("canvas");
await db.commit(revision, [
  { patch: { id: "canvas", set: { score: 24 }, unset: ["draft"] } },
]);

// "score" must be listed in the journal's secondary indexes.
const bounds = { gte: 10, lt: 50, order: "desc", limit: 25 } as const;
const first = await db.range("score", bounds);
const second = first.next
  ? await db.range("score", { ...bounds, after: first.next })
  : null;
```

A bound limits results to its value type. If both ends are present, their types must match. Without bounds, ascending order is null, booleans, integers, then strings. Missing fields are omitted. Strings sort by UTF-8 byte order. Rows with the same value sort by their internal typed ID. Descending order reverses both. Keep the same field, bounds and direction while paging. A new commit or a reopened handle invalidates the cursor; restart at the first page.

The first range on a field sorts that field's existing in-memory index. The handle holds one ordered index at a time; the next successful commit invalidates it. Repeated queries on the same index seek into that order without scanning every document. There is no index on disk yet.

On macOS arm64 with Node 25, a 25-record range on 50,000 synthetic records took 14.21 ms on its first call and 0.054 ms median over 200 more calls (p95 0.074 ms). The clock starts after opening and writing the fixture. It includes the TypeScript-to-Go round trip, not file open, disk I/O, or a concurrent writer. Repeat with `node benchmarks/journal-range.ts 50000` after building the engine.

## Keep primary-key records on disk

If the journal has no secondary indexes, try the opt-in paged format, `VINDBJ4`. The existing writer remains the default. Close the owner and write to a new path:

```sh
node src/cli.ts page-journal catalog-checkpoint.vj catalog-paged.vj
bin/vindb journal-verify catalog-paged.vj
```

Open the new file with `openJournal()`. The reader opens a small directory, seeks to the page containing the ID, checks that page, then decodes the row it needs. Opening the journal does not verify pages it has not read. Run `journal-verify` for a full check. Backup and conversion verify the whole file before publishing a new one.

Puts, deletes and patches still commit in revision-checked batches and wait for sync before acknowledgment. New writes go into an overlay loaded from an 8 MiB append tail. If that tail is full, the next commit is refused before any bytes are written. Close the owner and run `page-journal` again with a fresh destination to fold the tail into the base. To return to the regular checkpoint format, use `compact-journal` on the latest closed file, rather than reopening an older copy that misses new commits.

Secondary-index collections are rejected at conversion. Their existing equality, range and sort behavior is unchanged on J1–J3. The J4 directory, one verified page, and the write tail still require memory. Export and conversion materialize the collection; they are not bounded-memory operations.

### Startup, memory and read tradeoff

On a Mac arm64 with Node 25, both files held the same 50,000 synthetic documents and had no write tail at opening. Over 15 paired runs with a warm OS file cache, median native-process startup plus one verified read fell from 52.72 ms (J3) to 3.04 ms (J4). Median owner RSS just after the first read fell from 53.8 MiB to 5.3 MiB over five measurements. This is resident memory at that point, not peak memory. The J4 file was 3.7% larger.

In a separate 200-operation sequence with 90% reads and 10% synced patches, median reads took 20 µs (J3) and 65 µs (J4). Both formats took roughly 3 ms per patch. J4 avoids loading the full collection at open; J3 still wins on warm random reads in this fixture. Run `node benchmarks/journal-paged.ts 50000` to repeat the comparison.

## What to build next

Bring named secondary indexes to the paged path without changing query order or revision rules. Measure mixed workloads as the tail approaches its cap, and test crash-safe automatic compaction before offering it. A server, users, extra drivers, and native date and binary values come later.

## Release gates

| Gate | Evidence |
|---|---|
| Acknowledged batch survives owner `SIGKILL` | Tested through native subprocess for 8 successive reopen cycles |
| Concurrent updates do not get silently lost | 126 exact increments by 7 contending callers; independent OS owner refused; stale revisions fail |
| Atomic validation/recovery | Invalid batch makes no changes; six incomplete tail boundaries discard no prior commits; complete corrupt frame fails closed unchanged |
| Backup and restore | Verified and restored exact historical revision, deletion, documents, and indexes to a different destination |
| Catalog validity | Synthetic fixture validated through every lookup; no live VinDevs data used |
| Production primary, power-loss, fleet failover | Not certified; require hardware/fault testing, disk exhaustion, backup monitoring, bounded startup, single-authority rollout, and failover design/testing |

Do not route real messages, payments or accounts to this preview. Next pilot is a rebuildable non-sensitive catalog, with the previous store retained. Do not cut over the source of truth based on the synthetic tests.

## Native journal codec measurement

On Apple M3 Pro with Go 1.24.4, three runs of `cd engine && go test -run '^$' -bench BenchmarkJournalFormats -benchmem -count=3` encoded, framed and decoded the same two-document batch. Legacy JSON: 395 bytes/frame, 5.98–6.05 µs/op. Native typed VDON: 300 bytes/frame, 3.67–3.73 µs/op. These measurements exclude file writes and `F_FULLFSYNC`; don't read the codec result as a commit-latency gain. No checksum or durability guarantee was removed.
