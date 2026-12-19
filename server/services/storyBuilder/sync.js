/**
 * Story Builder — cross-machine wire sync, hash integrity / staleness
 * reconciliation, and step lock state machine.
 *
 * Extracted from `storyBuilder.js` (#21780).
 */

import { pickPromptFields, BIBLE_KIND } from '../../lib/story/storyBible.js';
import { STEP_IDS, isValidStepId } from '../../lib/story/storyBuilderSteps.js';
import { hashUpstream, computeStaleSteps, computeSyncDrift } from '../../lib/story/storyBuilderIntegrity.js';
import { getStoryBuilderStore } from '../storyBuilderStore/store.js';
import { ERR_NOT_FOUND as UNIVERSE_NOT_FOUND, getUniverse, updateUniverse } from '../universeBuilder.js';
import { getSeries, updateSeries, setArcFieldLock } from '../pipeline/series.js';
import { codedError } from '../../lib/codedError.js';
import {
  ERR_NOT_FOUND,
  ERR_VALIDATION,
  AESTHETIC_LOCK_FIELDS,
  sanitizeSession,
  getStorySession,
} from './crud.js';
import { nowIso } from '../../lib/primitives/nowIso.js';

const store = () => getStoryBuilderStore(sanitizeSession);

// ── Cross-machine sync (#730) ─────────────────────────────────────────────
//
// Sessions are LOCAL-ONLY by default and excluded from peer sync entirely.
// Only a session with `sync: true` participates — it rides the dedicated
// `storyBuilder` snapshot category (dataSync.js), union-merged by id with LWW
// on `updatedAt`. Sessions carry no assets and no child records, so they don't
// need the per-record push pipeline / asset-manifest / reverse-subscribe
// machinery the universe/series kinds use; the 60s snapshot loop's LWW merge
// is the whole transport.
//
// The carried `syncedHashes` baseline is exactly what makes this safe: a peer's
// universe/series edit moves the live records but NOT `syncedHashes`, so a
// session that traveled across machines doesn't false-positive-stale (the whole
// point of the #861 staleness model). The FKs (`universeId`, `seriesId`)
// reference records that sync through their own categories; if the peer hasn't
// received them yet, the session view degrades gracefully (computeCurrentHashes
// reads them best-effort and a missing record just yields empty hashes).

/**
 * Wire-safe projection of a single session for the peer snapshot. Re-runs the
 * sanitizer (canonical key order + field whitelist) and strips the local-only
 * `ephemeral` marker so a synced session can't smuggle a peer-local flag and so
 * the byte-stable checksum matches across machines. Returns null for a session
 * that isn't sync-enabled — local-only sessions must NEVER cross the wire.
 *
 * Tombstones (deleted=true) still cross: a session that was synced, then
 * deleted, needs its tombstone to converge on peers that hold the live copy.
 */
export function sanitizeSessionForWire(raw) {
  const s = sanitizeSession(raw);
  if (!s) return null;
  if (s.sync !== true) return null;
  // `ephemeral` is a peer-local "don't sync" marker analogous to the
  // universe/series flag (and #727's `importDraft`). A live ephemeral session
  // is local-only and never crosses the wire; a tombstone still does so the
  // delete converges on peers that hold the live copy.
  if (s.ephemeral === true && s.deleted !== true) return null;
  // Strip the local-only marker so the wire form is byte-stable against peers
  // that predate the flag (sanitizeSession only adds it when raw.ephemeral).
  const { ephemeral: _ephemeral, ...rest } = s;
  return rest;
}

/**
 * Every sync-enabled session in wire form, sorted by id for a deterministic
 * (checksum-stable) snapshot. Includes tombstones so deletes propagate.
 */
