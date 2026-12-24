/**
 * Federated peer-sync — CoS history + tasks sync (#1650).
 *
 * Advertises a CoS-history archive manifest and a CoS-tasks payload, and (for
 * full-sync peers) diffs + pulls missing archive bytes / merges task rows.
 * Reuses the shared in-flight-pull dedup set + capped-fetch helper from
 * `peerSyncAssets.js`.
 *
 * Split out of the former 4,004-line peerSync.js (#1830).
 */
import { peerLogLabel, peerTasksMayRunHere } from '../instances/peerRecord.js';
import { isFederatableCosArchive, isMachineLocalCosTask } from '../../lib/cos/cosFederationPolicy.js';
import { join } from 'node:path';
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { createHash } from 'node:crypto';
import { PATHS, atomicWrite, ensureDir, rmGuarded, sha256File } from '../../lib/fileUtils.js';
import { isPlainObject } from '../../lib/objects.js';
import { logFailureWithStack } from '../../lib/failureLogging.js';
import { peerBaseUrl } from '../../lib/peer/peerUrl.js';
import { fetchPeerJsonEnvelope } from './peerEnvelopePull.js';
import { PLATFORM_SCHEMA_VERSIONS } from '../../lib/schemaVersions/platform.js';
import { getPeers } from '../instances.js';
import {
  peerCosHistoryManifestSchema,
  peerCosTasksSchema,
  COS_ARCHIVE_DATE_RE,
  COS_AGENT_ID_RE,
  COS_ARCHIVE_FILES,
} from '../../lib/peer/peerSyncValidation.js';
import {
  inflightPulls,
  inflightKey,
  fetchCappedAssetBuffer,
  ASSET_PULL_TIMEOUT_MS,
} from './peerSyncAssets.js';
import { findPeerById, FORCE_REVALIDATE_EVERY, peerSyncEvents } from './peerSyncShared.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { isStr } from '../../lib/textUtils.js';


// --- Completed-agent CoS history federation (#1650) ---------------------
//
// For a declared full-sync peer pair we mirror the STANDALONE completed-agent
// archive tree (data/cos/agents/<YYYY-MM-DD>/<agentId>/{metadata,output,prompt})
// so each peer's CoS history UI is a complete replica. Archives are immutable
// once written (an agent never re-completes; agentIds are globally unique), so
// this is pure append/union byte replication — no merge, no conflict.
//
// Shape mirrors the media-library sweep (#1566): the sender advertises a
// content-addressed manifest at GET /api/peer-sync/cos-history-manifest; a
// receiver (only for peers it flags fullSync) fetches it, diffs vs local disk,
// receiver-pulls the missing archive files via the nested-path byte route
// (GET /api/peer-sync/cos-agent-archive), then merges the lightweight
// agentId→date index so the history UI lists the arrivals. The pull/integrity
// path mirrors the Writers Room draft-body pull (nested paths, sha256-verified).
//
// Running-agent state (state.json slots), live PTY buffers, the in-flight
// spawningTasks guard, and worktree working dirs are deliberately NOT federated
// — only the date-bucketed COMPLETED archives.

// Resolved at CALL TIME (not module load) so a redirected PATHS — the test
// tmpdir pattern, consistent with mediaLibraryDirs reading PATHS live — is honored.
function cosAgentsDir() {
  return join(PATHS.cos, 'agents');
}

// Cap so a pathologically large history can't build an unbounded manifest. Each
// agent contributes up to 3 files; 150k entries ≈ 50k agents, far beyond any
// realistic single-user history. When exceeded we LOG + truncate (AGENTS.md "no
// silent caps"). Kept in sync with the `entries` cap in peerCosHistoryManifestSchema.
// Chosen so the worst-case serialized manifest (~180 bytes/entry ≈ 27MB) stays
// UNDER COS_HISTORY_MANIFEST_MAX_BYTES below — otherwise this sender-side
// truncation never engages and a receiver instead rejects the whole manifest on
// its content-length check (mirrors media-library's 100k-entries-under-32MB).
const COS_HISTORY_MANIFEST_CAP = 150_000;
// The manifest JSON itself (not the archive bytes — those ride the per-file cap).
const COS_HISTORY_MANIFEST_MAX_BYTES = 32 * 1024 * 1024;
// Per-archive-file hard cap. Agent transcripts (output.txt) can be large; 64MB is
// generous while still bounding a hostile/runaway peer. An oversized file is
// logged + skipped (it stays "missing" and is retried, never silently dropped).
const COS_ARCHIVE_PULL_MAX_BYTES = 64 * 1024 * 1024;

