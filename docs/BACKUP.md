# Backup & Restore

Use **Settings → Backup** to save a destination, schedule backups, run one
manually, download a snapshot, or restore its database. The dashboard's
**Backup** widget restores files. Each snapshot combines a copy
of `data/` and a PostgreSQL dump. Keep the destination on storage that will
survive the loss of this install. Treat it as private because both parts can
contain personal records and credentials.

Backup configuration, manual runs, downloads, deletion, and restore require
operator authority. With authentication enabled, use a verified human or
delegated agent session. With authentication off, these actions require a
genuine local connection. Scheduled runs use the saved operator settings.

## Set up and check backups

1. Set and save the destination in **Settings → Backup**. Enable the schedule
   and choose a time in your configured timezone. A saved destination with no
   explicit schedule defaults to midnight. Clearing the destination or
   disabling backups stops scheduling. Saved changes take effect immediately.
2. Run a manual backup after saving. Check that the run completed and the
   PostgreSQL dump succeeded. A **degraded** run can leave usable files, but
   check its warning before relying on it. A failed dump cannot recover
   database records. **Last successful run** tracks the latest complete
   snapshot even when a newer attempt fails.
3. Check retention. New installs keep 30 eligible snapshots by default.
   Existing configurations without a limit keep all completed snapshots.
   Only a healthy run prunes, and only in this machine's namespace. Pruning
   skips snapshots being read and can clear older interrupted runs even with
   Unlimited retention. Deleting a snapshot from history is permanent. If
   removal fails after it starts, History marks the snapshot **Deletion pending**
   and offers a deletion retry. A later successful backup also retries pending
   deletions in its own namespace, including under Unlimited retention.

### What a snapshot contains

Look under `<destination>/snapshots/<hostname>/<snapshotId>/` for `data/`,
`portos-db.sql`, and `manifest.json`. The manifest records checksums for
both the files and the SQL dump. Older snapshots may sit directly under
`snapshots/`. On a shared destination, use the source shown in history to
distinguish snapshots taken at the same time on different machines.

New manifests record the source path style. On POSIX, restore preserves
literal backslashes in filenames, while Windows manifests use them as
separators. For older manifests, POSIX restore tries the literal name first.
New snapshots preserve symlinks as links, including dangling links and links
to locations outside the snapshot. Backup, restore, and rehearsal check the
recorded link target text without opening the target. Older manifests
continue to verify the file contents they recorded.

Each snapshot contains a complete file tree. On a destination that supports
hard links, unchanged files can share their bytes with this machine’s previous
healthy snapshot. Deleting a snapshot releases file data only after its last
hard link is gone. Restore and download work from any retained snapshot.
The dashboard Backup widget shows how many regular files were copied and linked.
The manifest records the number of checksums reused from linked files, plus the
reason for a full copy when the drive or snapshot history prevents linking.
The `directory-identities.json` sidecar records source device and inode numbers
beside the manifest. A directory moved onto an existing name receives a fresh
subtree even when every file has the same size and modification time as its
predecessor. Older snapshots without the sidecar can still supply a reference
and can be restored. When the source filesystem provides no usable inode,
the manifest records `identity: "unavailable"` and recently changed directories
receive fresh copies. Missing identity records also trigger a subtree copy.
A path that changes between a file, directory, or symlink triggers a full
copy for that run. Files modified during the reference backup’s time window
receive fresh copies. The six protected records (`settings.json`,
`providers.json`, `instances.json`, `managed-visitor-credentials.json`,
`managed-untrusted-credentials.json`, and `private/api-keys.json`) always receive independent copies so credential
restore can require a single-link source and destination.
Treat snapshot files as read-only. An in-place edit affects every hard link.

The Backup tab shows the default exclusions and which can be turned off.
Worktrees, browser profiles, and some caches are always excluded. Cloned
repositories, downloads, intermediate training checkpoints, and film workspace
renders are examples of exclusions you can turn off. Deployed LoRA weights,
authored film sources, and published CoS terminal recordings are included by
default. Review [Storage](STORAGE.md) for where specific records live.