export async function listSyncableSessionsForWire() {
  const sessions = await store().loadAll();
  return sessions
    .map(sanitizeSessionForWire)
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Merge a peer's sync-enabled sessions into local state. Union by id, LWW on
 * `updatedAt`. Mirrors the bundled-record merge contract:
 *   - sanitize-first: every remote row goes through `sanitizeSession` before it
 *     can touch disk (drops bogus baselines, malformed steps, missing title).
 *   - first-wins dedup: a duplicate id within the same batch keeps the first.
 *   - throw-on-unreadable: a per-record load failure aborts (the store's
 *     queueRecordWrite rejects), surfacing rather than silently dropping.
 *   - local-only guard: a remote session that isn't sync-enabled is refused
 *     (the sender only ships sync:true, but a malformed/hostile payload can't
 *     plant a local-only session as synced).
 *   - sync-flag preservation: a remote payload can't flip a LOCAL session's
 *     `sync` off (or on) — sync mode is a per-machine gesture. We only ever
 *     create/update sessions the remote marked sync:true; a local-only session
 *     of the same id is left untouched (its `sync:false` keeps it out of the
 *     wire on its own machine).
 */
export async function mergeStorySessionsFromSync(remoteSessions) {
  if (!Array.isArray(remoteSessions)) return { applied: false, count: 0 };
  // First-wins dedup within the batch (mirrors the monolithic-reader contract).
  const byId = new Map();
  for (const raw of remoteSessions) {
    const s = sanitizeSessionForWire(raw);
    if (!s || byId.has(s.id)) continue;
    byId.set(s.id, s);
  }
  let changed = 0;
  for (const remote of byId.values()) {
    const applied = await store().queueRecordWrite(remote.id, async () => {
      const local = await store().loadOne(remote.id);
      if (!local) {
        // No local counterpart — adopt the remote session verbatim. It's
        // already sync:true (sanitizeSessionForWire enforced it), so it stays
        // syncable on this machine too.
        await store().saveOneNow(remote.id, remote);
        return true;
      }
      // Don't resurrect / re-sync a session the LOCAL user opted out of. If the
      // local copy is local-only (sync:false), the user explicitly turned sync
      // off here — honor that and leave it alone rather than letting a stale
      // peer push flip it back on.
      if (local.sync !== true) return false;
      const localTs = local.updatedAt || '';
      const remoteTs = remote.updatedAt || '';
      if (remoteTs <= localTs) return false; // local wins (or tie — no churn)
      await store().saveOneNow(remote.id, remote);
      return true;
    });
    if (applied) changed += 1;
  }
  if (changed === 0) return { applied: false, count: 0 };
  console.log(`🔄 StoryBuilder sync: merged ${changed} session(s)`);
  return { applied: true, count: changed };
}

// ── Integrity (staleness) ─────────────────────────────────────────────────

// Project the whitelisted SEMANTIC upstream fields per step. Never include
// `updatedAt` or other churn — only fields whose change should invalidate a
// downstream lock.
function projectAesthetic(universe) {
  const inf = universe?.influences || {};
  return {
    logline: universe?.logline || '',
    premise: universe?.premise || '',
    styleNotes: universe?.styleNotes || '',
    influencesEmbrace: Array.isArray(inf.embrace) ? inf.embrace : [],
    influencesAvoid: Array.isArray(inf.avoid) ? inf.avoid : [],
  };
}

function projectArc(series) {
  const arc = series?.arc || {};
  return {
    logline: arc.logline || '',
    summary: arc.summary || '',
    protagonistArc: arc.protagonistArc || '',
    themes: Array.isArray(arc.themes) ? arc.themes : [],
    shape: arc.shape || null,
    ...(arc.seriesDesign ? { seriesDesign: arc.seriesDesign } : {}),
  };
}

// Project the SEMANTIC content of each canon character — the same prompt-field
// whitelist the bible extractor / evaluator use (`physicalDescription`,
// `personality`, `role`, etc.), which excludes ids/timestamps/source churn by
// construction. A bare `{ name, descriptor }` would only change on add / remove
// / rename — canon characters carry no `descriptor` field, so editing a locked
// character's body fields out-of-band (the #731 case) would never flag stale.
function projectCast(universe) {
  return (Array.isArray(universe?.characters) ? universe.characters : [])
    .map((c) => pickPromptFields(BIBLE_KIND.CHARACTER, c));
}

// The plotArc step generates AND persists the season breakdown, so a locked
// plotArc must fingerprint the seasons' editorial content alongside the arc
// core — editing a season title/logline/synopsis/episode-count out-of-band
// otherwise leaves the lock un-flagged. Excludes render slots (cover/backCover)
// and operational churn (id/status/timestamps) — only the editorial fields the
// step produces and the user reviews.
function projectSeasons(series) {
  return (Array.isArray(series?.seasons) ? series.seasons : []).map((s) => ({
    number: s?.number ?? 0,
    title: s?.title || '',
    logline: s?.logline || '',
    synopsis: s?.synopsis || '',
    episodeCountTarget: s?.episodeCountTarget ?? 0,
    themes: Array.isArray(s?.themes) ? s.themes : [],
    endingHook: s?.endingHook || '',
  }));
}

function buildUpstreamInputs(session, universe, series) {
  const aesthetic = projectAesthetic(universe);
  const arc = projectArc(series);
  const seasons = projectSeasons(series);
  const readerMap = series?.arc?.readerMap || null;
  const cast = projectCast(universe);
  // The idea step expands seedIdea into universe.starterPrompt + series
  // logline/premise. Those are non-deterministic LLM outputs, so seedIdea
  // alone is NOT a sufficient proxy for "idea-step content unchanged" — re-
  // running idea expand can produce a different starterPrompt with the same
  // seed, and downstream steps (aesthetic, plotArc) consume those outputs.
  // Including them in the downstream hashes flags those locked steps stale
  // when idea is regenerated.
  const ideaOutputs = {
    starterPrompt: universe?.starterPrompt || '',
    seriesLogline: series?.logline || '',
    seriesPremise: series?.premise || '',
  };
  // Each step's hash folds in its OWN outputs (`ownOutputs`) alongside its
  // upstream inputs. The session lock only gates the wizard UI — the underlying
  // universe/series records stay editable in Universe Builder, Arc Planner, etc.
  // Fingerprinting a step's own output means an out-of-band edit to that content
  // (e.g. changing universe.logline directly while the aesthetic step is locked)
  // flags the locked step stale, not just edits to an earlier step's inputs
  // (#731). The `issues`/`production` steps carry no `ownOutputs` — their output
  // lives in large child-record collections already covered by their upstream
  // inputs, and hashing every child issue/page would be needless churn.
  return {
    idea: { intakeMode: session.intakeMode, seedIdea: session.seedIdea || '', ownOutputs: ideaOutputs },
    universeAesthetic: { seedIdea: session.seedIdea || '', ideaOutputs, ownOutputs: aesthetic },
    plotArc: { aesthetic, seedIdea: session.seedIdea || '', ideaOutputs, ownOutputs: { arc, seasons } },
    readerMap: { arc, ownOutputs: readerMap },
    characters: { readerMap, arcSummary: arc.summary, aesthetic, ownOutputs: cast },
    issues: { arc, readerMap, cast },
    production: { arc, readerMap, cast },
  };
}

/**
 * Compute the current upstream hash for every step from the live universe +
 * series records. Pure-on-read — does not mutate the session.
 */
export async function computeCurrentHashes(session) {
  const universe = session.universeId ? await getUniverse(session.universeId).catch(() => null) : null;
  const series = session.seriesId ? await getSeries(session.seriesId).catch(() => null) : null;
  const inputs = buildUpstreamInputs(session, universe, series);
  const hashes = {};
  for (const id of STEP_IDS) hashes[id] = hashUpstream(id, inputs[id]);
  return { hashes, universe, series };
}

/**
 * Load a session augmented with the computed `staleSteps` array (the locked
 * steps whose upstream inputs have drifted since lock time). This is the shape
 * the route serves to the client.
 *
 * Staleness baseline depends on the sync mode (#730):
 *  - local-only (default): compare each locked step's frozen `upstreamHash`
 *    against the LIVE recompute, so any out-of-band record edit flags stale
 *    (#731). Correct within one install.
 *  - sync (`session.sync === true`): compare against the session-carried
 *    `syncedHashes` baseline instead of live records. The baseline travels with
 *    the session, so a peer's universe edit that hasn't been reconciled can't
 *    false-positive-stale a session that synced across machines. The user
 *    re-snapshots the baseline to live via `reconcileStorySession`.
 */
export async function getStorySessionView(id) {
  const session = await getStorySession(id);
  const { hashes, universe, series } = await computeCurrentHashes(session);
  const baseline = session.sync === true ? (session.syncedHashes || {}) : hashes;
  const staleSteps = computeStaleSteps(session, baseline);
  // For a synced session, also report whether THIS machine's live records have
  // drifted from the carried baseline — the "reconcile would adopt new state"
  // signal the UI shows next to the reconcile action (#730). Always false for
  // local-only sessions (their staleness already live-diffs).
  const syncDrift = session.sync === true
    ? computeSyncDrift(session, hashes, session.syncedHashes || {})
    : false;
  return { session, staleSteps, syncDrift, universe, series };
}

// Persist sync mode + (when enabled) a fresh live-hash baseline. Both
// reconcile and sync-enable do exactly this — snapshot the current live hashes
// as the carried staleness baseline; disabling drops the baseline entirely.
// `hashes` is computed by the caller (outside the write queue) so disabling
// skips the universe/series read it doesn't need.
async function writeSyncState(id, enabled, hashes) {
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur || cur.deleted) throw codedError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
    const next = sanitizeSession({
      ...cur,
      sync: enabled === true,
      ...(enabled === true ? { syncedHashes: hashes } : {}),
      updatedAt: nowIso(),
    });
    await store().saveOneNow(next.id, next);
    return next;
  });
}

