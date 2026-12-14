# Safely replacing a packed snapshot

Use this for **existing VINDBP1 or VINDBP2 snapshots** under your control on a local macOS or Linux filesystem. The target keeps its format; neither rewrite nor rollback converts P1 to P2 or vice versa. For initial creation, `pack` and `pack-paged` still refuse to overwrite files. A rewrite replaces the **entire catalog**: a collection or record omitted from the edited VDON file is removed. This is not a journal update, a database migration or a repair command.

## Edit, publish, undo

Start with a closed, trusted snapshot in a private directory. Use the exact target filename and case throughout. Capture its revision **before** editing. This example uses the Go CLI and Node to read the JSON receipts, not to store documents.

```sh
npm run build:engine
# For a first local experiment, create a NEW snapshot:
bin/vindb pack examples/catalog.vdon catalog.vindb

# Capture the verified base and export an editable copy.
base=$(bin/vindb snapshot-hash catalog.vindb | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).sha256')
bin/vindb unpack catalog.vindb edited.vdon
# Edit edited.vdon and close the editor before continuing.
bin/vindb rewrite edited.vdon catalog.vindb "$base"
```

The revision is the lowercase SHA-256 of **all** file bytes, including integrity metadata. Save the receipt: `sha256` is the new revision, `previousSha256` the old one, `bytes` the new size, and `backup` the path to a private, independent copy of the original. Byte-identical rewrites return `changed: false`, `backup: ""` without replacing the inode.

To undo a change, pass the two hashes from **that receipt**:

```sh
bin/vindb rollback catalog.vindb NEW_SHA256 PREVIOUS_SHA256
```

Rollback verifies the named copy, restores the previous bytes exactly, and backs up the displaced version in turn. A missing or mismatched backup fails closed. Neither operation will replace a corrupt current file; recover into a new path using an independently verified copy instead. This is a content revision, not a sequence number: returning to identical bytes returns to the same hash.

**On revision conflict**, keep your edited VDON, export the latest version separately and reconcile changes. Never automatically retry stale edits with a fresh hash. If output was lost or directory sync failed after rename, use `snapshot-hash` to see what is visible before deciding what to do next. A successful read alone does not confirm crash durability.

## What is protected

- A persistent `.vindb-rewrite.lock` serializes cooperating writers per target directory, including through rename. Do not replace or remove the lock. The source should be a closed, data-only VDON file. Use a dedicated directory without external writers, file-sync clients or concurrent changes to its paths. Advisory locks cannot prevent non-cooperating edits. Symlink file arguments, special files and multiply linked targets are rejected.
- Under the lock, VinDB matches the expected revision, verifies the complete existing snapshot and compiles the edit. It stages a private file alongside the target, syncs it and validates the complete candidate. Before publication it saves and syncs an independent previous copy and rechecks the exact staged, backup and current bytes. Only then does one same-directory rename switch the target. Already-open readers keep the old file; reopen to see the new version.
- Success follows parent-directory sync. File sync uses the same primitive as the journal (F_FULLFSYNC on macOS, fsync on Linux). A replacement is a new owner-only file; custom modes, ACLs and extended attributes are not copied. Hashes detect mistakes and corruption, not adversarial replacement.
- Keep room for the old snapshot, staged new snapshot, and backup, plus earlier history. Each distinct displaced version retained for this basename gets a `.vindb-<name hash>-<revision>.previous` sibling. Copies are reused only after verification. There is no automatic retention policy. Archive or remove unneeded versions deliberately, offline; deleting a copy disables that rollback. Keep backups on separate storage too.
- A killed process may leave private `.vindb-rewrite-stage-*` or `.vindb-journal-*` temporaries. They are never treated as published data or rollback history. Inspect and clean only identified leftovers while writers are stopped. Run `cd engine && go test -race -run '^TestRewrite' .` to exercise writer conflicts, corruption, and process kills at five publication boundaries for each format. These are not host power-loss or network-filesystem tests.
