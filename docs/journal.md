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

## Keep records and indexes on disk

The paged journal is opt-in. `page-journal` writes `VINDBJ4` for a primary-only collection or `VINDBJ5` when the schema declares secondary indexes. The existing writer remains the default. Close the owner and write to a new path:

```sh
node src/cli.ts page-journal catalog-checkpoint.vj catalog-paged.vj
bin/vindb journal-verify catalog-paged.vj
```

Open the new file with `openJournal()`. The reader opens a small directory, seeks to the page containing the ID, checks that page, then decodes the row it needs. Opening the journal does not verify pages it has not read. Run `journal-verify` for a full check. Backup and conversion verify the whole file before publishing a new one.

Puts, deletes and patches still commit in revision-checked batches and wait for sync before acknowledgment. New writes go into an overlay loaded from an 8 MiB append tail. If that tail is full, the next commit is refused before any bytes are written. Close the owner and run `page-journal` again with a fresh destination to fold the tail into the base. To return to the regular checkpoint format, use `compact-journal` on the latest closed file, rather than reopening an older copy that misses new commits.

J5 stores named secondary indexes in checksummed pages tied to the same manifest and base revision as the records. Equality and range reads merge those pages with the current write tail. A patched or deleted row hides its old index entries. Query order and cursor rules are the same as on J1–J3. J5 checks each index page it reads, and full verification compares every posting to the base rows. Older builds cannot open J5.

The directories, cached pages, and write tail still require memory. Export, conversion and J5 full verification can materialize the full base. Deep range pages revisit earlier postings, and equality totals walk all matching postings. The existing primary-only J4 format is unchanged.

### Startup, memory and read tradeoff

On a Mac arm64 with Node 25, both files held the same 50,000 synthetic documents and had no write tail at opening. Over 15 paired runs with a warm OS file cache, median native-process startup plus one verified read fell from 52.72 ms (J3) to 3.04 ms (J4). Median owner RSS just after the first read fell from 53.8 MiB to 5.3 MiB over five measurements. This is resident memory at that point, not peak memory. The J4 file was 3.7% larger.

In a separate 200-operation sequence with 90% reads and 10% synced patches, median reads took 20 µs (J3) and 65 µs (J4). Both formats took roughly 3 ms per patch. J4 avoids loading the full collection at open; J3 still wins on warm random reads in this fixture. Run `node benchmarks/journal-paged.ts 50000` to repeat the comparison.

### Named indexes under writes

The same 1,500 [USGS event records](https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&starttime=2024-01-01&endtime=2024-02-01&orderby=time-asc&limit=1500) were loaded into J3 and J5. Both indexed integer `time` and `updated`. Corrections, the deletion and padding in the tail were generated for the test. No deletion was inferred from missing events. Padding was kept out of the query results to isolate the cost of replay.

| Tail used | Open + first 25-row range, J3 / J5 p50 | Warm range, J3 / J5 p50 |
|---|---:|---:|
| 0 | 6.02 / 3.71 ms | 0.09 / 0.53 ms |
| 4.00 MiB (50%) | 11.03 / 8.32 ms | 0.09 / 0.52 ms |
| 7.60 MiB (95%) | 14.90 / 12.23 ms | 0.09 / 0.52 ms |

This is a macOS arm64, Node 25, warm filesystem-cache run. Each tier used eight paired opens and 80 warm reads per format. A separate 90:10 read-to-patch pass at each tier checked the same results under writes. It recorded four synced patches per format per tier, too few to claim a write-speed win. The compact base used 135,696 bytes for J3 and 247,073 bytes for J5 with two on-disk indexes. J5 refused a commit that would exceed the cap without changing the file.

Run `node benchmarks/journal-secondary.ts` for the deterministic synthetic workload, or pass a GeoJSON file as the first argument. The observed USGS response SHA-256 was `caf3563f3f56576516bef1500a02cef64423ea3f21161ff8872e26245e2054a9`; the normalized rows were `3ba247f652733d91c38c84e7f9ca4e196a1f7e3ded84d5d75c324751dd24fa3b`. The next two optional arguments check the raw and normalized hashes in that order. USGS may revise the data; leave the raw hash argument empty to check just the rows.

### Reusing verified primary pages

J5 now keeps up to 16 verified primary pages per open owner, with a 1 MiB budget for reusable page data and decoded directories. A larger page stays readable but is not retained in that cache. An explicit full verification rereads the file. J4 and the on-disk formats are unchanged.

On the same 1,500 USGS rows and an identical tail at 95% of its cap, two before/after runs put the median warm 25-row range at 0.512–0.527 ms before and 0.112–0.114 ms after. Median opening plus the first range was 11.97–12.17 ms before and 11.87–13.15 ms after. This is a repeated-query win, not a startup or all-workload claim. Run the same benchmark against each built binary using `VINDB_BINARY`.

### Deep pages