Additional Exclude Paths still apply when a default exclusion is turned off.
PortOS anchors a plain pattern at the root of `data/`, so `cache/` applies
to `data/cache/`. Use `**/cache/` only when you intend to exclude directories
with that name at any depth.

### If the database dump fails

Check PostgreSQL connectivity and the reported dump error. The backup needs
a `pg_dump` client at least as new as the server's major version. PortOS
can discover clients in Homebrew and Postgres.app. Set
`PORTOS_PGDUMP=/path/to/pg_dump` in the server environment if you need to
select one explicitly. After fixing the cause, run another backup and
confirm it includes the dump.

## Rehearse a restore

In **Settings → Backup → Snapshot history**, choose **Rehearse restore** next
to a completed snapshot. The report records the SQL dump checksum and
completeness, a fresh SHA-256 check of every manifest data file, and an rsync
dry run against an empty temporary directory. The dry run plans a transfer
without copying media. The report shows how many manifest files were checked.
For older snapshots without recorded exclusion metadata, current defaults are
shown for reference. PortOS dumps exclude row data from `restore_receipts` and
`media_assets`. Time Machine and other external backups have their own
verification procedures.

Database replay needs a local Docker engine in Linux container mode, with the
PortOS-pinned PostgreSQL image loaded. If the image is missing, load it with
`docker pull "$(node scripts/lib/dbImage.js)"` from the PortOS checkout (or pass
the image reference printed by that Node command directly to `docker pull`).
The rehearsal never pulls an image automatically. Keep enough temporary disk
space for up to two SQL copies. The isolated server uses a 2 GiB scratch
filesystem and a 3 GiB container memory limit. Dumps that exceed this scratch
capacity need a separately provisioned offline verification environment.

PortOS replays the checked SQL in a single transaction into a disposable
`portos_rehearsal_*_test` database. The container uses its own PostgreSQL
cluster and has no network or host mounts. The read-only smoke checks verify
required tables, the vector extension and aggregate counts. PortOS never
opens its live database or invokes the live restore workflow during rehearsal.
Cancel from the progress panel or close the view to stop the rehearsal. The
report records whether cleanup succeeded. A later rehearsal removes stopped
or expired rehearsal containers belonging to this install.

The latest redacted report is saved beside the snapshot as
`restore-rehearsal.json`, when the backup destination is writable. It records
the checks at the displayed time. Rehearse again after moving or repairing a
snapshot. For API clients, `POST /api/backup/snapshots/:snapshotId/rehearse`
streams progress and a terminal report. To cancel while staying connected,
`DELETE /api/backup/snapshots/:snapshotId/rehearse/:runId` uses the run ID
from the progress stream.

## Restore files

When a file restore includes CoS files, PortOS records a checkpoint marker in the
Persistent Mind's trajectory. Committed PostgreSQL restores record their own marker
before reopening database access. The next wake sees the snapshot ID, restore scope,
and timestamp. Backup previews leave the trajectory untouched.

1. Open **Settings → Backup → Snapshot history**, find the snapshot by source
   and date, and select **Restore files**. You can also use **Restore** in the
   dashboard's **Backup** widget.
   Choose the whole file tree or a path relative to `data/`. Preview the
   scope and check which existing files may be overwritten.
2. Address any preview warnings before confirming. PortOS verifies the
   selected files against the manifest when one exists. An older backup
   without a manifest is shown as unverified. A corrupt manifest or a
   checksum mismatch blocks the restore. Failed, incomplete, and
   interrupted snapshots cannot be restored through the UI.
3. Confirm the file restore. It overwrites matching files and keeps live
   files absent from the snapshot, except inside directories flagged for
   replacement in the preview. A conflicting directory and its contents are
   removed when the snapshot has a file or symbolic link at that path. Restore
   refuses to remove protected data or replace a parent outside the selected
   scope. A transfer error can leave a mix of old
   and restored files. Check the reported transfer and reload errors before
   putting the affected features back into use.

### Restore individual stores while PortOS is running

Use the smallest scope that covers what you need. A full file restore is
subject to the same requirements as the individual stores below.