/**
 * Re-snapshot a sync-enabled session's `syncedHashes` baseline to the CURRENT
 * live records. This is the explicit "adopt this machine's universe/series
 * state as the new staleness baseline" gesture — the only thing that moves the
 * carried baseline across steps on a synced session. Rejects a local-only
 * session: reconcile is a re-baseline gesture, NOT a sync-enable one (use
 * `setStorySessionSync` to turn sync on), so calling it on a session with
 * sync off is a no-op-with-surprising-side-effect we'd rather surface loudly.
 */
export async function reconcileStorySession(id) {
  const session = await getStorySession(id);
  if (session.sync !== true) {
    throw codedError('Cross-machine resume is off for this session — enable it before reconciling', ERR_VALIDATION);
  }
  const { hashes } = await computeCurrentHashes(session);
  return writeSyncState(id, true, hashes);
}

/**
 * Toggle cross-machine resume on/off for a session (#730). Turning it ON
 * snapshots the current live hashes as the staleness baseline (so the user
 * doesn't start out "stale against nothing"); turning it OFF drops the baseline
 * and reverts to live-diff staleness.
 */
export async function setStorySessionSync(id, enabled) {
  const on = enabled === true;
  const session = await getStorySession(id);
  const { hashes } = on ? await computeCurrentHashes(session) : { hashes: {} };
  return writeSyncState(id, on, hashes);
}