A J5 range now resumes from the last returned value and record ID rather than counting from the start. Bounds, direction, revision and the open owner still bind each cursor. Keep the token opaque. Unusually large keys use the offset path to keep cursors small. This changes neither the file format nor J3.

On 50,000 synthetic rows with repeated ranks and three live edits, two macOS arm64 runs measured a median of 7.91–8.12 ms before and 0.42–0.44 ms after for 25 rows following row 48,000, across both directions. First pages stayed around 0.31–0.35 ms. The test checks exact records and order at depths 0, 24,000 and 48,000. Run `node benchmarks/journal-pagination.ts /path/to/previous/vindb /path/to/current/vindb` to compare two binaries.

### Opt-in automatic compaction

For a private local J4 or J5 journal, use `openJournal(path, undefined, {autoCompact: true})` or `vindb journal-serve FILE --auto-compact`. The default remains off. A commit that would cross the 8 MiB tail cap pauses while the owner builds a verified replacement. The old and staged inodes are both locked during publication. The engine syncs the replacement and its directory before it will append the new commit. An error after publication stops the owner and requires reopening; an error before publication leaves the old journal in place.

This preview requires a journal no larger than 32 MiB when rotation starts, a regular single-link mode-0600 file, and a stable owner-controlled directory on a local filesystem. Keep all processes that open the file on the current engine version while this mode is enabled. Do not rename or link the journal externally. Compaction loads live records for verification, so 32 MiB is a source-file limit, not a RAM limit. A killed process may leave an unpublished `.vindb-rotate-*` file; don't reuse it as a journal. Keep independent backups.

On seven macOS arm64 runs with 500 synthetic records and repeated 1.46 MiB updates, the file shrank from 7.70 MB just before rotation to 3.09 MB after the triggering commit. Median acknowledgment was 15.17 ms for ordinary updates and 48.82 ms when rotation was needed. The subprocess tests killed owners before and after file sync, after rename, and after directory sync; reopening preserved acknowledged data and named indexes. These are process-crash tests, not hardware power-loss certification. Separate fault-injection tests simulate a partially written file with no space left, a failed file sync, a refused rename, and a failed directory sync. Before rename, bytes remain unchanged. After rename, the uncertain owner refuses writes. A fresh owner can read the previously acknowledged revision and its indexes in all four cases. These tests do not fill a real disk. Run `node benchmarks/journal-auto-compact.ts` after building the engine to repeat the measurement.

### Verification allocation

Staged J4 and J5 files are checked one primary page at a time against the source records. The verifier still checks every record and secondary posting, but no longer keeps a second copy of the entire record map.

For a staged 15,000-row J5 file with two indexes, three runs on an Apple M3 Pro cut the median verification time from 122 ms to 93 ms. Total allocation per run fell from 121 MB to 83 MB, measured by the Go benchmark. These are allocations during candidate verification, not peak RAM or total compaction time. Repeat with `cd engine && go test -run '^$' -bench '^BenchmarkVerifyPagedCandidate$' -benchmem -count=3`.

## What to build next

Measure peak memory during full compaction and test storage failures on more filesystems. A server, users, extra drivers, and native date and binary values come later.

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

## Multiple collections in one writable file

Use an opt-in catalog journal (`VINDBJ6`) when a change must reach more than one collection together. Existing J1–J5 files keep their original APIs and formats.

```ts
import { createCatalogJournal, openCatalogJournal } from "./src/api.ts";

await createCatalogJournal("./shop.vj", [
    {collection:"Customers", idField:"id", indexes:["balance"]},
    {collection:"Orders", idField:"id", indexes:["state"]},
]);

const db = await openCatalogJournal("./shop.vj");
try {
    const {revision} = await db.getMany([
        {collection:"Customers", id:7},
        {collection:"Orders", id:"A12"},
    ]);
    await db.commit(revision, [
        {collection:"Customers", changes:[{put:{id:7, balance:20}}]},
        {collection:"Orders", changes:[{put:{id:"A12", state:"paid"}}]},
    ]);
    console.log((await db.collection("Orders").get("A12")).record);
} finally {
    await db.close();
}
```

The commit is one checksummed frame and one file sync. A crash cannot leave one collection committed and the other rolled back. The revision check is global, so a racing commit can require a retry even when it touched a different collection. Read both records in one `db.getMany()` to get a consistent revision; separate calls can see different commits. A range cursor is scoped to its collection and invalidates when that collection changes or the engine restarts.

- **Exact IDs:** the engine selects the collection and then looks up the typed ID directly. Numeric `7` and string `"7"` are different. Batch reads return requested order, duplicates and `null` for misses. No collection scan or transaction replay on the read path.
- **Shared values and deltas:** if the exact same eligible field value appears more than once in a commit, even across collections, the first stores the value and the rest store a small reference. This is the binary version of the `^2` idea, not new handwritten VDON syntax. References never cross a transaction boundary. A `patch` logs the ID, fields to set, and fields to unset instead of rewriting the complete row. A patch cannot change the ID.
- **Limits:** schema fixed at creation; up to 256 collections, 10,000 changes per transaction, 16 MiB per frame and 256 IDs per batch read. Live rows and indexes are still held in RAM. J6 replays its entire history; the J7 checkpoint below removes superseded history. J1–J5 maintenance and parity commands do not operate on the catalog formats. Use J5 if you need disk-backed indexes for one collection.