| Scope | Before and after confirming the preview |
| --- | --- |
| `settings.json` | Wait for the restore to finish before making further edits. PortOS lets admitted saves finish before copying and reloads its settings cache before queued saves continue. |
| `managed-visitor-credentials.json` | Use this exact path to restore managed visitor credentials. Credential changes wait for the restore to finish. |
| `managed-untrusted-credentials.json` | Use this exact path to restore managed untrusted-content credentials. Credential changes wait for the restore to finish. |
| `cos` | Stop the CoS daemon and Persistent Mind, then finish or stop active agents. Pausing the daemon alone is insufficient. PortOS reloads CoS configuration and runtime state after the transfer. Restart PortOS before using CoS if either reload fails. |
| `cos/task-schedule.json` | Use this exact path to recover schedules alone. Queued schedule edits continue against the restored file after it has been normalized and the new schedule is published. |
| `brain` | Brain record and journal writes wait during the transfer. PortOS clears cached journal locations and bridge mappings and rebuilds the sync log index before queued writes resume. |
| `history.jsonl`, `jev/heads`, `jev/embedding-heads`, `local-llm/jev-shadow.json`, `local-llm/abuse-guard-shadow.json`, or `meatspace/daily-log.json` | PortOS invalidates the affected caches before queued edits continue, including nicotine and alcohol summaries after a daily-log restore. |
| `health` or one day under `health/` | Let the restore finish before checking the recovered days. PortOS drains admitted day writes, invalidates its Health caches, and then lets waiting imports continue. |
| `media-models.json` | Wait for the restore to finish before editing the registry. If the registry reload fails, edits remain unavailable until a successful restore or a restart reloads it. |

On POSIX, file restore publishes `settings.json`,
`managed-visitor-credentials.json` and `managed-untrusted-credentials.json` at mode `0600`, including from older
snapshots with broader permissions. Preview reports needed permission changes.

### Restore an inbox from before migration 081

PortOS refuses a scoped preview or restore that selects `brain/inbox_log.jsonl`
without a usable newer inbox in the same scope. This includes the exact JSONL
path and the `brain` folder when the JSONL is its only usable inbox format.
Scoped restores keep the live migration ledger, so they cannot replay the
upgrade that makes those captures readable.

If the snapshot has a readable migration ledger with migrations 081 and 200
pending, preview a full file restore to replay the conversions in order. To
recover only the inbox, upgrade a disposable copy of the snapshot, make a fresh
snapshot of the upgraded data, and restore the `brain/inbox` folder from it.

### Federation identity is kept unless adopted

When the snapshot belongs to a different federation identity, file restore
keeps the current `data/instances.json`, including its pair credentials.
Use **Adopt the snapshot's identity** only when replacing a retired machine.
Preview again after changing that option. A restore that installs peer
settings can interrupt peer activity while those settings are replaced.

### Database authority is not restored