// ── State machine: lock / unlock ──────────────────────────────────────────

// Apply (or release) the underlying record lock that backs a step, so the
// existing generate guards (locked-arc, locked-readerMap, locked-canon) take
// effect. Best-effort per step; the session lock is the source of truth for
// the wizard gate, the record lock is the enforcement at the generator.
async function applyUnderlyingLock(session, stepId, locked) {
  if (stepId === 'universeAesthetic' && session.universeId) {
    await updateUniverse(session.universeId, (latest) => {
      const nextLocked = { ...latest.locked };
      for (const field of AESTHETIC_LOCK_FIELDS) {
        if (locked) nextLocked[field] = true;
        else delete nextLocked[field];
      }
      return { locked: nextLocked };
    }, { touchesCanon: false }).catch((error) => {
      if (error.code !== UNIVERSE_NOT_FOUND) throw error;
    });
  } else if (stepId === 'plotArc' && session.seriesId) {
    const series = await getSeries(session.seriesId).catch(() => null);
    if (!series) return;
    const nextLocked = { ...(series.locked || {}) };
    if (locked) nextLocked.arc = true;
    else delete nextLocked.arc;
    await updateSeries(session.seriesId, { locked: nextLocked });
  } else if (stepId === 'readerMap' && session.seriesId) {
    await setArcFieldLock(session.seriesId, 'readerMap', locked);
  }
  // NOTE: the 'characters' step deliberately has NO underlying record lock.
  // Universe canon is shared across series, and per-entry character locks are
  // user-managed (in the Universe Builder / via this step's per-entry Refine).
  // Blanket-toggling locked on every character would clobber those individual
  // locks and mutate a universe other series depend on. The session-level step
  // lock alone gates the wizard; the UI hides the per-character Refine when the
  // step is locked.
}

export async function lockStep(id, stepId) {
  if (!isValidStepId(stepId)) throw codedError(`Unknown step: ${stepId}`, ERR_VALIDATION);
  const session = await getStorySession(id);
  const { hashes } = await computeCurrentHashes(session);
  await applyUnderlyingLock(session, stepId, true);
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur || cur.deleted) throw codedError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
    const steps = { ...cur.steps };
    steps[stepId] = {
      ...steps[stepId],
      status: 'locked',
      locked: true,
      lockedAt: nowIso(),
      upstreamHash: hashes[stepId],
    };
    // A sync-enabled session keys staleness off its carried baseline, not live
    // records — so locking must also move the baseline to live for THIS step
    // (#730). Otherwise the just-locked step would compare its fresh
    // `upstreamHash` against a stale `syncedHashes` entry and report itself
    // stale on the next read. Re-baseline ONLY `stepId`: merging the whole live
    // `hashes` map would move every OTHER locked step's baseline to the current
    // (possibly peer-edited) records, re-introducing the exact false-positive
    // #730 exists to prevent. Cross-step re-baselining is the reconcile gesture.
    const next = sanitizeSession({
      ...cur,
      steps,
      ...(cur.sync === true
        ? { syncedHashes: { ...(cur.syncedHashes || {}), [stepId]: hashes[stepId] } }
        : {}),
      updatedAt: nowIso(),
    });
    await store().saveOneNow(next.id, next);
    return next;
  });
}

export async function unlockStep(id, stepId) {
  if (!isValidStepId(stepId)) throw codedError(`Unknown step: ${stepId}`, ERR_VALIDATION);
  const session = await getStorySession(id);
  await applyUnderlyingLock(session, stepId, false);
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur || cur.deleted) throw codedError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
    const steps = { ...cur.steps };
    steps[stepId] = { status: 'ready', locked: false, lockedAt: null, upstreamHash: null };
    const next = sanitizeSession({ ...cur, steps, updatedAt: nowIso() });
    await store().saveOneNow(next.id, next);
    return next;
  });
}