const COS_ARCHIVE_CONCURRENCY = 8;
const COS_ARCHIVE_PULL_CONCURRENCY = 4;
const COS_ARCHIVE_WALK_BATCH = 64;
const cosArchiveHashCache = new Map();
const cosArchiveFederatableCache = new Map();

async function cosFileKey(fullPath) {
  const info = await stat(fullPath).catch(error => error.code === 'ENOENT' ? null : undefined);
  if (info === null) return null;
  if (!info?.isFile()) return undefined;
  // Include ctime so permission changes also invalidate a cached privacy decision.
  return `${info.mtimeMs}:${info.size}:${info.ino}:${info.ctimeMs}`;
}

async function hashCachedCosFile(fullPath) {
  const key = await cosFileKey(fullPath);
  const cached = cosArchiveHashCache.get(fullPath);
  if (key && cached?.key === key) return cached.sha256;
  cosArchiveHashCache.delete(fullPath);
  if (!key) return null;
  const sha256 = await sha256File(fullPath).catch(() => null);
  if (sha256) cosArchiveHashCache.set(fullPath, { key, sha256 });
  return sha256;
}

async function isCachedCosArchiveFederatable(agentDir) {
  const metaKey = await cosFileKey(join(agentDir, 'metadata.json'));
  const promptKey = await cosFileKey(join(agentDir, 'prompt.txt'));
  if (!metaKey || promptKey === undefined) {
    cosArchiveFederatableCache.delete(agentDir);
    return false;
  }
  const cached = cosArchiveFederatableCache.get(agentDir);
  if (cached?.metaKey === metaKey && cached.promptKey === promptKey) return cached.federatable;
  const federatable = await isFederatableCosArchive(agentDir);
  cosArchiveFederatableCache.set(agentDir, { metaKey, promptKey, federatable });
  return federatable;
}

/**
 * Build the completed-agent history manifest this instance advertises to
 * full-sync peers. Walks data/cos/agents/<date>/<agentId>/, hashing each of the
 * three archive files that exist, and stamps a `manifestHash` over the sorted
 * entries so a receiver can short-circuit an unchanged history.
 *
 * @returns {Promise<{ schemaVersion:number, manifestHash:string, entries:Array }>}
 */
export async function buildCosHistoryManifest() {
  const root = cosAgentsDir();
  const entries = [];
  const seenAgents = new Set();
  const seenFiles = new Set();
  let truncated = false;
  // Top level: date buckets only. Skip index.json and flat running-agent dirs.
  const dates = (await readdir(root).catch(() => [])).filter((d) => COS_ARCHIVE_DATE_RE.test(d));
  outer: for (const date of dates.sort()) {
    const dateDir = join(root, date);
    const agentIds = (await readdir(dateDir).catch(() => [])).filter((a) => COS_AGENT_ID_RE.test(a)).sort();
    // Bound read-ahead even when one date bucket can fill the whole manifest.
    for (let offset = 0; offset < agentIds.length; offset += COS_ARCHIVE_WALK_BATCH) {
      const batch = await mapWithConcurrency(agentIds.slice(offset, offset + COS_ARCHIVE_WALK_BATCH), COS_ARCHIVE_CONCURRENCY, async (agentId) => {
        const agentDir = join(dateDir, agentId);
        seenAgents.add(agentDir);
        if (!await isCachedCosArchiveFederatable(agentDir)) return [];
        const archiveEntries = [];
        for (const file of COS_ARCHIVE_FILES) {
          const fullPath = join(agentDir, file);
          const sha256 = await hashCachedCosFile(fullPath);
          if (!sha256) continue;
          seenFiles.add(fullPath);
          archiveEntries.push({ date, agentId, file, sha256 });
        }
        return archiveEntries;
      });
      for (const entry of batch.flat()) {
        if (entries.length >= COS_HISTORY_MANIFEST_CAP) { truncated = true; break outer; }
        entries.push(entry);
      }
    }
  }
  // A capped walk has not seen the rest of the tree.
  if (!truncated) {
    for (const path of cosArchiveHashCache.keys()) {
      if (!seenFiles.has(path)) cosArchiveHashCache.delete(path);
    }
    for (const path of cosArchiveFederatableCache.keys()) {
      if (!seenAgents.has(path)) cosArchiveFederatableCache.delete(path);
    }
  }
  if (truncated) {
    console.error(`⚠️ peerSync: cos-history manifest hit the ${COS_HISTORY_MANIFEST_CAP}-entry cap — truncating (some archives won't federate; pagination is a follow-up)`);
  }
  // Deterministic order so the manifestHash converges across machines regardless
  // of readdir order. (date, agentId already sorted above; sort by file too.)
  entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1
    : a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1
      : a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const manifestHash = createHash('sha256')
    .update(entries.map((e) => `${e.date}:${e.agentId}:${e.file}:${e.sha256}`).join('\n'))
    .digest('hex');
  return { schemaVersion: PLATFORM_SCHEMA_VERSIONS.cosHistory, manifestHash, entries };
}