Machine-local authority records, including `data/database-authority.json` and
peer execution authority, stay with the destination install. File restore
also preserves the destination's active database maintenance and restore
recovery journals. Some snapshots contain machine-local records as recovery
evidence. See
[Database cutover recovery](STORAGE.md#cutover-recovery) for the cutover journal and recovery commands.

## Restore PostgreSQL

1. Keep a current complete backup before replacing database contents. Select
   **Restore DB** in **Settings → Backup** for the same source and date if you are recovering
   both halves of an install. File and database restore are independent.
2. Preview the database restore. PortOS checks the dump, its checksum when
   available, and the target database. If the restore cannot find `psql`,
   install a compatible PostgreSQL client or set
   `PORTOS_PSQL=/path/to/psql` in the server environment. If the target
   version check fails, fix connectivity or version access and preview again.
3. Confirm when ready for a **full replacement** of PortOS database contents.
   Current records and tables absent from the dump are removed. The reset
   and replay happen in one transaction. After replay, PortOS upgrades the
   schema and repairs peer sync state before reopening normal database work.
4. If **Resume recovery** appears in the Backup tab, use it to finish the
   recorded restore. A replay can commit before repair finishes. Leave the
   recovery journal in place and preserve the dump and logs. If the journal
   is unreadable or the commit outcome is unknown, keep database writes
   fenced while investigating the restore status and logs.

### Restore an older snapshot

An older dump can replace a newer PortOS database. Preview checks for
unexpected objects and dependencies before reset. If it refuses, inspect the
reported objects before proceeding. After replay, the current schema
upgrades recreate newer tables.

If file restore reports `BACKUP_LEGACY_DB_METADATA`, keep the original
snapshot intact. Stage its historical files and matching dump, when
available, in a disposable offline install on a compatible historical
version. Stage both before running upgrades that import the legacy records.
Upgrade that copy and make a fresh snapshot to preview on the destination.
Snapshots with the old file-based AI usage ledger need their files in place
before database recovery so the upgrade can import it.

## Backup or restore blocked by a publication

While asset publications are running, PortOS copies the bulk of a backup,
links unchanged files from the previous snapshot, recopies files whose
timestamps or metadata make the reference copy uncertain, and copies
credentials. A path whose entry type differs from the reference is copied
privately with its subtree. The manifest records the number of those paths
as `referenceTypeConflicts`. PortOS then reads the staging inventory, drains
admitted work, and pauses new publications while it exports a PostgreSQL
snapshot and checks the data directory against that inventory. It transfers changed paths and new
subtrees, and removes entries that disappeared. When a changed file shares an inode with an older snapshot,
PortOS replaces that link with a private copy. Publications resume during the
database dump and manifest hashing. The metadata scan still visits the
in-scope entries. The Backup widget shows the duration of the pause
(`cutMs`), the paths reconciled during it (`deltaFiles`), and any suspect
files recopied beforehand (`preCutRecopied`). A restore keeps the cut for
its entire replay.

Files that vanish during a backup are skipped when rsync reports only missing
sources. Other copy errors still fail the backup. macOS may write AppleDouble
(`._*`) metadata companions on exFAT drives. These are excluded from the
manifest and from restore. After a failed run, PortOS keeps the newest failed
snapshot for diagnosis and prunes older failed copies from this machine when
they are no longer in use.

If a backup is already running, wait for it to finish and retry the restore.
For a persistent `backup_snapshot_busy` error, use the owner details from the
error and the procedure below.

The shared consistency boundary is implemented in
[backupSnapshotBoundary.js](../server/lib/backupSnapshotBoundary.js) and the
publisher inventory lives in
[backupAssetOwners.js](../server/lib/backupAssetOwners.js), with coverage in
[backupAssetOwners.test.js](../server/lib/backupAssetOwners.test.js).
These sources describe which changes are coordinated with snapshot cuts.

### Interrupted ownership recovery

Plain publication leases track active writers and are unsynced. At the next
backup or restore cut, PortOS clears plain leases whose processes are provably
gone. It also clears plain lease directories that predate the current boot by
at least 60 seconds, even if `owner.json` is missing or unreadable. PortOS uses
the directory's birth time, falling back to modification time when the
filesystem has no birth time.

When the backup process stops, PortOS settles its identified copy or dump
processes, reports the interrupted run in backup status, and releases its
reservation. Startup and the next backup both check for interrupted runs.
Startup, a new cut, or a waiting publication also retires a cut explicitly
owned by a dead backup. A partial snapshot remains ineligible for restore.

Restore and database maintenance cuts, legacy cuts without a purpose, and
uncertain rollback markers stay held across reboots. Plain leases with unreadable ownership from the
current boot also block. Use the following procedure for remaining blockers.

1. Record the blocking owner's ID, PID, generation, timestamp, and path.
   Stop both the PortOS server and CoS runner, along with any other writers
   for the affected data.
2. Match the owner to the logs, inspect the affected files and records, and
   finish or roll back that publication. For an interrupted restore, also
   settle any required cache, index, and database recovery. A failed
   snapshot stays failed.
3. After verifying the data, retire only the exact owner directory while
   the writers are still stopped. Keep its owner record with the incident
   evidence, then restart both processes. A dead PID alone is insufficient.
   If the record is unreadable or the data is uncertain, keep the blocker
   and recover from a verified source.

For moving between native PostgreSQL and Docker, use the coordinated
[database cutover](STORAGE.md#moving-between-docker-and-native). For
maintenance fences and other storage incidents, see
[Database cutover recovery](STORAGE.md#cutover-recovery) and
[workflow maintenance recovery](STORAGE.md#workflow-maintenance-journal).
