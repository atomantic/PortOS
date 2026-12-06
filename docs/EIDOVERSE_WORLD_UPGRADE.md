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

## A blocked managed update

For a single selected legacy world, Update resolves the configured deployment
branch on the supported Eidoverse origin. When its full commit matches a
reviewed importer, PortOS stages that commit in a private detached checkout
and runs its dry run on bounded copies of the log and optional poses. The live
checkout must be clean and able to fast-forward to that target. Fork sync
must already have a known result. Unrecognized targets and saves stay held.
The world page shows the reason and offers **Resolve with agent**, which opens
an investigation for that managed app.

The first rehearsal uses empty asset and identity directories and a temporary
custody key. Its report identifies the original models referenced by the save.
PortOS copies only those regular, self-contained GLB or VRM files from the
managed optimized store or the registered companion model library. It checks
store filenames against the hashes of their bytes. A second dry run reports
how many originals the importer could hash. PortOS rechecks the source and
copied bytes before showing the verified and missing counts. Rehearsal accepts
up to 64 originals of up to 32 MiB each, with a 96 MiB total limit.

These counts cover original model bytes. Patched or optimized rendering,
vehicle hulls, derived lighting, account bindings and live replay require
separate verification. The scratch report hash cannot approve a live migration.

## Reviewing a recovery

Use the exact staged revision’s `tools/import-v1/README.md` and
`tools/world.ts` to check its backup, swap, identity and rollback behavior.
The currently supported CLI cannot attest a v1 founder. A conversion leaves
the founder tier empty. A v1 world with a known owner can be converted with
the CLI's exact-report approval, but a name-only owner can still lose access.
The in-world upgrade endpoint also supplies an ownership claim. PortOS keeps
the update held until a recovery can verify the restricted backup, establish
a writer fence across the selected root and shared identity directory, bind
any ownership decision to a proven account, and verify replay and permissions
before reopening the world. Keep the existing checkout and saves intact while
those prerequisites are outstanding.

For interrupted swaps, pre-names saves or unreadable logs, leave the originals
and any lock file in place. Use the target revision's
`tools/import-v1/README.md` to choose the correct recovery path. Do not rename
an old log to `world.jsonl`, delete its directory, or try the legacy importer
on an arbitrary newer or damaged log.
