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

## Review and convert a legacy save

1. Find the active worlds root (`WORLDS_DIR` in the managed checkout's
   `.env.portos`, unless exported in the launch environment). Make a verified
   backup **outside** this root, including its custody and identity files.
   Stop all sequencers or other processes writing to this root.
2. In a separate checkout of the **reviewed target revision**, use its Bun
   executable and copy of `tools/world.ts`. Keep the old runtime checkout in
   place. Set `WORLDS_DIR` to the stopped runtime's world root and
   `EIDOVERSE_DIR` to its asset library (from `.env.portos`). Also set
   `OPT_DIR` to the active runtime's optimized asset directory (the active
   checkout's `assets/opt` by default), not the separate checkout's directory.
   Without it, locally uploaded assets can appear missing in the report.
   With those three paths set, run:
   ```sh
   bun tools/world.ts translate WORLD_NAME --dry-run --no-founder-key
   ```
   Review the report, including unmapped or refused data and the printed
   report hash. The upstream tool can create a host custody file during a
   dry run. Do not use a dry run on a world with `translation.lock`; the
   tool can resume an interrupted swap even in that mode.
3. Apply only if the operator explicitly accepts that **the old account
   cannot attest a founder key**. Pass the exact reviewed hash:
   ```sh
   bun tools/world.ts translate WORLD_NAME --no-founder-key --approved REVIEWED_HASH --operator-only-no-owner
   ```
   Do not add `--claim` to get past a refusal. That changes world ownership
   and requires a separate ownership decision. If the hash changes, review
   the new report first. The importer preserves the original as
   `log.original.jsonl`; do not remove it.
4. Retry the PortOS update. If it was stopped for migration, the sequencer may
   remain stopped after updating. Start it explicitly, then join the world
   and verify its content and permissions before relying on it.

For interrupted swaps, pre-names saves or unreadable logs, leave the originals
and any lock file in place. Use the target revision's
`tools/import-v1/README.md` to choose the correct recovery path. Do not rename
an old log to `world.jsonl`, delete its directory, or try the legacy importer
on an arbitrary newer or damaged log.
