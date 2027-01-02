/**
 * Backup exclude policy: the default rsync excludes, the effective-exclude
 * merge, and the restore-side OS-metadata, preserved-file and instance-identity
 * path rules. Pure path policy with no I/O.
 */

import { anchorUserExcludes } from '../../lib/sharedSchemas.js';
import { escapeRegExp } from '../../lib/textUtils.js';
import { RECORDING_STAGE_PATH, RECORDING_STAGE_RSYNC_GLOB } from '../cos/recordingStages.js';

// Data-root paths whose credentials, authority or scratch stay on this install.
const MACHINE_LOCAL_PATHS = Object.freeze([
  { path: 'private/stitch-browser.json', reason: 'Machine-local Stitch browser Start authority and pending attempts — preserve locally, never activate on another install', atomicTemp: true },
  { path: 'system-health', kind: 'directory', reason: 'Machine-local bounded system diagnostic telemetry; not portable to another host' },
  { path: 'certs', kind: 'directory', reason: 'Machine-local HTTPS certificates and private keys — provisioned per host' },
  { path: 'calendar/google-auth', kind: 'directory', archiveCategory: 'calendar', reason: 'Machine-local Google OAuth credentials — reauthorized per host' },
  { path: 'spotify/credentials.json', reason: 'Machine-local Spotify OAuth client credentials', atomicTemp: true, tempReason: 'Unpublished Spotify OAuth client credential writes' },
  { path: 'settings/runway-creative.oauth.enc', suffixGlob: true, archiveCategory: 'settings', reason: 'Machine-local Runway Creative OAuth credentials — reauthorized per host', atomicTemp: true },
  { path: 'settings/suno-mcp.oauth.enc', suffixGlob: true, archiveCategory: 'settings', reason: 'Machine-local Suno OAuth credentials — reauthorized per host', atomicTemp: true },
  { path: 'spotify/tokens.json', reason: 'Machine-local Spotify OAuth tokens — reauthorized per host', atomicTemp: true, tempReason: 'Unpublished Spotify OAuth token writes' },
  { path: 'spotify/cache', kind: 'directory', reason: 'Machine-local Spotify raw response cache' },
  // Sessions are excluded from exports and local sessions must survive restoring another machine's snapshot.
  { path: 'messages/sessions', kind: 'directory', archiveCategory: 'messages', reason: 'Machine-local chat bridge logins — excluded from exports and preserved during restore' },
  { path: 'jira.json', reason: 'Machine-local Jira API token — never export credentials', atomicTemp: true, tempReason: 'Unpublished Jira API token writes' },
  { path: 'datadog.json', reason: 'Machine-local DataDog API and application keys — never export credentials', atomicTemp: true, tempReason: 'Unpublished DataDog credential writes' },
  { path: 'auth-sessions.json', reason: 'Machine-local authentication session hashes — never export active sessions', atomicTemp: true, tempReason: 'Unpublished authentication session writes' },
  { path: 'cos/.runner-auth-token', reason: 'Machine-local CoS runner bearer authentication secret — never export or restore', atomicTemp: true, tempReason: 'Unpublished CoS runner bearer token writes' },
  // The runner keeps running over the restart of a file restore, and these are its live processes.
  { path: 'cos/runner-state.json', reason: 'Process numbers of the agents the CoS runner of this machine runs', atomicTemp: true },
  // The retired OpenClaw integration's directory holds its runtime auth token until the user deletes it.
  { path: 'openclaw', kind: 'directory', reason: 'Machine-local credentials of the retired OpenClaw integration' },
  // Restore keeps the local login even after the Social Agents feature was retired.
  { path: 'agents/accounts.json', reason: 'Machine-local agent platform credentials — never export credentials', atomicTemp: true, tempReason: 'Unpublished agent platform credential writes' },
  { path: 'digital-twin/taste-memory-run.json', reason: 'Machine-local record of the last aesthetic memory run, with its prompt', atomicTemp: true },
  { path: 'digital-twin/mortalloom-goal-entries.json', reason: 'Machine-local memory of the MortalLoom goal entries; an older copy would report deletions that did not happen', atomicTemp: true },
  { path: 'homebrew-checkpoints', kind: 'directory', reason: 'Machine-local PostgreSQL rollback dump for Homebrew upgrades' },
  { path: 'backup-admission', kind: 'directory', reason: 'Machine-local publication ownership and snapshot fences' },
  { path: 'backup-restore', kind: 'directory', reason: 'Machine-local file restore waiting for a PortOS start, and the result of the last one' },
  { path: 'cos/agents/.branch-policy-revision', suffixGlob: true, reason: 'Machine-local archive policy index revision' },
  // The journal itself is backed up and restored with data/cos (it is the only record of what the mind still owes the user); only unpublished atomic writes stay local.
  { pattern: 'cos/persistent-mind-journal.json.*.tmp', reason: 'Unpublished atomic writes of the persistent mind decision journal' },
  { pattern: RECORDING_STAGE_RSYNC_GLOB, reason: 'Unpublished CoS recording compression scratch, including interrupted writes', matcher: RECORDING_STAGE_PATH },
  { path: 'tailcat-serve.json', reason: 'Machine-local Tailcat capability and device approval authority — never export or restore historical grants', atomicTemp: true, tempReason: 'Interrupted atomic writes of Tailcat capability and approval authority' },
  { path: 'tailcat-serve.addr', reason: 'Tailcat capability readiness file — secret transport authority, regenerated by serve' },
  { path: 'tailcat-forwards.json', reason: 'Machine-local Tailcat peer bearer capabilities and credentials — never export or restore', atomicTemp: true, tempReason: 'Interrupted atomic writes of Tailcat peer forwards' },
  // Snapshots retain the cutover record as evidence. Restore keeps the current machine’s authority.
  { path: 'database-authority.json', backup: false, reason: 'Machine-local completed database cutover authority' },
  { path: 'database-restore-recovery.json', reason: 'In-flight database restore recovery journal — a machine-local admission fence for one restore operation, never data to restore' },
  { pattern: '.database-restore-recovery-*.pending', reason: 'Unpublished database restore recovery journal bytes — scratch from an interrupted journal write' },
  { path: 'database-maintenance', kind: 'directory', reason: 'Machine-local database cutover admission fence and active operation' },
  { path: 'workflow-maintenance', kind: 'directory', reason: 'Machine-local workflow drain and maintenance admission journal' },
  { pattern: 'database-authority-*.pending', reason: 'Unpublished database cutover authority writes' },
  { path: 'peer-admin-grants.json', reason: 'Machine-local peer administration grants', atomicTemp: true, tempReason: 'Unpublished peer administration grants' },
  { path: 'peer-execution-grants.json', reason: 'Machine-local peer execution grants', atomicTemp: true, tempReason: 'Unpublished peer execution grants' },
  { path: 'peer-execution-catalog.json', reason: 'Machine-local peer execution catalog', atomicTemp: true, tempReason: 'Unpublished peer execution catalog writes' },
  { path: 'peer-execution-authority.json', reason: 'Machine-local peer execution authority' },
  { path: 'peer-execution-recovery.jsonl', reason: 'Machine-local peer execution recovery journal' },
  { path: 'peer-execution', kind: 'directory', reason: 'Machine-local peer execution state' },
  { path: 'update-detached', kind: 'directory', reason: 'Machine-local detached self-update control files' },
  { path: 'dependency-reconcile-pending.json', reason: 'Machine-local pending post-update dependency reconciliation marker' },
  { path: '.peer-execution-authority-lock', reason: 'Machine-local peer execution authority lock or adoption intent' },
  { pattern: '.peer-execution-authority-*.pending', reason: 'Unpublished peer execution authority writes' },
  { pattern: '.peer-execution-adoption-*.pending', reason: 'Unpublished peer execution adoption intent writes' },
  { path: 'migrations.lock', kind: 'directory', reason: 'Machine-local file migration runner lock' },
  { pattern: 'migrations.lock.retired-*', kind: 'directory', reason: 'Retired file migration lock directories awaiting removal' },
  { pattern: 'migrations.applied.json.tmp-*', reason: 'Unpublished file migration ledger writes' },
].map(row => Object.freeze(row)));

