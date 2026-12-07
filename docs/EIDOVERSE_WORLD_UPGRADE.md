# Updating Eidoverse with older world saves

The managed Eidoverse update checks saves before changing Git branches or
restarting the sequencer. The old `log.jsonl` format is incompatible with the
current sequencer, even if the site's HTTP page loads. An interrupted
conversion (`translation.lock`) or unrecognized `world.jsonl` also stops the
update when it affects the selected world. Other worlds are reported as
warnings when the selected world is known and present. If there is no confirmed
selection, the check blocks on any incompatible save rather than guessing.

The recognized marker is the v4 `eidoverse-log` genesis in `world.jsonl`.
A newer or unknown marker must be reviewed before updating. This disk check
is not a test of world replay, browser join, or
PortOS agent presence/projection. A current-format world can open in the browser
while an older PortOS world client is refused with WebSocket code 4005.
The managed Eidoverse update handles the separate Eidoverse checkout;
PortOS's own `update.sh` and `update.ps1` do not pull Eidoverse forward.

## Recover an older save from Update

Sign in to Eidoverse as an existing owner of the selected world in the same
browser. If you signed in after opening PortOS, reload PortOS so its connection
can use the current sign-in. Then choose **Update** on the Eidoverse page or
the managed app's Git tab. If Git is already current, use **Check saves &
update** in the Git tab; if the UI wants to sync the fork first, choose
**Update from published branch** to keep the reviewed deployment target. A configured world-scoped resident credential can
also prove ownership, but only if the resident was already a bound owner.
Enrollment, a matching display name, or the PortOS operator role alone does
not make an account a world owner.

For a single selected legacy world, PortOS resolves and stages the exact
reviewed deployment commit. It rehearses on private copies of the log, poses
and referenced model originals. If the installed checkout is clean and can
fast-forward and the reviewed runtime proves an existing bound owner, the
managed update proceeds without a separate conversion command. A fork sync can
change the target: finish that separately, then run **Update** against the
resulting deployed branch. Other saves are not converted.

The first rehearsal uses empty asset and identity directories and a temporary
custody key. Its report identifies the original models referenced by the save.
PortOS copies only those regular, self-contained GLB or VRM files from the
managed optimized store or the registered companion model library. It checks
store filenames against the hashes of their bytes. A second dry run reports
how many originals the importer could hash. PortOS rechecks the source and
copied bytes before showing the verified and missing counts. Rehearsal accepts
up to 256 originals of up to 256 MiB each, with a 2 GiB total limit, and a
refusal names the model and the check it failed.

These counts cover original model bytes, not rendering quality. A scratch
report cannot approve a live migration. The pinned Worlds CLI then reviews the
selected live source with the existing account proof, receives the credential
only through standard input, and binds its approval to the source, target
and credential. No credential or approval appears in PortOS history.

After installing the reviewed version, PortOS stops the managed sequencer and
checks that its loopback listener is closed. The Worlds CLI takes its exclusive
root lease, verifies a backup, converts, and replays the new log to check
existing owner permissions before reopening Worlds. Backups are retained in a
private directory outside the world root under PortOS data. PortOS restarts the
app only if it was running before recovery. A successful update is not a
test of the browser or the separate PortOS resident's projection. After it
succeeds, PortOS enrolls its resident and makes sure it is an Owner (see
[the Eidoverse feature guide](./features/eidoverse.md)).

A legacy save PortOS can't convert (no owner account binding) can instead be
set aside: stop Eidoverse Worlds, move every legacy world folder (one holding
`log.jsonl`) out of the worlds directory into a backup location under PortOS
data, and run **Update**. Move them all: while the selected world's folder is
absent, any remaining legacy save still blocks the update, so a stale world
selection can't hide your real save. With no save to convert, the update goes
straight through, and PortOS founds a fresh world owned by its resident. **Refresh World** then projects the
content again; the old save's chat history stays only in the backup.

If an owner has no verified account binding, an asset is missing, or the save
cannot be translated without changing ownership, **Update** stops without
converting the save and offers **Resolve with agent**. Sign in with an existing
owner account and retry if the only blocker is the credential. Don't assign
new ownership to get around the check. A missing apply receipt or incomplete
rollback leaves the root held; don't delete `.world-root-lease` or
`.portos-managed-recovery` or launch the sequencer around them. For an
intentionally shared root, all writers must be stopped or use the compatible
Worlds lease protocol; this workflow only manages the local PortOS runtime.

For interrupted swaps, pre-names saves or unreadable logs, leave the originals
and any lock file in place. Use the target revision's
`tools/import-v1/README.md` to choose the correct recovery path. Do not rename
an old log to `world.jsonl`, delete its directory, or try the legacy importer
on an arbitrary newer or damaged log.