/**
 * Receiver-side: return the manifest entries whose local archive file is absent
 * or hash-mismatched. Re-validates every path segment (belt-and-suspenders
 * against a future refactor that bypasses the Zod schema) before any FS op.
 */
export async function diffCosHistoryManifestAgainstLocal(manifestEntries) {
  if (!Array.isArray(manifestEntries)) return [];
  const root = cosAgentsDir();
  const results = await mapWithConcurrency(manifestEntries, COS_ARCHIVE_CONCURRENCY, async (entry) => {
    if (!isPlainObject(entry)) return null;
    const { date, agentId, file, sha256 } = entry;
    if (typeof date !== 'string' || typeof agentId !== 'string'
      || !COS_ARCHIVE_DATE_RE.test(date) || !COS_AGENT_ID_RE.test(agentId) || !COS_ARCHIVE_FILES.includes(file)) return null;
    const localHash = await hashCachedCosFile(join(root, date, agentId, file));
    return localHash === null || localHash !== sha256 ? entry : null;
  });
  return results.filter(Boolean);
}

// Receiver-side state — mirrors the media-library sweep's bookkeeping.
const lastCosHistoryManifestHash = new Map(); // peerInstanceId → manifestHash
const cosHistoryUnchangedSkips = new Map(); // peerInstanceId → count
const cosHistorySweepInFlight = new Set(); // peerInstanceId

async function pullMissingCosArchives(senderInstanceId, missing, stagingRoot) {
  if (!isStr(senderInstanceId) || !Array.isArray(missing) || missing.length === 0) return [];
  const peer = await findPeerById(senderInstanceId);
  if (!peer) {
    console.error(`⚠️ peerSync: can't pull cos archives — ${peerLogLabel()} not in registry`);
    return [];
  }
  const base = peerBaseUrl(peer);
  const results = await mapWithConcurrency(missing, COS_ARCHIVE_PULL_CONCURRENCY, (entry) =>
    pullOneCosArchiveFile(peer, base, entry, stagingRoot).catch((err) => {
      logFailureWithStack(`⚠️ peerSync: cos-archive pull ${entry?.agentId}/${entry?.file} from ${peerLogLabel()} failed`, err);
      return null;
    }),
  );
  return results.filter(Boolean);
}

async function pullOneCosArchiveFile(peer, base, entry, stagingRoot) {
  const { date, agentId, file, sha256 } = entry || {};
  // Re-validate segments here even though the diff already did.
  if (!COS_ARCHIVE_DATE_RE.test(date || '') || !COS_AGENT_ID_RE.test(agentId || '') || !COS_ARCHIVE_FILES.includes(file)) return null;
  const safeLabel = `${date}/${agentId}/${file}`;
  const key = inflightKey(peer.instanceId, 'cos-archive', safeLabel);
  if (inflightPulls.has(key)) return null;
  inflightPulls.add(key);
  try {
    const url = `${base}/api/peer-sync/cos-agent-archive?date=${encodeURIComponent(date)}&agentId=${encodeURIComponent(agentId)}&file=${encodeURIComponent(file)}`;
    // allowEmpty: output.txt / prompt.txt can legitimately be 0 bytes.
    const buffer = await fetchCappedAssetBuffer(peer, url, safeLabel, COS_ARCHIVE_PULL_MAX_BYTES, { allowEmpty: true });
    if (!buffer) return null;
    // Integrity: discard a corrupt/wrong download instead of writing it.
    const bufHash = createHash('sha256').update(buffer).digest('hex');
    if (bufHash !== sha256) {
      console.error(`⚠️ peerSync: cos archive ${safeLabel} hash mismatch — discarding (got ${bufHash.slice(0, 8)}, want ${String(sha256).slice(0, 8)})`);
      return null;
    }
    // Network and integrity checks run outside admission. Keep verified bytes
    // in scratch until the whole sweep can publish files and its index together.
    const destDir = join(stagingRoot, date, agentId);
    await ensureDir(destDir);
    const stagedPath = join(destDir, file);
    await atomicWrite(stagedPath, buffer);
    return { date, agentId, file, stagedPath };
  } finally {
    inflightPulls.delete(key);
  }
}

