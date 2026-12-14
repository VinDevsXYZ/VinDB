# Transactional journal preview

Use the transactional journal when a **single local writer** needs small atomic updates to a pilot collection, with more than exact-ID reads. Use an immutable VDON generation for compact, shareable, rebuildable catalogs. Publish a generation from a selected journal revision with `export()` and `buildVDON()`. The new mutable journal (`VINDBJ2`) uses checksummed, native typed VDON binary frames rather than JSON documents; it is not hand-editable. Use `.vdon` for the human-editable form. Existing `VINDBJ1` journals remain readable/writable as legacy. Upgrade a **closed, verified** backup to a new native file with `node src/cli.ts upgrade-journal old.vj new.vj`; it preserves revision history, schema, values and indexes and doesn't replace the original. The TypeScript protocol still accepts and returns JSON-shaped documents; that's not the storage format.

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
- Secondary indexes support equality for strings, safe integers, booleans and explicit null. Missing fields are not indexed. They are rebuilt on every open. No range scans or aggregation.
- Backups made through the owner capture one committed revision and never overwrite. Restore verifies a complete backup under a shared lock and atomically installs a fresh file. This is an offline copy and recovery procedure, **not** multi-host replication or automatic failover. Keep independent backups and drill actual restores.
- This is a RAM-resident, single-collection alpha with an append-only journal; restart work and file size grow with the log. There is no compaction, cross-collection transaction, multi-host automatic failover, or production cutover. Process-kill tests do not certify power-loss behavior across storage devices or storage providers.

## What to build next

1. **Checkpoint and compact.** Start with a verified checkpoint of one committed revision. Reopen from that checkpoint plus the remaining log. Prove that a failure during publication preserves every acknowledged commit, and measure reopen time after many updates to the same rows.
2. **Move mutable indexes off the heap.** A checkpoint cuts replay time but still leaves the collection in memory. Measure peak memory as the working set outgrows RAM. Keep the single-writer contract until the new storage path has passed crash and restore tests.
3. **Add ordered queries and field updates.** Start with typed ranges, explicit sort order and stable cursors on a named index. Add field updates to the same revision-checked commit as full-document puts and deletes. Specify how missing fields and null sort, and reject unsupported queries rather than silently scanning. The VDON interpreter already has range predicates for text files; it does not run them against journal indexes.

A server, users, extra drivers, and native date and binary values come later. Benchmark ordinary file storage, atomic JSON replacement and VinDB separately. Compare write throughput only at equivalent acknowledgment and recovery guarantees.

## Release gates

| Gate | Evidence |
|---|---|
| Acknowledged batch survives owner `SIGKILL` | Tested through native subprocess for 8 successive reopen cycles |
| Concurrent updates do not get silently lost | 126 exact increments by 7 contending callers; independent OS owner refused; stale revisions fail |
| Atomic validation/recovery | Invalid batch makes no changes; six incomplete tail boundaries discard no prior commits; complete corrupt frame fails closed unchanged |
| Backup and restore | Verified and restored exact historical revision, deletion, documents, and indexes to a different destination |
| Catalog validity | Synthetic fixture validated through every lookup; no live VinDevs data used |
| Production primary, power-loss, fleet failover | Not certified; require hardware/fault testing, disk exhaustion, backup monitoring, compaction and bounded startup, single-authority rollout, and failover design/testing |

Do not route real messages, payments or accounts to this preview. Next pilot is a rebuildable non-sensitive catalog, with the previous store retained. Do not cut over the source of truth based on the synthetic tests.

## Native journal codec measurement

On Apple M3 Pro with Go 1.24.4, three runs of `cd engine && go test -run '^$' -bench BenchmarkJournalFormats -benchmem -count=3` encoded, framed and decoded the same two-document batch. Legacy JSON: 395 bytes/frame, 5.98–6.05 µs/op. Native typed VDON: 300 bytes/frame, 3.67–3.73 µs/op. These measurements exclude file writes and `F_FULLFSYNC`; don't read the codec result as a commit-latency gain. No checksum or durability guarantee was removed.