const policyGlob = ({ path, pattern, suffixGlob }) => pattern?.replace(/^\//, '') ?? (suffixGlob ? `${path}*` : path);
const atomicTempGlob = path => `${path}.*.tmp`;
const machineLocalBackupExcludes = MACHINE_LOCAL_PATHS.flatMap(row => {
  if (row.backup === false) return [];
  const directorySuffix = row.kind === 'directory' ? '/' : '';
  const entries = [{ path: `/${policyGlob(row)}${directorySuffix}`, reason: row.reason, overridable: false }];
  // A suffix glob already covers the corresponding staging file in backups.
  if (row.atomicTemp && !row.suffixGlob) {
    entries.push({ path: `/${atomicTempGlob(row.path)}`, reason: row.tempReason ?? row.reason, overridable: false });
  }
  return entries;
});

export function machineLocalArchiveExcludes(category) {
  return MACHINE_LOCAL_PATHS.flatMap(row => {
    if (!row.archiveCategory || row.archiveCategory !== category) return [];
    const glob = policyGlob(row);
    return row.atomicTemp && !row.suffixGlob ? [glob, atomicTempGlob(row.path)] : [glob];
  });
}

// Paths under data/ that are skipped by default on top of user-configured excludes.
// Two classes live here: (1) ephemeral/cache data the user almost never wants in a
// snapshot (browser profile, agent worktrees), and (2) large re-downloadable assets
// (LoRA model files, cloned repos, browser downloads) that would bloat the backup
// target — typically iCloud or an external drive with limited capacity. Entries
// tagged `overridable: true` can be re-enabled from the Backup settings UI via
// `disabledDefaultExcludes`; non-overridable entries hold no irreplaceable user data
// and stay off unconditionally. When adding a new entry, ensure the path glob covers
// *every* on-disk location for that class of data — e.g. agent worktrees live under
// both cos/worktrees/ and cos/feature-agents/*/worktree/; cross-reference
// worktreeManager.js and agentLifecycle.js if introducing new worktree paths.
//
// All paths are anchored with a leading `/` (rsync filter syntax for "relative to
// the transfer root"). Without the anchor, a pattern like `loras/*.safetensors`
// matches any `loras/` directory anywhere under data/ (e.g. a user's
// brain/.../loras/ collection), which would silently exclude unrelated user data.
export const DEFAULT_EXCLUDES = [
  { path: '/images/.media-copy-*.tmp', reason: 'Unpublished collection media transfer bytes', overridable: false },
  { path: '/videos/.media-copy-*.tmp', reason: 'Unpublished collection media transfer bytes', overridable: false },
  { path: '/videos/.topaz-staging/', reason: 'Ephemeral Topaz upload and result staging', overridable: false },
  ...machineLocalBackupExcludes,
  { path: '/backup-snapshot-index.json', reason: 'Regenerable backup snapshot summaries', overridable: false },
  { path: '/backup-snapshot-index.json.*.tmp', reason: 'Unpublished backup snapshot summaries', overridable: false },
  { path: '/image-thumbnails/', reason: 'Regenerable image grid previews', overridable: false },
  { path: '/image-covers/', reason: 'Regenerable full-bleed image covers', overridable: false },
  { path: '/video-poster-thumbnails/', reason: 'Regenerable video poster tile previews', overridable: false },
  { path: '/dev-artifact-previews/', reason: 'Regenerable development-file tile previews', overridable: false },
  { path: '/video-thumbnails/film-previews/', reason: 'Temporary previews of Film shots, rendered again on request', overridable: false },
  { path: '/tools/optional-runtimes/', reason: 'Regenerable runtimes for optional features, not user data', overridable: false },
  { path: '/tools/message-bridges/', reason: 'Regenerable lockfile-installed message bridge packages, not saved logins', overridable: false },
  { path: '/python/', reason: 'Managed Python virtualenvs, the Laya-MLX runtime/weights and the abuse guard candidate runtime/weights — rebuilt by the next Python-backed run; a restored venv has absolute interpreter paths and is broken on another machine', overridable: false },
  { path: '/venvs/', reason: 'Reactor environment, its private Python and downloaded uv — rebuilt by npm run setup:reactor; absolute paths make a restored copy unusable', overridable: false },
  { path: '/browser-profile/', reason: 'Browser CDP profile — cache/cookies, can be several GB', overridable: false },
  { path: '/cos/worktrees/', reason: 'Ephemeral agent git worktrees — recreated on demand', overridable: false },
  { path: '/cos/initialized-checkout-fixtures/', reason: 'Retired CoS checkout test fixtures — regenerable, removed by migration 461', overridable: false },
  { path: '/autofixer/worktrees/', reason: 'Disposable Autofixer repair worktrees — recreated for each repair', overridable: false },
  { path: '/autofixer/sessions/', reason: 'Ephemeral Autofixer repair session prompts, transcripts and staged diffs', overridable: false },
  { path: '/cos/slashdo-resolved/', reason: 'Resolved slashdo command bodies and claim-prompt sections staged for agent prompts — derived from shipped code, regenerated on demand', overridable: false },
  { path: '/cos/feature-agents/*/worktree/', reason: 'Per-feature-agent git worktrees — recreated on demand', overridable: false },
  // `**` (not `*`) so both engines' checkpoint dirs match: the torch trainer
  // writes training-runs/<id>/checkpoints/, mflux writes
  // training-runs/<id>/mflux/checkpoints/.
  { path: '/training-runs/**/checkpoints/', reason: 'LoRA training checkpoints — large intermediate adapter state, resumable-but-regenerable. Deployed adapters in data/loras/, including promoted checkpoints, ARE backed up along with run samples + configs.', overridable: true },
  { path: '/training-runs/*/cache/', reason: 'Precomputed latent/text-embedding training cache — regenerated from the dataset on the next run', overridable: false },
  { path: '/training-runs/*/data/.mflux_cache/', reason: 'mflux low_ram disk-backed encode cache (written inside the staged training data dir) — regenerable', overridable: false },
  { path: '/repos/', reason: 'Cloned git repositories — large, re-cloneable from origin', overridable: true },
  { path: '/cos/reference-repos/', reason: 'Reference upstream repos used by agents — re-cloneable', overridable: true },
  { path: '/browser-downloads/', reason: 'Browser downloads cache — large, re-downloadable', overridable: true },
  { path: '/composition-proofs/', reason: 'HTML-composition contact-sheet proofs — review stills, re-rendered from the composition source', overridable: true },
  { path: '/greybox-renders/', reason: 'In-flight greybox capture pages — removed when each render ends', overridable: false },
  { path: '/photoreal-workspaces/', reason: 'In-flight Environments photoreal Blender workspaces — removed when each render ends', overridable: false },
  { path: '/photoreal-textures/', reason: 'CC0 photo textures for Photoreal looks — re-downloaded from Poly Haven on the next pick; a missing one renders procedurally', overridable: true },
  { path: '/photoreal-blends/', reason: 'Latest Blender scene per Environment, rebuilt from its greybox by the next Photoreal render', overridable: true },
  { path: '/code-animation-workspaces/', reason: 'In-flight sandboxed Code Animation worker workspaces — removed when each run ends', overridable: false },
  { path: '/code-animation-exports/', reason: 'Code Animation frame-exact export staging — the stored HTML plus render shim, staged once per export', overridable: true },
  { path: '/music/.daw-*/', reason: 'In-flight DAW audio bounce scratch', overridable: false },
  { path: '/music-video-compositions/', reason: 'In-flight music-video typography overlay scratch — removed when its render ends and swept at boot', overridable: false },
  { path: '/music-video-shot-code/', reason: 'In-flight copies of the code that draws a music-video shot, and their logs — removed when each run ends and swept at boot. The code itself (music-video/*/code/) IS backed up', overridable: false },
  { path: '/music-video-film-look/', reason: 'In-flight music-video film look pass (a staged link to the finished render) — removed when the pass ends', overridable: false },
  { path: '/music-video-pdf/', reason: 'In-flight sheet page printed to PDF — removed when each export ends', overridable: false },
  { path: '/music-video-stats-outro/', reason: 'In-flight music-video outro page (fonts and floor stills) — removed when its render ends and swept at boot', overridable: false },
  { path: '/music-video-segments/', reason: 'Cached music-video shot segments — the final render re-renders any that are missing', overridable: true },
  { path: '/code-animation/films/*/renders/', reason: 'Regenerable standalone film renders; authored src and accepted Media History videos are backed up', overridable: true },
  { path: '/blender-checks/', reason: 'Native Blender check results and preview renders — made again by running the check on the same file', overridable: true },
  { path: '/blender-models/*/renders/', reason: 'Regenerable Blender model previews. The model source (src/) and its builds (builds/) ARE backed up', overridable: true },
  { path: '/music-video/*/blender/renders/', reason: 'Blender film renders — shot frames and videos, stills, cuts and job logs. Re-rendered from the film source beside them (blender/src/), which IS backed up', overridable: true },
  { path: '/music-video-song-renders/', reason: 'In-flight music-video composition renders (a staged copy of the document plus scene media) — removed when the render ends and swept at boot', overridable: false },
  { path: '/launch-videos/*/*/proofs/', reason: 'Launch-video critique-loop contact sheets — re-rendered from the run composition', overridable: true },
  { path: '/cache/', reason: 'Regenerable caches for remote-API metadata, licensed reading, and isolated OpenCode npm packages', overridable: false },
  { path: '/runs/*/opencode/', reason: 'Private home used as scratch by an isolated OpenCode run', overridable: false },
  // Anchored with a leading `/`, like every entry here. The manifest describes
  // which model weights are on THIS machine's disks; restoring it onto another
  // would claim gigabytes of models that machine does not have, and offer delete
  // buttons for them. It is fully re-derivable by a rescan from Models → Status.
  { path: '/model-manifest.json', reason: 'Tracked downloaded-model inventory — machine-local and re-derivable by rescanning the model stores; a restored copy would describe another machine\'s disks', overridable: false },
  { path: '/model-scans.json', reason: 'Security scans of Hugging Face models — machine-local and regenerable by scanning again; a restored copy describes repos as they were on another day', overridable: false },
  { path: '/contacts-cache.json', reason: 'Regenerable macOS Contacts lookup cache — re-synced from AddressBook on demand', overridable: false },
  // Anchored, like every entry here. Readiness evidence is bound to THIS
  // machine's local image id (a restored copy would read as stale anyway) and
  // the rest is in-flight render scratch; setup re-derives all of it.
  { path: '/music/.sc-bounce-*/', reason: 'Unpublished SuperCollider bounce files staged on the library filesystem', overridable: false },
  { path: '/supercollider/', reason: 'SuperCollider runtime readiness evidence, in-flight render scratch and 24-hour render previews — machine-local, re-derived by npm run setup:supercollider', overridable: false },
  // Sprite animation-run raw intermediates: 30–96 ffmpeg-extracted PNGs per
  // run, byte-for-byte regenerable from the archived source video by the
  // deterministic postprocess (walkPostprocess.js). The source video, packaged
  // frames, strips, manifests, and runtime atlases ARE backed up. `runs/` is
  // the live (vendor-neutral) layout; `grok/` covers pre-migration-202 runs.
  { path: '/sprites/*/grok/*/generated/raw/', reason: 'Sprite walk-run raw extracted frames — regenerable from the archived source video', overridable: true },
  { path: '/sprites/*/runs/*/generated/raw/', reason: 'Imported sprite-run raw extracted frames — regenerable from the archived source video', overridable: true },
  // Anchored with a leading `/` like every entry here — an unanchored `model.obj`
  // would match at any depth and silently drop unrelated user data.
  //
  // TRELLIS.2's `generate.py` writes this full-resolution OBJ next to the GLB it
  // exports: the decoder's mesh before bake-time decimation, measured at 930 MB /
  // 22.7M faces for one 1024_cascade render. It is regenerable by re-rendering the
  // same source at the same seed, it is not what the 3D page loads (that is
  // model.glb, which IS backed up), and at ~1 GB per render it would otherwise
  // dominate every snapshot. Overridable, because it is the only copy of the
  // discarded detail and someone archiving finished work may want it.
  // Anchored, like every entry here. Capability-test sandboxes are throwaway
  // copies of a fixture that ships in the repo — restoring one would restore a
  // half-finished agent edit, which is worse than not having it.
  { path: '/model-tests/sandboxes/', reason: 'Capability-test agent sandboxes — throwaway working copies of a repo fixture, recreated per run', overridable: false },
  // Anchored, like every entry here. Scratch for ONE in-flight auto-skin run: the
  // worker's staging copy of the rigged GLB plus its job/report files, deleted the
  // moment the run publishes or fails (services/rigging/autoSkin.js). A snapshot that
  // caught it mid-run would restore a half-written mesh next to the published pair.
  // The PUBLISHED rig (rig/<rigId>/) is deliberately NOT excluded: re-deriving it needs
  // a provisioned Blender runtime the restore target may not have, and a rigged GLB is
  // megabytes, not the gigabyte-per-render the model.obj sidecar below costs.
  { path: '/image-to-3d/*/rig/.staging/', reason: 'In-flight auto-skin staging directory — scratch for one rigging run, removed when it publishes or fails. The published rig/<rigId>/ pair IS backed up.', overridable: false },
  // Anchored, like every entry here. Same contract one step later: scratch for ONE
  // in-flight retarget run (services/rigging/retarget.js), including the probe pass's
  // job/report files. The PUBLISHED animation (retarget/<retargetId>/) is NOT excluded,
  // for the same reason the rig is not — re-deriving it needs both a Blender runtime and
  // the clip file the run used.
  { path: '/image-to-3d/*/retarget/.staging/', reason: 'In-flight retarget staging directory — scratch for one retarget run, removed when it publishes or fails. The published retarget/<retargetId>/ pair IS backed up.', overridable: false },
  { path: '/image-to-3d/*/model.obj', reason: 'TRELLIS.2 full-resolution mesh sidecar — ~1 GB per render, regenerable by re-rendering at the same seed. The exported model.glb and keyed source ARE backed up.', overridable: true },
  // Anchored, like every entry here. Not overridable: these are another
  // machine's conditioning bytes, staged for one federated render and swept on
  // a TTL measured in hours. Nothing here is this install's data to keep, and a
  // restored inbox entry is either already expired or already rendered.
  { path: '/federated-media-inbox/', reason: 'Conditioning images an allowlisted peer uploaded for one federated render — TTL-swept, and another machine\'s data rather than this install\'s', overridable: false },
  // Retired Beeper's attachment mirror stays on disk until the user deletes it
  // (lib/retiredFeatures.js). It was excluded by default while Beeper was live,
  // and the upgrade keeps that default rather than suddenly adding what is often
  // the largest Comms directory to every snapshot. Overridable, for a user who
  // wants the photos in an archive before deleting the rest.
  { path: '/beeper/attachments/', reason: 'Retired Beeper attachment mirror — kept until deleted under Data Manager → Retired feature data', overridable: true },
  // Anchored with a leading `/`, like every entry here — an unanchored
  // `corpora/` would match at any depth and silently drop unrelated user data.
  //
  // The corpora, collected examples and cached embeddings under `data/jev/` are
  // excluded; `heads/` and `embedding-heads/` deliberately are NOT, because a
  // trained head is the one artifact there that does not re-derive. The full three-way tier argument lives in docs/BACKUP.md
  // ("jev project heads — excluded bulk, retained artifact"), which is where a
  // tier change belongs.
  { path: '/jev/corpora/', reason: 'jev training corpora — rebuildable from the forge by scripts/jev-corpus.js. Trained heads in data/jev/heads/ and data/jev/embedding-heads/ are NOT excluded: a head is not regenerable once its corpus is stale.', overridable: true },
  { path: '/jev/embeddings/', reason: 'Cached frozen-encoder outputs for jev head training — keyed by (pair, model revision) and byte-identical on re-encode', overridable: false },
  { path: '/jev/decision-corpora/', reason: 'Labelled examples collected from decision-classifier comparisons — copies of text the source stores already keep, refilled by traffic. The embedding heads trained from them are backed up.', overridable: true }
  // NOTE: legacy file→Postgres migration artifacts (`.imported` / `.bak-NNN`)
  // are intentionally NOT excluded here. They are deleted on disk by the
  // boot-time prune (pruneImportedLegacyFiles.js) the same boot the migration
  // runs — but ONLY once the DB is provably authoritative. While the prune is
  // *blocked* (a wiped/partial-restore DB short of the migration markers) those
  // parked files are the only recovery source, and `pg_dump` is capturing the
  // incomplete DB — so excluding them from snapshots would mean a backup taken
  // in that window restores neither the missing rows nor the source to rebuild
  // them. Letting rsync copy them is the safe default; once the prune removes
  // them from disk they leave subsequent snapshots naturally.
];

// =============================================================================
// EXPORTS
// =============================================================================

/**
 * Compute the effective rsync --exclude list for a backup run. Pure function
 * extracted so the Array.isArray guards + override allow-list can be unit
 * tested without spawning rsync.
 *
 * - Non-overridable defaults stay on regardless of `disabledDefaultExcludes` so
 *   ephemeral/cache paths can never be backed up by mistake (e.g. via a
 *   hand-edited settings.json).
 * - Array.isArray guards: settings can be hand-edited or sent by a stale
 *   client, so a non-array value here would otherwise throw inside .filter
 *   and abort the backup before the defensive allow-list has a chance to apply.
 * - User patterns are ANCHORED here (`anchorUserExcludes`), not in storage: a
 *   bare `cache/` is rsync for "every cache/ at any depth", which silently drops
 *   the per-run caches nested under training runs too. Normalizing on read leaves
 *   the stored value exactly as typed, so there is no migration and nothing is
 *   rewritten under the user. A `*`/`**`-led pattern stays as-is — that is the
 *   deliberate way to ask for any-depth matching.
 */
export function computeEffectiveExcludes({ excludePaths, disabledDefaultExcludes } = {}) {
  const overridablePaths = new Set(DEFAULT_EXCLUDES.filter(e => e.overridable).map(e => e.path));
  const disabledList = Array.isArray(disabledDefaultExcludes) ? disabledDefaultExcludes : [];
  const disabledSet = new Set(disabledList.filter(p => overridablePaths.has(p)));
  const activeDefaults = DEFAULT_EXCLUDES.filter(e => !disabledSet.has(e.path)).map(e => e.path);
  const userExcludes = anchorUserExcludes(excludePaths);
  return [...new Set([...activeDefaults, ...userExcludes])];
}

/**
 * Filesystem metadata the OS writes into a directory on its own, after the
 * manifest was sealed. The backup destination is commonly an iCloud/Finder
 * folder (see `listSnapshots`), so simply BROWSING a snapshot in Finder drops a
 * `.DS_Store` beside the data — which the unmanifested-file check below would
 * then read as tampering and refuse to restore, permanently, on a snapshot that
 * is byte-for-byte intact. These names are skipped by the inventory AND
 * excluded from the restore transfer, so "everything transferred was verified"
 * still holds.
 */
const OS_METADATA_FILES = new Set(['.DS_Store', '.localized', 'Thumbs.db', 'desktop.ini']);
export const isOsMetadataFile = (name) => OS_METADATA_FILES.has(name) || name.startsWith('._');

/**
 * rsync filter form of `OS_METADATA_FILES`. Deliberately UNANCHORED, unlike
 * every path exclude in `DEFAULT_EXCLUDES`: these are basenames the OS writes
 * into any directory, so matching at every depth is the point, not a bug.
 */
export const OS_METADATA_RSYNC_EXCLUDES = [...OS_METADATA_FILES, '._*'].map(name => `--exclude=${name}`);

// The same restore policy feeds the transfer, manifest and scope inventory.
const RESTORE_PRESERVED_FILES = Object.freeze(MACHINE_LOCAL_PATHS.flatMap(({ path, restore }) => path && restore !== false ? [path] : []));
// Matched case-insensitively (rsync has no such flag, so each letter becomes a
// `[xX]` class): on a case-insensitive volume a `Database-Authority.json` entry
// would otherwise overwrite the destination's lowercase record.
const caseInsensitiveGlob = (name) => name.replace(/[a-z]/gi, ch => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);
export const IDENTITY_FILE = 'instances.json';
export const RESTORE_CREDENTIAL_FILES = Object.freeze([
  'settings.json', 'managed-visitor-credentials.json', 'managed-untrusted-credentials.json', 'private/api-keys.json', 'providers.json', IDENTITY_FILE,
]);
// The restore coordinator verifies these records and publishes them privately.
export const PRIVATE_DIRECTORY_RSYNC_EXCLUDE = `--exclude=/${caseInsensitiveGlob('private')}`;
export const RESTORE_CREDENTIAL_RSYNC_EXCLUDES = RESTORE_CREDENTIAL_FILES.map(name => `--exclude=/${caseInsensitiveGlob(name)}`);
// A credential-only backup pass uses the configured exclusions first, then
// descends only into the required parent. Directory-shaped legacy entries keep
// their contents too, even though credential restore refuses that shape.
export const BACKUP_CREDENTIAL_RSYNC_FILTERS = [
  `--include=/${caseInsensitiveGlob('private')}/`,
  ...RESTORE_CREDENTIAL_FILES.flatMap(name => [
    `--include=/${caseInsensitiveGlob(name)}`, `--include=/${caseInsensitiveGlob(name)}/***`,
  ]),
  '--exclude=*',
];
const preservedPatterns = MACHINE_LOCAL_PATHS.filter(row => row.restore !== false).flatMap(row => [
  ...(row.pattern || row.suffixGlob ? [{ glob: policyGlob(row), matcher: row.matcher }] : []),
  ...(row.atomicTemp ? [{ glob: atomicTempGlob(row.path), exact: true }] : []),
]);

export const RESTORE_PRESERVED_RSYNC_EXCLUDES = [
  ...RESTORE_PRESERVED_FILES.map(name => `--exclude=/${caseInsensitiveGlob(name)}`),
  ...preservedPatterns.map(({ glob, matcher }) => `--exclude=/${matcher ? glob : caseInsensitiveGlob(glob)}`),
];

// Atomic staging names have a nonempty suffix and are matched as files. Other
// patterns also protect descendants if a directory occupies the reserved name.
const restorePatternAlternatives = preservedPatterns.filter(({ matcher }) => !matcher).map(({ glob, exact }) => {
  const wildcard = exact ? '[^/]+' : '[^/]*';
  const body = glob.split('*').map(escapeRegExp).join(wildcard);
  return `${body}${exact ? '$' : '(?:/|$)'}`;
});
const restorePatternMatcher = new RegExp(`^(?:${restorePatternAlternatives.join('|')})`);
const customRestoreMatchers = preservedPatterns.flatMap(({ matcher }) => matcher ? [matcher] : []);

export const isRestorePreservedPath = (relativePath) => {
  if (typeof relativePath !== 'string') return false;
  const normalized = relativePath.toLowerCase();
  return customRestoreMatchers.some(matcher => matcher.test(relativePath))
    || restorePatternMatcher.test(normalized)
    || RESTORE_PRESERVED_FILES.some(path => normalized === path || normalized.startsWith(`${path}/`));
};

// A filter naming a preserved file would otherwise be a silent no-op restore.
// Compared case-insensitively after dropping empty/`.` segments, so
// `./Database-Authority.json/` cannot slip past on a case-insensitive volume.
export const restoreScopeIsPreservedFile = (subdirFilter) => {
  const normalized = subdirFilter?.split('/').filter(part => part && part !== '.').join('/');
  return isRestorePreservedPath(normalized);
};

/**
 * `instances.json` holds this install's federation identity (`self.instanceId`),
 * its peers and their pair secrets. A shared destination offers every machine's
 * snapshots, so installing another machine's file would give two live installs
 * one identity: each claims the other's CoS tasks and signs pushes with the
 * other's pair credentials (#12596). A restore therefore installs it only when
 * the identities match, the live install has none, or the operator adopts the
 * snapshot's identity (replacing a retired machine). Otherwise it is preserved
 * during restore. When installed, it goes through the private credential writer.
 */
export const isIdentityPath = relativePath => typeof relativePath === 'string' && relativePath.toLowerCase() === IDENTITY_FILE;

// A full restore or a scope at/inside the directory touches its contents.
export const restoreScopeTouchesDirectory = (scope, dir) => !scope || scope === dir || scope.startsWith(`${dir}/`);