### Compact a closed catalog

```sh
bin/vindb journal-catalog-compact ./shop.vj ./shop-checkpoint.vj
```

Or use `compactCatalogJournal(source, freshPath)` from TypeScript. Stop every writer before compacting and switching paths. The command takes a shared lock on the closed source, creates a new file, reopens and compares it against every source row, then publishes without overwriting. It preserves schemas, secondary index definitions and the global revision. Keep the old file if you need transaction history; if you resume writing on the checkpoint copy, it becomes the new authoritative file.

The output is versioned as `VINDBJ7`. It binds the schema to its ordered, checksummed checkpoint chunks, rejects missing or partial chunks, and can repair an incomplete transaction **after** the verified checkpoint. Open it with the same catalog API and append normally. It still loads current rows and rebuilds indexes in RAM; offline compaction also holds both source and verification state. This is not online rotation, a disk-backed catalog, or a power-loss guarantee.

On an M3 Pro synthetic fixture (20,000 live rows, 100,000 patches, 520 revisions), the file shrank from 2,360,761 to 855,038 bytes and median new-process open plus the first two reads fell from 143.6 to 23.4 ms (seven alternating trials, warm OS cache). Compaction and verification took 187 ms in that run. Re-run with `node benchmarks/catalog-checkpoint.ts` after building the engine.

### Share the writer on one machine

Embedded use starts one owner process per file. Separate application processes may talk to that same owner over a private Unix socket instead of trying to own the file themselves:

```sh
mkdir -m 700 /tmp/vindb-demo
bin/vindb journal-catalog-listen ./shop.vj /tmp/vindb-demo/c
```

Use `connectCatalogJournal("/tmp/vindb-demo/c")` with the same TypeScript API. It accepts up to 32 local client connections and serializes commits. The socket is for trusted clients running as the owner user, not a network or multi-tenant interface. Run under a supervisor if you want restart on process failure. After a hard kill, remove a stale socket only after confirming that its owner has stopped. If storage returns an uncertain write outcome, the owner stops accepting operations; stop it, reopen and check the committed revision before retrying.

### Reconcile an uncertain catalog commit

A lost reply does not tell you whether a transaction ran. Include a unique
operation ID in a separate collection in the same transaction as the changes.
After an uncertain reply, reopen the journal and read the marker and affected
records together with `getMany()`. If the marker is present, check that its
contents match the original request. If it is absent, recompute against the
current revision before retrying. This is an application pattern, not automatic
deduplication.

Run `node --test tests/catalog-recovery.test.ts` after building the engine.
For both J6 and J7, the drill kills the owner before dispatch or after the
native reply but before delivery. It checks all three collections and their
indexes, rejects stale and damaged backups, and restores to a fresh local
directory. This simulates process loss, not a power cut or a host failover.

### Move a verified copy to another host

`db.backup(freshPath)` returns `{revision, sha256, bytes}`. It writes and verifies a complete, committed copy, never overwrites a destination, and pauses operations on this owner while copying. Copy the backup off-host and retain its trusted receipt separately. On the replacement host, call `restoreCatalogJournal(backup, freshPath, receipt.sha256)` or `bin/vindb journal-catalog-restore BACKUP FRESH_PATH SHA256`. It verifies the exact digest and replays the copy before publishing it. Check the returned revision against the trusted receipt.

This is a recovery primitive for self-hosters, not continuous replication or automatic failover. Before routing writers to the copy, make sure the old instance can no longer accept writes. Anything acknowledged after the backup revision is not on that copy. Do not put writable journals on a shared network filesystem to try to bypass this limitation.

### Measured on a two-collection fixture

Run `node benchmarks/catalog-journal.ts` after building the engine. The fixture inserts 10,000 generated records, then applies 32 batches of eight small patches. On an M3 Pro (Node 25.2.1, Go 1.24.4):

| Workload | One J6 catalog | Two independent J2 journals |
| --- | ---: | ---: |
| Inserts sharing a policy value | 446,172 B | 3,343,655 B |
| Patch tail, same fixture | 4,928 B | 87,780 B |
| Inserts with per-record policy values (`--diverse`) | 3,626,042 B | 3,626,435 B |

Warm single-ID lookups through the TypeScript API, including local stdio and JSON, had median times of 20.1–20.3 µs for J6 and 19.7–20.0 µs for J2 across three shared-policy runs. One 64-ID batch spanning both collections took a median 240–244 µs in those runs. The two J2 files are only a size and point-read reference: their writes do not form one atomic transaction. Shared-value savings depend on the data; the diverse case had essentially none on insert.