/**
 * The sender filters its manifest, but an older or modified peer may not, so
 * judge each pulled archive again before any of its files are published. A file
 * this pull did not stage is read from the local archive.
 *
 * `held` means metadata or prompt has not arrived, so the archive cannot be
 * judged yet and stays retryable. Both sets hold `<date>/<agentId>` keys.
 */
async function screenPulledCosArchives(missing, staged) {
  const stagedPaths = new Map(staged.map(e => [`${e.date}/${e.agentId}/${e.file}`, e.stagedPath]));
  const held = new Set(missing
    .filter(e => e.file !== 'output.txt' && !stagedPaths.has(`${e.date}/${e.agentId}/${e.file}`))
    .map(e => `${e.date}/${e.agentId}`));
  const agents = [...new Set(staged.map(e => `${e.date}/${e.agentId}`))].filter(key => !held.has(key));
  const refused = new Set();
  await mapWithConcurrency(agents, COS_ARCHIVE_CONCURRENCY, async key => {
    const directory = join(cosAgentsDir(), key);
    const federatable = await isFederatableCosArchive(directory, {
      metadataPath: stagedPaths.get(`${key}/metadata.json`),
      promptPath: stagedPaths.get(`${key}/prompt.txt`),
    });
    if (federatable) return;
    refused.add(key);
    console.log('🔒 peerSync: refused non-federatable cos archive from peer');
  });
  return { held, refused };
}

/**
 * Merge the manifest's completed-agent archives into the local agentId→date
 * index so the CoS history UI lists them. Called ONLY when the manifest's files
 * are confirmed present on disk (the diff returned empty), so every referenced
 * agent — including its metadata.json — exists; a half-pulled agent is never
 * indexed, and neither is an archive that fails the federation rule. Dynamic import keeps cosAgentIndex out of peerSync's static graph (mirrors
 * reconcileMediaLibraryIndex). addAgentArchivesToIndex unions and never
 * overwrites a locally-owned id.
 */
