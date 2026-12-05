/**
 * Shadow measurement of the guard candidate against Prompt Guard 2 (#21704).
 *
 * `runModelAbuseGuardShadow` is started by the acting guard after its verdict
 * is settled and is never awaited by it, so nothing here can change, delay or
 * fail a screen. It scores the same complete content with the installed
 * candidate and adds one to exactly one agreement cell for the content's source.
 *
 * Storage: `ephemeral-file` — `data/local-llm/abuse-guard-shadow.json`,
 * machine-local and never federated, holding source ids and integer counters
 * only: no content, no fingerprint, no score. Written through
 * `createCachedStore`'s serialized `mutate` because overlapping screens fold
 * into it; absent is the empty state, so no seed. The counts describe one
 * pinned revision, and a file written for another revision restarts them, so
 * there is no migration either.
 */

import { join } from 'node:path';
import { createCachedStore, PATHS } from '../lib/fileUtils.js';
import {
  MODEL_ABUSE_GUARD_CANDIDATE,
  MODEL_ABUSE_GUARD_SHADOW_CELLS,
  MODEL_ABUSE_GUARD_SHADOW_OTHER_SOURCE,
  modelAbuseGuardShadowCell,
} from '../lib/modelAbuseGuard.js';
import { usesInstallSidecars } from '../lib/runtimeEnv.js';
import { UNTRUSTED_CONTENT_SOURCES } from '../lib/untrustedContentSources.js';
import { notifyGuardCandidateChanged } from './modelAbuseGuardCandidateEvents.js';

const SHADOW_SCHEMA_VERSION = 1;
const SOURCE_KEYS = Object.freeze([...UNTRUSTED_CONTENT_SOURCES, MODEL_ABUSE_GUARD_SHADOW_OTHER_SOURCE]);
const COMPARED_CELLS = ['bothPass', 'bothBlock', 'onlyCurrentBlocks', 'onlyCandidateBlocks'];
const emptyShadow = () => ({
  schemaVersion: SHADOW_SCHEMA_VERSION,
  candidateId: MODEL_ABUSE_GUARD_CANDIDATE.id,
  revision: MODEL_ABUSE_GUARD_CANDIDATE.revision,
  sources: {},
  updatedAt: null,
});

// Built on first use because `PATHS.data` is re-rooted by suites.
let store = null;
const shadowStore = () => (store ??= createCachedStore(
  join(PATHS.data, 'local-llm', 'abuse-guard-shadow.json'),
  emptyShadow(),
  { context: 'abuse guard shadow agreement counters' },
));

/** Test seam, mirroring `resetJevShadowCache` on the sibling store. */
export const resetModelAbuseGuardShadowCache = () => store?.invalidateCache();
export const withLiveRestore = restore => shadowStore().withLiveRestore(restore);

const emptyCounters = () => Object.fromEntries(MODEL_ABUSE_GUARD_SHADOW_CELLS.map((cell) => [cell, 0]));
const readCounters = (raw) => Object.fromEntries(MODEL_ABUSE_GUARD_SHADOW_CELLS.map(
  (cell) => [cell, Number.isInteger(raw?.[cell]) && raw[cell] > 0 ? raw[cell] : 0],
));

/** The stored counters as `{ [source]: counters }`, or empty when the file describes another revision or schema. */
function countersBySource(stored) {
  const sources = stored?.sources;
  if (stored?.schemaVersion !== SHADOW_SCHEMA_VERSION || stored.revision !== MODEL_ABUSE_GUARD_CANDIDATE.revision
    || !sources || typeof sources !== 'object' || Array.isArray(sources)) return {};
  return Object.fromEntries(SOURCE_KEYS.filter((source) => Object.hasOwn(sources, source))
    .map((source) => [source, readCounters(sources[source])]));
}

const sourceKey = (source) => (UNTRUSTED_CONTENT_SOURCES.includes(source) ? source : MODEL_ABUSE_GUARD_SHADOW_OTHER_SOURCE);

/**
 * Add one screen to its agreement cell. COUNTS ONLY: a source id and a cell
 * name, never content. Never rejects: a counter that cannot be written must not
 * surface anywhere near a screen.
 */
export async function recordModelAbuseGuardShadow({ source, cell } = {}) {
  if (!MODEL_ABUSE_GUARD_SHADOW_CELLS.includes(cell)) return null;
  const key = sourceKey(source);
  return shadowStore().mutate((current) => {
    const sources = countersBySource(current);
    const counters = { ...emptyCounters(), ...sources[key] };
    counters[cell] += 1;
    return { ...emptyShadow(), sources: { ...sources, [key]: counters }, updatedAt: new Date().toISOString() };
  }).then((written) => {
    notifyGuardCandidateChanged('agreement');
    return written;
  }).catch((error) => {
    console.error(`❌ abuse guard shadow: could not record agreement counters: ${error.message}`);
    return null;
  });
}

const withTotals = (counters) => {
  const compared = COMPARED_CELLS.reduce((total, cell) => total + counters[cell], 0);
  return {
    ...counters,
    compared,
    // No evidence is `null`, never "0% agreement".
    agreementRate: compared > 0 ? (counters.bothPass + counters.bothBlock) / compared : null,
  };
};

/** The agreement table: one row per source that has been screened, plus the totals across sources. */
export async function readModelAbuseGuardShadowStats() {
  const stored = await shadowStore().load().catch(() => null);
  const sources = countersBySource(stored);
  const totals = emptyCounters();
  for (const counters of Object.values(sources)) {
    for (const cell of MODEL_ABUSE_GUARD_SHADOW_CELLS) totals[cell] += counters[cell];
  }
  return {
    candidateId: MODEL_ABUSE_GUARD_CANDIDATE.id,
    revision: MODEL_ABUSE_GUARD_CANDIDATE.revision,
    updatedAt: Object.keys(sources).length ? stored.updatedAt || null : null,
    cells: [...MODEL_ABUSE_GUARD_SHADOW_CELLS],
    sources: Object.entries(sources).map(([source, counters]) => ({ source, ...withTotals(counters) })),
    totals: withTotals(totals),
  };
}

/**
 * Score one already-decided screen with the candidate and count the outcome.
 *
 * `currentBlocked` is Prompt Guard 2's settled verdict for the same content.
 * Resolves with the cell that was counted, or null when nothing was: an
 * isolated server does not own the install's workers, and an install in
 * progress is not a candidate failure. Never rejects.
 */
export async function runModelAbuseGuardShadow({ content, source = null, currentBlocked } = {}) {
  if (!usesInstallSidecars() || typeof currentBlocked !== 'boolean') return null;
  const outcome = await import('./modelAbuseGuardCandidate.js')
    .then(({ scoreModelAbuseGuardCandidate }) => scoreModelAbuseGuardCandidate(content))
    .catch(() => ({ ok: false, code: 'guard-candidate-scoring-failed' }));
  if (outcome.code === 'guard-candidate-busy') return null;
  const cell = modelAbuseGuardShadowCell(currentBlocked, outcome);
  await recordModelAbuseGuardShadow({ source, cell });
  return cell;
}
