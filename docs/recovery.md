# Protected files

Make a protected copy before damage. It carries the original bytes, interleaved parity, independently checksummed frames and a manifest at each end. The original need not exist at recovery time. Live journal and VDON formats do not change.

    node src/cli.ts protect items.vdon items.vdr
    node src/cli.ts check-protected items.vdr
    node src/cli.ts recover items.vdr restored.vdon

Use protect-journal instead of protect for a closed journal or a backup made through db.backup. Journal mode validates by replaying events without tail repair before capture and after recovery. The equivalent TypeScript exports are protectFile, protectJournal, checkProtected and recoverFile. Checking reconstructs and hashes without writing. Recovery stages, verifies the source SHA-256, syncs and links a new file only. Existing files are never replaced. Use a private local directory with advisory locks, hard links and sync; do not edit inputs concurrently.

Use one known-good text/catalog export, or protect all three compiled files (data.vdon, offsets, index) of the same immutable generation separately. Raw protection preserves exact bytes, even malformed ones. It cannot infer missing values after damage has already occurred. Checksums detect accidental corruption, not malicious replacement. Keep trusted hashes and independent backups off-device.

## Limits and costs

- At most 1 GiB per source; chunks of 4096 bytes or the source length if smaller. For N chunks, P = ceil(N/8) interleaved stripes; data chunk i belongs to stripe i mod P. Each stripe has one XOR parity frame and at most eight data frames. Parity precedes all data frames.
- One bad data chunk per stripe is recoverable if its parity survives. The scanner resynchronizes after physical deletions and shifted offsets. Two losses in one stripe, both metadata copies lost, ambiguous frames or a mismatched hash stop recovery, with no partial file published.
- Reports list reconstructed data IDs in recoveredChunks and lost parity stripe IDs in missingParity (zero-based). A healthy archive has two validManifests. Refresh damaged archives after recovery.
- Total bytes = 162 + (N + P) × (44 + chunk width). A 1 MiB input uses 1,192,482 bytes (~13.7% extra, including metadata). A 15-byte input uses 280 bytes. Tests recover the exact original for data = data from for ___ = da__ using parity and the stored length and hash, never guessing text.

## Smaller protected backups

Use `node src/cli.ts protect-compact catalog.vindb catalog.vdr` (or `protect-journal-compact` on a closed journal). The command compresses the original before adding the same interleaved parity and falls back to the original VDR format if the **complete** protected archive would not shrink. `check-protected` and `recover` verify the encoded stream and separately verify the length and SHA-256 of the original recovered bytes. Compact archives require the current tool for restoration; legacy VDR files remain readable. This is archival compression, not a compressed live database.

The same 54,888-record fixture used 2,977,130 bytes as a live snapshot, 3,386,682 bytes as an ordinary protected copy, and 873,702 bytes as a compact protected copy on macOS arm64. Re-run `node benchmarks/compact.ts` after building. This run spent about 98 ms building the compact backup versus 20 ms for ordinary protection, and about 36 ms restoring the compact backup. Ratios depend on the data. Keep independent backups; compression is not a substitute for redundancy or verification.

### Back up source if you can rebuild the index

The same comparison applying **identical compression and parity** to all inputs: re-readable source `.vdon` protected copy 538,362 bytes; minified JSON protected copy 625,302 bytes; compiled `.vindb` protected copy 873,702 bytes. The compiled-file backup preserves an already-built index; the VDON source backup avoids storing a redundant index. With the same compiler, restoring the source and repacking produced byte-for-byte the exact original fixture snapshot. Keep the compiler version and record a snapshot hash if you must reproduce identical file bytes across recovery.

```sh
node src/cli.ts protect-compact catalog.vdon catalog-source.vdr
node src/cli.ts recover catalog-source.vdr recovered.vdon
node src/cli.ts pack recovered.vdon rebuilt.vindb
node src/cli.ts verify-packed rebuilt.vindb
```