async function reconcileCosHistoryIndex(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return true;
  // One {date, agentId} pair per agent (entries carry up to 3 files per agent).
  const seen = new Set();
  const pairs = [];
  for (const e of entries) {
    const key = `${e.date}/${e.agentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ date: e.date, agentId: e.agentId });
  }
  const federatable = await mapWithConcurrency(pairs, COS_ARCHIVE_CONCURRENCY, ({ date, agentId }) =>
    isCachedCosArchiveFederatable(join(cosAgentsDir(), date, agentId)));
  const mod = await import('../cos/cosAgentIndex.js').catch(() => null);
  if (!mod?.addAgentArchivesToIndex) return false;
  return mod.addAgentArchivesToIndex(pairs.filter((_, i) => federatable[i])).then(() => true, err => {
    logFailureWithStack('⚠️ peerSync: cos-history index merge failed', err);
    return false;
  });
}

/**
 * Receiver-pull the standalone completed-agent history from ONE full-sync peer.
 * Best-effort + idempotent (every guard returns rather than throws), mirroring
 * syncMediaLibraryFromPeer. No-op for a non-full-sync peer.
 *
 * @param {object} peer  a peer entry from getPeers()
 * @returns {Promise<{ pulled:number, skipped?:string, missing?:number }>}
 */
export async function syncCosHistoryFromPeer(peer) {
  if (!isPlainObject(peer) || peer.fullSync !== true || !isStr(peer.instanceId)) {
    return { pulled: 0, skipped: 'not-fullsync' };
  }
  if (cosHistorySweepInFlight.has(peer.instanceId)) return { pulled: 0, skipped: 'in-flight' };
  cosHistorySweepInFlight.add(peer.instanceId);
  try {
    const url = `${peerBaseUrl(peer)}/api/peer-sync/cos-history-manifest`;
    const envelope = await fetchPeerJsonEnvelope(peer, url, {
      maxBytes: COS_HISTORY_MANIFEST_MAX_BYTES, timeoutMs: ASSET_PULL_TIMEOUT_MS,
      schema: peerCosHistoryManifestSchema, label: 'cos-history manifest',
    });
    if (!envelope.ok) return { pulled: 0, skipped: envelope.skipped };
    const manifest = envelope.data;
    // Schema gate — GENTLE skip (not reject): wait for the local PortOS to
    // upgrade rather than mis-pull against a manifest shape we can't read.
    if (manifest.schemaVersion > PLATFORM_SCHEMA_VERSIONS.cosHistory) {
      console.log(`⏸️ peerSync: ${peerLogLabel()} cos-history manifest is schema v${manifest.schemaVersion} > local v${PLATFORM_SCHEMA_VERSIONS.cosHistory} — skipping until this instance updates`);
      return { pulled: 0, skipped: 'schema-ahead' };
    }
    // Unchanged short-circuit, with a periodic forced re-diff so a LOCAL file
    // loss self-heals even while the REMOTE manifest stays put.
    if (lastCosHistoryManifestHash.get(peer.instanceId) === manifest.manifestHash) {
      const skips = (cosHistoryUnchangedSkips.get(peer.instanceId) || 0) + 1;
      if (skips < FORCE_REVALIDATE_EVERY) {
        cosHistoryUnchangedSkips.set(peer.instanceId, skips);
        return { pulled: 0, skipped: 'unchanged' };
      }
      cosHistoryUnchangedSkips.set(peer.instanceId, 0); // forced re-diff — fall through
    }
    const missing = await diffCosHistoryManifestAgainstLocal(manifest.entries);
    if (missing.length === 0) {
      // Repair present-but-unindexed archives under admission as well.
      return await withBackupAssetPublication(async () => {
        if (await reconcileCosHistoryIndex(manifest.entries)) {
          lastCosHistoryManifestHash.set(peer.instanceId, manifest.manifestHash);
        }
        return { pulled: 0 };
      });
    }
    const stagingRoot = await mkdtemp(join(tmpdir(), 'portos-cos-archive-sync-'));
    try {
      const staged = await pullMissingCosArchives(peer.instanceId, missing, stagingRoot);
      return await withBackupAssetPublication(async () => {
        const { held, refused } = await screenPulledCosArchives(missing, staged);
        const publishable = staged.filter(({ date, agentId }) => !held.has(`${date}/${agentId}`) && !refused.has(`${date}/${agentId}`));
        const metadataIds = [...new Set(publishable.filter(entry => entry.file === 'metadata.json').map(entry => entry.agentId))];
        const publish = async invalidate => {
          await mapWithConcurrency(publishable, COS_ARCHIVE_CONCURRENCY, async ({ date, agentId, file, stagedPath }) => {
            const safeLabel = `${date}/${agentId}/${file}`;
            const destDir = join(cosAgentsDir(), date, agentId);
            try {
              const buffer = await readFile(stagedPath);
              await ensureDir(destDir);
              await atomicWrite(join(destDir, file), buffer);
              if (file === 'metadata.json') invalidate(agentId);
              peerSyncEvents.emit('asset-arrived', { filename: safeLabel, kind: 'cos-archive', peerId: peer.instanceId });
              console.log(`📥 peerSync: pulled cos archive ${safeLabel} from ${peerLogLabel()} (${buffer.length} bytes)`);
            } catch (err) {
              logFailureWithStack(`⚠️ peerSync: cos-archive publication ${safeLabel} failed`, err);
            }
          });
        };
        if (metadataIds.length) {
          const { invalidateArchivedRecord } = await import('../cos/cosAgentIndex.js');
          const { publishArchivePolicyChange } = await import('../cos/cosBranchPolicyArchive.js');
          await publishArchivePolicyChange(cosAgentsDir(), () => publish(invalidateArchivedRecord), { ids: metadataIds });
        } else {
          await publish();
        }
        // A resolved download does not prove publication. Re-diff before the
        // index commit, while the same lease still protects landed bytes.
        // Refused archives are settled, not missing: nothing to retry.
        const wanted = entries => entries.filter(({ date, agentId }) => !refused.has(`${date}/${agentId}`));
        const stillMissing = wanted(await diffCosHistoryManifestAgainstLocal(manifest.entries));
        const pulled = wanted(missing).length - stillMissing.length;
        if (stillMissing.length === 0) {
          if (await reconcileCosHistoryIndex(manifest.entries)) {
            lastCosHistoryManifestHash.set(peer.instanceId, manifest.manifestHash);
          }
          console.log(`📥 peerSync: cos-history sweep from ${peerLogLabel()} — pulled ${pulled} archive file(s)`);
        } else {
          // Partial bytes remain unindexed and retryable on the next sweep.
          console.error(`⚠️ peerSync: cos-history sweep from ${peerLogLabel()} — pulled ${pulled}/${missing.length}, ${stillMissing.length} still missing; retrying next tick`);
        }
        return { pulled, missing: stillMissing.length };
      });
    } finally {
      await rmGuarded(stagingRoot, { recursive: true, force: true });
    }
  } finally {
    cosHistorySweepInFlight.delete(peer.instanceId);
  }
}

/**
 * Periodic driver: sweep completed-agent history from every full-sync peer.
 * Each peer's sweep is independent + best-effort.
 */
export async function syncCosHistoryWithAllPeers() {
  const peers = await getPeers().catch(() => []);
  const fullSyncPeers = peers.filter((p) => p?.fullSync === true && p?.enabled !== false && p?.status !== 'offline' && isStr(p.instanceId));
  for (const peer of fullSyncPeers) {
    await syncCosHistoryFromPeer(peer).catch((err) => {
      logFailureWithStack(`⚠️ peerSync: cos-history sweep for ${peerLogLabel()} failed`, err);
    });
  }
}

// === Live CoS task-list + claim-metadata federation (#1712) ================
//
// The second half of #1650. Where the completed-agent HISTORY above federates as
// pure append-only byte replication, the LIVE task files (data/COS-TASKS.md /
// data/TASKS.md) are mutated by BOTH peers and carry claim/lease metadata (#1563),
// so they ride a claim-aware per-task LWW MERGE — never a byte/whole-file copy
// that would clobber a peer's fresh claim and re-open the double-spawn hazard.
//
// Transport mirrors the cos-history sweep's receiver-pull shape: the sender
// advertises its backlog at GET /api/peer-sync/cos-tasks; a receiver (only for
// peers it flags fullSync) fetches it, version-gates it, short-circuits on an
// unchanged listHash, and merges per task into its own files via
// cosTaskStore.mergePeerTasks (dynamic import — keeps the CoS task graph out of
// peerSync's static import chain, mirroring reconcileCosHistoryIndex's import of
// cosAgents). The merge itself is the pure cosTaskMerge module.
//
// An imported task is runnable work with host privileges, and a peer can turn
// fullSync on by itself, so fullSync only admits the peer's CLAIMS on tasks held
// here (they prevent a double spawn). Importing its tasks also needs the operator's
// machine-local `runsPeerTasks` grant.
//
// Running-agent state (state.json slots), live PTY buffers, the in-flight
// spawningTasks guard, and worktree working dirs are deliberately NOT federated —
// only the task RECORDS + their claim metadata.

// The task payload JSON (not bytes — there are none). Generous vs any real
// single-user backlog; the build truncates beyond the entry cap and the receiver
// rejects an over-cap response on its content-length check.
const COS_TASKS_ENTRY_CAP = 50_000;
const COS_TASKS_MAX_BYTES = 32 * 1024 * 1024;

// Reduce a parsed task to its wire entry: the fields the receiver's merge +
// markdown round-trip need, plus the `taskType` discriminator telling it which
// file the task belongs in. Metadata rides verbatim (claim fields included);
// the receiver re-escapes/re-parses it safely on its next file read.
function taskToWireEntry(task, taskType) {
  const entry = {
    id: task.id,
    taskType,
    status: task.status,
    priority: task.priority,
    description: task.description,
    metadata: isPlainObject(task.metadata) ? task.metadata : {},
  };
  if (typeof task.approvalRequired === 'boolean') entry.approvalRequired = task.approvalRequired;
  if (typeof task.autoApproved === 'boolean') entry.autoApproved = task.autoApproved;
  return entry;
}

/**
 * Build the live task payload this instance advertises to full-sync peers.
 * Unions the user (TASKS.md) and internal (COS-TASKS.md) backlogs, stamps a
 * `listHash` over the sorted entries so a receiver can short-circuit an
 * unchanged backlog, and caps the entry count (logs + truncates beyond it).
 *
 * Dynamic import of cosTaskStore keeps the CoS task graph out of peerSync's
 * static import chain (mirrors reconcileCosHistoryIndex).
 *
 * @returns {Promise<{ schemaVersion:number, listHash:string, tasks:Array }>}
 */
export async function buildCosTasksPayload() {
  const empty = { schemaVersion: PLATFORM_SCHEMA_VERSIONS.cosTasks, listHash: createHash('sha256').update('').digest('hex'), tasks: [] };
  const mod = await import('../cos/cosTaskStore.js').catch(() => null);
  if (!mod?.getUserTasks || !mod?.getCosTasks) return empty;
  const [userRes, cosRes] = await Promise.all([
    mod.getUserTasks().catch(() => null),
    mod.getCosTasks().catch(() => null),
  ]);
  let entries = [
    ...((userRes?.tasks || []).filter((t) => !isMachineLocalCosTask(t)).map((t) => taskToWireEntry(t, 'user'))),
    ...((cosRes?.tasks || []).filter((t) => !isMachineLocalCosTask(t)).map((t) => taskToWireEntry(t, 'internal'))),
  ];
  if (entries.length > COS_TASKS_ENTRY_CAP) {
    console.error(`⚠️ peerSync: cos-tasks payload hit the ${COS_TASKS_ENTRY_CAP}-entry cap — truncating (some tasks won't federate this tick)`);
    entries = entries.slice(0, COS_TASKS_ENTRY_CAP);
  }
  // Deterministic order so the listHash is stable across ticks regardless of
  // file/section order. Hash EVERY field the receiver's merge can act on —
  // status, priority, description, approval flags, and metadata (incl. claim
  // metadata) — so any edit the merge would propagate flips the hash and
  // re-triggers a sweep. Omitting description/approval here would let a receiver
  // short-circuit `unchanged` and never pull a same-status content edit until the
  // forced-revalidation window. Pure reordering does not change the hash.
  entries.sort((a, b) => (a.taskType < b.taskType ? -1 : a.taskType > b.taskType ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const listHash = createHash('sha256')
    .update(entries.map((e) => `${e.taskType}:${e.id}:${e.status}:${e.priority}:${e.description || ''}:${e.approvalRequired ?? ''}:${e.autoApproved ?? ''}:${JSON.stringify(e.metadata || {})}`).join('\n'))
    .digest('hex');
  return { schemaVersion: PLATFORM_SCHEMA_VERSIONS.cosTasks, listHash, tasks: entries };
}

// Receiver-side bookkeeping — mirrors the cos-history sweep.
const lastCosTasksListHash = new Map(); // peerInstanceId → merge mode + listHash
const cosTasksUnchangedSkips = new Map(); // peerInstanceId → count
const cosTasksSweepInFlight = new Set(); // peerInstanceId

/**
 * Apply a peer's task payload into the LOCAL task files via a claim-aware merge.
 * Splits the entries by taskType and hands each file's tasks to
 * cosTaskStore.mergePeerTasks (which runs the pure merge under the state lock).
 * Returns changed-file count separately from successful application completion.
 * `claimsOnly` imports no work: see cosTaskMerge.mergeTaskClaims.
 */
async function mergeCosTasksFromPayload(tasks, { claimsOnly }) {
  const mod = await import('../cos/cosTaskStore.js').catch(() => null);
  if (!mod?.mergePeerTasks) return { changed: 0, complete: false };
  const user = [];
  const internal = [];
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (isMachineLocalCosTask(t)) continue;
    if (t?.taskType === 'internal') internal.push(t);
    else if (t?.taskType === 'user') user.push(t);
  }
  let changed = 0;
  // Always merge BOTH files (even when one side is empty) so a task the peer
  // resolved/removed from a file converges — an empty list still merges (union
  // keeps local-only tasks, so it never wipes the local backlog).
  const userRes = await mod.mergePeerTasks('user', user, { claimsOnly }).catch((err) => {
    logFailureWithStack('⚠️ peerSync: cos-tasks user merge failed', err); return null;
  });
  if (userRes?.changed) changed++;
  const internalRes = await mod.mergePeerTasks('internal', internal, { claimsOnly }).catch((err) => {
    logFailureWithStack('⚠️ peerSync: cos-tasks internal merge failed', err); return null;
  });
  if (internalRes?.changed) changed++;
  return { changed, complete: userRes !== null && internalRes !== null };
}

/**
 * Receiver-pull the live task backlog from ONE full-sync peer and merge it.
 * Best-effort + idempotent (every guard returns rather than throws), mirroring
 * syncCosHistoryFromPeer. No-op for a non-full-sync peer; claims only for one whose
 * tasks may not run here.
 *
 * @param {object} peer  a peer entry from getPeers()
 * @returns {Promise<{ merged:number, skipped?:string }>}
 */
export async function syncCosTasksFromPeer(peer) {
  if (!isPlainObject(peer) || peer.fullSync !== true || !isStr(peer.instanceId)) {
    return { merged: 0, skipped: 'not-fullsync' };
  }
  if (cosTasksSweepInFlight.has(peer.instanceId)) return { merged: 0, skipped: 'in-flight' };
  cosTasksSweepInFlight.add(peer.instanceId);
  try {
    const url = `${peerBaseUrl(peer)}/api/peer-sync/cos-tasks`;
    const envelope = await fetchPeerJsonEnvelope(peer, url, {
      maxBytes: COS_TASKS_MAX_BYTES, timeoutMs: ASSET_PULL_TIMEOUT_MS,
      schema: peerCosTasksSchema, label: 'cos-tasks payload',
    });
    if (!envelope.ok) return { merged: 0, skipped: envelope.skipped };
    const payload = envelope.data;
    // Schema gate — GENTLE skip (not reject): wait for the local PortOS to
    // upgrade rather than mis-merge against a payload shape we can't read.
    if (payload.schemaVersion > PLATFORM_SCHEMA_VERSIONS.cosTasks) {
      console.log(`⏸️ peerSync: ${peerLogLabel()} cos-tasks payload is schema v${payload.schemaVersion} > local v${PLATFORM_SCHEMA_VERSIONS.cosTasks} — skipping until this instance updates`);
      return { merged: 0, skipped: 'schema-ahead' };
    }
    // Unchanged short-circuit, with a periodic forced re-merge so a LOCAL task
    // loss self-heals even while the REMOTE backlog stays put. Unlike cos-history
    // the merge depends on TIME (lease expiry), so the forced re-merge also lets
    // an expired remote claim become re-claimable locally without a remote change.
    // The mode is part of the key: granting task execution must import the tasks a
    // claims-only sweep of the same backlog left behind.
    const claimsOnly = !peerTasksMayRunHere(peer);
    const mergeKey = `${claimsOnly ? 'claims' : 'tasks'}:${payload.listHash}`;
    if (lastCosTasksListHash.get(peer.instanceId) === mergeKey) {
      const skips = (cosTasksUnchangedSkips.get(peer.instanceId) || 0) + 1;
      if (skips < FORCE_REVALIDATE_EVERY) {
        cosTasksUnchangedSkips.set(peer.instanceId, skips);
        return { merged: 0, skipped: 'unchanged' };
      }
      cosTasksUnchangedSkips.set(peer.instanceId, 0); // forced re-merge — fall through
    }
    const { changed, complete } = await mergeCosTasksFromPayload(payload.tasks, { claimsOnly });
    // A partial merge remains retryable on the very next sweep. Successful
    // files are retained and safely re-applied by the idempotent store merge.
    if (complete) lastCosTasksListHash.set(peer.instanceId, mergeKey);
    else lastCosTasksListHash.delete(peer.instanceId);
    if (changed > 0) {
      console.log(`📥 peerSync: cos-tasks sweep from ${peerLogLabel()} — merged ${changed} task file(s)`);
    }
    return { merged: changed };
  } finally {
    cosTasksSweepInFlight.delete(peer.instanceId);
  }
}

/**
 * Periodic driver: merge the live task backlog from every full-sync peer.
 * Each peer's sweep is independent + best-effort.
 */
export async function syncCosTasksWithAllPeers() {
  const peers = await getPeers().catch(() => []);
  const fullSyncPeers = peers.filter((p) => p?.fullSync === true && p?.enabled !== false && p?.status !== 'offline' && isStr(p.instanceId));
  for (const peer of fullSyncPeers) {
    await syncCosTasksFromPeer(peer).catch((err) => {
      logFailureWithStack(`⚠️ peerSync: cos-tasks sweep for ${peerLogLabel()} failed`, err);
    });
  }
}
