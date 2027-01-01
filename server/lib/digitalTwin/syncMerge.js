/**
 * Pure Digital Twin peer-sync merge functions (no I/O): LWW, union and tombstone merges.
 *
 * `services/digitalTwin/digital-twin-sync.js` owns the snapshot/apply file I/O and
 * re-exports these for existing importers.
 */

import { documentFilenameSchema, confidenceOverall } from '../digitalTwinSchemas.js';
import { canonicalStringify, isPlainObject } from '../objects.js';
import { normalizeTombstones, mergeTombstones, createTombstoneIndex, pruneTombstones, tombstonesEqual } from '../tombstones.js';
import { compareNewerWins, parseTsMs } from '../lwwTimestamp.js';
import { mergeTasteMemory } from './tasteMemory.js';
import { answeredAfter, answerStamp } from './tasteSections.js';
import { mergeAnswerBlocks } from './answerBlocks.js';
import { ENRICHMENT_CATEGORIES, answeredQuestionIndexes, withoutTextAnswers } from './enrichmentQuestions.js';

/** LWW for single objects — remote wins when its timestamp is strictly newer. */
export function mergeObjectLWW(local, remote, timestampField = 'updatedAt') {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  if (!isPlainObject(local)) return { merged: remote, changed: true };
  if (compareNewerWins(remote[timestampField], local[timestampField])) return { merged: remote, changed: true };
  return { merged: local, changed: false };
}

// Resolve the dedupe key for one record. A record that carries no usable value
// under `keyField` must NOT fall through to a shared `undefined` Map key —
// every such record would collide, collapsing the whole array down to one
// survivor and silently destroying history on the next sync. That is exactly
// what #3529 did: the four digital-twin test histories were unioned on 'id'
// while the schema stores 'runId', so a single peer merge wiped every run but
// the last. Unkeyed records fall back to a canonical content signature instead
// — they survive the merge, and re-syncing the same record stays idempotent.
function unionKeyFor(item, keyField) {
  const key = item[keyField];
  if (typeof key === 'string' && key !== '') return key;
  if (typeof key === 'number' && Number.isFinite(key)) return key;
  return `\u0000sig:${canonicalStringify(item)}`;
}

/**
 * Union two arrays of records by a key field. Records unique to either side are
 * kept; on a key collision the local record is kept (ADD-ONLY) unless a
 * timestampField is given and remote's is strictly newer (LWW). Records missing
 * the key field are deduped by content signature rather than collapsing.
 */
export function unionByKey(localArr, remoteArr, keyField, timestampField = null) {
  const local = Array.isArray(localArr) ? localArr : [];
  const remote = Array.isArray(remoteArr) ? remoteArr : [];
  const map = new Map();
  for (const item of local) if (isPlainObject(item)) map.set(unionKeyFor(item, keyField), item);
  let changed = false;
  for (const item of remote) {
    if (!isPlainObject(item)) continue;
    const key = unionKeyFor(item, keyField);
    const existing = map.get(key);
    if (!existing) { map.set(key, item); changed = true; continue; }
    if (timestampField) {
      if (compareNewerWins(item[timestampField], existing[timestampField])) { map.set(key, item); changed = true; }
    }
  }
  return { merged: Array.from(map.values()), changed };
}

// True when an observed-taste record actually rolled up media (either window
// signal). The observed evidence is per-machine, so a machine with no media
// sources produces an empty rollup — and an empty rollup with a newer derivedAt
// must NOT clobber a peer's populated one under plain LWW (#2156 HIGH).
function tasteObservedHasSignal(rec) {
  const m = isPlainObject(rec) ? rec.windows?.month : null;
  return Boolean((m?.listen?.total || 0) > 0 || (m?.watch?.total || 0) > 0);
}

// True when an observed-chronotype record captured any activity.
function chronotypeObservedHasSignal(rec) {
  return isPlainObject(rec) && (rec.sampleSize || 0) > 0;
}

// LWW on `timestampField`, EXCEPT a record with signal always beats an empty
// one regardless of recency — so an idle/fresh peer's empty rollup can't
// overwrite a populated record. An explicit erasure stamp (`clearedField`, e.g.
// `geneticsClearedAt` or `observedClearedAt`) newer than the counterpart's
// derivation beats signal so peers converge on erasure instead of resurrecting
// stale evidence. When both sides have signal (or both are empty) it degrades
// to plain LWW.
function signalAwareLWW(local, remote, hasSignal, timestampField, clearedField = 'geneticsClearedAt') {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  if (!isPlainObject(local)) return { merged: remote, changed: true };
  const clearedBeats = (cleared, other) =>
    Boolean(cleared[clearedField]) && compareNewerWins(cleared[clearedField], other[timestampField]);
  const remoteCleared = clearedBeats(remote, local);
  const localCleared = clearedBeats(local, remote);
  if (remoteCleared && !localCleared) return { merged: remote, changed: true };
  if (localCleared && !remoteCleared) return { merged: local, changed: false };
  if (remoteCleared && localCleared) {
    return compareNewerWins(remote[clearedField], local[clearedField])
      ? { merged: remote, changed: true }
      : { merged: local, changed: false };
  }
  const localHasSignal = hasSignal(local);
  const remoteHasSignal = hasSignal(remote);
  const remoteWins = localHasSignal === remoteHasSignal
    ? compareNewerWins(remote[timestampField], local[timestampField])
    : remoteHasSignal;
  return remoteWins ? { merged: remote, changed: true } : { merged: local, changed: false };
}

function validTimestamp(value) {
  return parseTsMs(value) !== null ? value : null;
}

function newestObservedClearedAt(local, remote) {
  const localStamp = validTimestamp(local?.observedClearedAt);
  const remoteStamp = validTimestamp(remote?.observedClearedAt);
  if (!localStamp) return remoteStamp;
  if (!remoteStamp) return localStamp;
  return compareNewerWins(remoteStamp, localStamp) ? remoteStamp : localStamp;
}

const hasEntries = (value) => isPlainObject(value) && Object.keys(value).length > 0;
// An older version also stored the markers the genome file does not contain; they are no evidence.
const hasFoundMarkers = (markers) => isPlainObject(markers) && Object.values(markers).some((marker) => marker?.status !== 'not_found');

function chronotypeHasSignal({ geneticMarkers, caffeineMarkers, behavioralData }) {
  return hasFoundMarkers(geneticMarkers) || hasFoundMarkers(caffeineMarkers) || hasEntries(behavioralData);
}

function longevityHasSignal({ longevityMarkers, cardiovascularMarkers, lifeExpectancy, timeHorizons }, defaultBaseline) {
  if (hasFoundMarkers(longevityMarkers) || hasFoundMarkers(cardiovascularMarkers)) return true;
  const { adjusted, baseline = defaultBaseline, longevityAdjustment, cardiovascularAdjustment } = lifeExpectancy ?? {};
  const nonzero = (value) => Number.isFinite(value) && value !== 0;
  if (nonzero(longevityAdjustment) || nonzero(cardiovascularAdjustment)) return true;
  if (Number.isFinite(adjusted)) return adjusted !== baseline;
  // Older snapshots may carry horizons without the expectancy they were derived from.
  return hasEntries(timeHorizons);
}

// Derived fields describe the same inputs and must move together.
export function mergeChronotype(local, remote) {
  return signalAwareLWW(local, remote, chronotypeHasSignal, 'derivedAt');
}

export function mergeLongevity(local, remote, defaultBaseline) {
  return signalAwareLWW(local, remote, (record) => longevityHasSignal(record, defaultBaseline), 'derivedAt');
}

/**
 * Merge observed taste evidence (#2156). The rollup BODY is signal-aware LWW on
 * `derivedAt` (newest observation wins, populated beats empty, and a newer
 * `observedClearedAt` beats stale pre-erasure data). The AI `interpretation`
 * block is preserved separately across normal recomputes, EXCEPT any
 * interpretation generated at or before `observedClearedAt` is suppressed so
 * stale prose cannot resurrect after erasure.
 */
export function mergeTasteObserved(local, remote) {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  const base = signalAwareLWW(local, remote, tasteObservedHasSignal, 'derivedAt', 'observedClearedAt');
  let merged = base.merged;
  let changed = base.changed;

  const clearedAt = newestObservedClearedAt(local, remote);
  if (clearedAt && merged?.observedClearedAt !== clearedAt && compareNewerWins(clearedAt, merged?.observedClearedAt)) {
    merged = { ...merged, observedClearedAt: clearedAt };
    changed = true;
  }

  const allowedInterpretation = (rec) => {
    const interp = isPlainObject(rec) && isPlainObject(rec.interpretation) ? rec.interpretation : null;
    if (!interp) return null;
    if (clearedAt && !compareNewerWins(interp.generatedAt, clearedAt)) return null;
    return interp;
  };
  const li = allowedInterpretation(local);
  const ri = allowedInterpretation(remote);
  const newest = li && ri
    ? (compareNewerWins(ri.generatedAt, li.generatedAt) ? ri : li)
    : (ri || li);

  const surviving = isPlainObject(merged) && isPlainObject(merged.interpretation) ? merged.interpretation : null;
  if (!newest) {
    if (surviving) {
      const { interpretation: _dropped, ...rest } = merged;
      return { merged: rest, changed: true };
    }
    return { merged, changed };
  }
  if (surviving === newest) return { merged, changed };
  if (surviving && !compareNewerWins(newest.generatedAt, surviving.generatedAt)
      && (!clearedAt || compareNewerWins(surviving.generatedAt, clearedAt))) {
    return { merged, changed };
  }
  return { merged: { ...merged, interpretation: newest }, changed: true };
}

/**
 * Merge observed chronotype evidence (#2156): signal-aware LWW on `derivedAt`
 * with `observedClearedAt` precedence so idle peers can't clobber populated
 * histograms and stale peers can't resurrect erased activity.
 */
export function mergeChronotypeObserved(local, remote) {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  const base = signalAwareLWW(local, remote, chronotypeObservedHasSignal, 'derivedAt', 'observedClearedAt');
  const clearedAt = newestObservedClearedAt(local, remote);
  if (clearedAt && base.merged?.observedClearedAt !== clearedAt && compareNewerWins(clearedAt, base.merged?.observedClearedAt)) {
    return { merged: { ...base.merged, observedClearedAt: clearedAt }, changed: true };
  }
  return base;
}

const TASTE_STATUS_RANK = { pending: 0, in_progress: 1, completed: 2 };
function pickStatus(a, b) {
  return (TASTE_STATUS_RANK[b] ?? -1) > (TASTE_STATUS_RANK[a] ?? -1) ? b : a;
}

// What a side that had not seen the newest reset still counts: only the answers given after it.
function sinceReset(section, resetAt) {
  if (!compareNewerWins(resetAt, section.resetAt)) return section;
  const responses = (Array.isArray(section.responses) ? section.responses : [])
    .filter((response) => isPlainObject(response) && answeredAfter(response, resetAt));
  return { ...section, resetAt, responses, status: responses.length ? 'in_progress' : 'pending', summary: null, summaryAt: undefined, skippedFollowUpIds: [] };
}

// The newer of two summaries with a time, else the local one. The time goes with its text. Of two times
// for one text, the earlier one converges and still flags the answers given after it.
function pickSummary(local, remote) {
  const localSummary = local.summary ?? null;
  const remoteSummary = remote.summary ?? null;
  if (localSummary === remoteSummary) {
    return { summary: localSummary, summaryAt: [local.summaryAt, remote.summaryAt].filter(Boolean).sort()[0] };
  }
  const timed = local.summaryAt && remote.summaryAt;
  const remoteWins = localSummary === null || (remoteSummary !== null && timed && (
    compareNewerWins(remote.summaryAt, local.summaryAt)
    || (!compareNewerWins(local.summaryAt, remote.summaryAt) && remoteSummary > localSummary)));
  const winner = remoteWins ? remote : local;
  return { summary: winner.summary, summaryAt: winner.summaryAt || undefined };
}

/**
 * Merge taste profiles. Within each section, responses union by questionId
 * (LWW on updatedAt||answeredAt) so answers given on either machine survive.
 * Skipped follow-up IDs also union. Section status takes the more-complete
 * value; the newer summary wins with its `summaryAt` (`pickSummary`). A section's `resetAt`
 * takes the newer of the two, and the side that had not seen it gives up its
 * older answers, status, summary and skips (`sinceReset`). The aesthetic memory
 * joins entry by entry (`mergeTasteMemory`). Top-level
 * profileSummary/lastSessionAt are LWW on the file's updatedAt.
 */
export function mergeTaste(local, remote) {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  if (!isPlainObject(local)) return { merged: remote, changed: true };

  let changed = false;
  const sections = { ...(isPlainObject(local.sections) ? local.sections : {}) };

  for (const [secId, theirs] of Object.entries(isPlainObject(remote.sections) ? remote.sections : {})) {
    if (!isPlainObject(theirs)) continue;
    const ours = sections[secId];
    if (!isPlainObject(ours)) { sections[secId] = theirs; changed = true; continue; }
    const resetAt = compareNewerWins(theirs.resetAt, ours.resetAt) ? theirs.resetAt : ours.resetAt;
    const localSec = sinceReset(ours, resetAt);
    const remoteSec = sinceReset(theirs, resetAt);

    // Responses union by questionId, LWW on updatedAt||answeredAt — so an answer
    // given on either machine survives (taste responses carry no single
    // timestamp field, so resolve the tiebreak explicitly rather than via
    // unionByKey).
    const byId = new Map((Array.isArray(localSec.responses) ? localSec.responses : []).map((r) => [r.questionId, r]));
    let secChanged = false;
    for (const rr of Array.isArray(remoteSec.responses) ? remoteSec.responses : []) {
      if (!isPlainObject(rr)) continue;
      const lr = byId.get(rr.questionId);
      if (!lr) { byId.set(rr.questionId, rr); secChanged = true; continue; }
      if (compareNewerWins(answerStamp(rr), answerStamp(lr))) {
        byId.set(rr.questionId, rr); secChanged = true;
      }
    }
    // Sort by questionId for a stable on-disk order — this file feeds the
    // snapshot checksum, and union-by-Map order would otherwise diverge between
    // peers and prevent convergence. (Display filters by questionId, not order.)
    const mergedResponses = Array.from(byId.values())
      .sort((a, b) => (a.questionId < b.questionId ? -1 : a.questionId > b.questionId ? 1 : 0));

    const status = pickStatus(localSec.status, remoteSec.status);
    const { summary, summaryAt } = pickSummary(localSec, remoteSec);
    const localSkips = Array.isArray(localSec.skippedFollowUpIds) ? localSec.skippedFollowUpIds : [];
    const storedSkips = Array.isArray(ours.skippedFollowUpIds) ? ours.skippedFollowUpIds : [];
    const remoteSkips = Array.isArray(remoteSec.skippedFollowUpIds) ? remoteSec.skippedFollowUpIds : [];
    const skippedFollowUpIds = [...new Set([...localSkips, ...remoteSkips].filter(id => typeof id === 'string'))].sort();
    const skipsChanged = skippedFollowUpIds.length !== storedSkips.length ||
      skippedFollowUpIds.some((id, index) => id !== storedSkips[index]);
    // `localSec !== ours` when the peer's reset is news here.
    if (secChanged || localSec !== ours || skipsChanged || status !== ours.status || summary !== ours.summary || summaryAt !== ours.summaryAt) {
      sections[secId] = {
        ...localSec,
        responses: mergedResponses,
        status,
        summary,
        ...(summaryAt ? { summaryAt } : {}),
        ...(skippedFollowUpIds.length || storedSkips.length ? { skippedFollowUpIds } : {}),
      };
      changed = true;
    }
  }

  const merged = { ...local, sections };
  const memory = mergeTasteMemory(local.memory, remote.memory);
  if (memory.changed) { merged.memory = memory.merged; changed = true; }
  if (compareNewerWins(remote.updatedAt, local.updatedAt)) {
    if (remote.profileSummary != null && remote.profileSummary !== local.profileSummary) {
      merged.profileSummary = remote.profileSummary; changed = true;
    }
    if (compareNewerWins(remote.lastSessionAt, local.lastSessionAt)) {
      merged.lastSessionAt = remote.lastSessionAt; changed = true;
    }
    merged.updatedAt = remote.updatedAt;
  }
  return { merged, changed };
}

// The answered text questions of both sides. A side without a list sends only a count, and an
// older peer takes that count from this machine too, so it says something new only when higher.
function mergeAnsweredQuestions(l, r) {
  const categories = Object.keys({ ...l.answeredQuestions, ...r.answeredQuestions });
  const count = (side, category) => side.questionsAnswered?.[category] || 0;
  const indexes = (side, other, category) =>
    (side.answeredQuestions?.[category] || count(side, category) > count(other, category)
      ? answeredQuestionIndexes(side, category) : []);
  return Object.fromEntries(categories.map((category) => [
    category,
    [...new Set([...indexes(l, r, category), ...indexes(r, l, category)])].sort((a, b) => a - b),
  ]));
}

// Counts, so the higher side wins per dimension, as with questionsAnswered.
function mergeRedirectedAnswers(local, remote) {
  const merged = { ...local };
  for (const [category, counts] of Object.entries(remote ?? {})) {
    merged[category] = { ...merged[category] };
    for (const [dimension, n] of Object.entries(counts ?? {})) {
      merged[category][dimension] = Math.max(merged[category][dimension] || 0, n || 0);
    }
  }
  return merged;
}

// The list saved last wins, by its own stamp: an answer to any other question moves `lastSession` too.
// Without both stamps `lastSession` decides, and on a tie the list that has one. With a stamp the
// count follows the list; two lists from older versions keep the higher count.
function mergeLists(merged, l, r, remoteNewer) {
  const lists = { ...l.listItems };
  const stamps = { ...l.listItemsUpdatedAt };
  for (const [category, items] of Object.entries(r.listItems)) {
    const remoteStamp = r.listItemsUpdatedAt?.[category];
    const localStamp = stamps[category];
    const remoteWins = !(category in lists) || (remoteStamp && localStamp
      ? compareNewerWins(remoteStamp, localStamp)
      : remoteNewer || (!localStamp && remoteStamp && !compareNewerWins(l.lastSession, r.lastSession)));
    if (remoteWins) {
      lists[category] = items;
      if (remoteStamp) stamps[category] = remoteStamp;
      else delete stamps[category];
    }
    if (remoteStamp || localStamp) {
      merged.questionsAnswered = { ...merged.questionsAnswered, [category]: lists[category].length };
    }
  }
  merged.listItems = lists;
  if (l.listItemsUpdatedAt || r.listItemsUpdatedAt) merged.listItemsUpdatedAt = stamps;
}

function mergeEnrichment(local, remote) {
  const l = isPlainObject(local) ? local : {};
  const r = isPlainObject(remote) ? remote : {};
  const completedCategories = [...new Set([
    ...(Array.isArray(l.completedCategories) ? l.completedCategories : []),
    ...(Array.isArray(r.completedCategories) ? r.completedCategories : []),
  ])].sort();
  const localSession = l.lastSession || '';
  const remoteSession = r.lastSession || '';
  const remoteNewer = compareNewerWins(r.lastSession, l.lastSession);
  const lastSession = remoteNewer ? r.lastSession : (l.lastSession ?? null);
  const questionsAnswered = new Map(Object.entries(isPlainObject(l.questionsAnswered) ? l.questionsAnswered : {}));
  for (const [k, v] of Object.entries(isPlainObject(r.questionsAnswered) ? r.questionsAnswered : {})) {
    questionsAnswered.set(k, Math.max(questionsAnswered.get(k) || 0, v || 0));
  }
  const merged = { ...l, completedCategories, lastSession };
  if (questionsAnswered.size || isPlainObject(r.questionsAnswered)) {
    merged.questionsAnswered = Object.fromEntries(questionsAnswered);
  }
  if (l.answeredQuestions || r.answeredQuestions) merged.answeredQuestions = mergeAnsweredQuestions(l, r);
  if (l.redirectedAnswers || r.redirectedAnswers) {
    merged.redirectedAnswers = mergeRedirectedAnswers(l.redirectedAnswers, r.redirectedAnswers);
  }

  const answerBlocks = mergeAnswerBlocks(l.answerBlocks, r.answerBlocks);
  if (Object.keys(answerBlocks).length) merged.answerBlocks = answerBlocks;

  if (isPlainObject(r.listItems)) mergeLists(merged, l, r, remoteNewer);
  if (isPlainObject(r.scaleQuestionsAnswered)) {
    const answers = new Map(Object.entries(isPlainObject(l.scaleQuestionsAnswered) ? l.scaleQuestionsAnswered : {}));
    for (const [id, value] of Object.entries(r.scaleQuestionsAnswered)) {
      // Equal session stamps (same instant, any offset) cannot establish which answer was given last.
      if (remoteNewer || !answers.has(id) || (!compareNewerWins(localSession, remoteSession) && value > answers.get(id))) {
        answers.set(id, value);
      }
    }
    merged.scaleQuestionsAnswered = Object.fromEntries(answers);
  }

  return JSON.parse(canonicalStringify(merged));
}

function mergeTraits(local, remote) {
  const l = isPlainObject(local) ? local : {};
  const localNewer = compareNewerWins(l.lastAnalyzed, remote.lastAnalyzed);
  // Stamps can tie or be missing on manually edited traits. Use the canonical
  // analysis as a tiebreak so peers select the same winning sections.
  const remoteWins = compareNewerWins(remote.lastAnalyzed, l.lastAnalyzed)
    || (!localNewer && canonicalStringify(remote) > canonicalStringify(l));
  const merged = remoteWins ? { ...l, ...remote } : { ...remote, ...l };
  const serialized = canonicalStringify(merged);
  return { merged: JSON.parse(serialized), changed: serialized !== canonicalStringify(local) };
}

/**
 * Merge the analyzed personality-trait confidence block (meta.confidence).
 * Key-presence guarded: a peer that sends no confidence can't blank the local
 * analysis. The local estimate is counted again from the documents and answers
 * after each change, so the newer one wins whole and a lowered score stays lower.
 * A model's scores and the local estimate (`source`) are different measures, so
 * those never mix: the newer block wins whole, and the model's wins a tie. The
 * same holds for two model runs, told apart by `scoredAt`. A model block without
 * that time comes from an older version and merges as one run, the higher score per
 * dimension, which then has the time of the other side.
 */
export function mergeConfidence(local, remote) {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  if (!isPlainObject(local)) return { merged: remote, changed: true };

  if (local.source !== 'model' || remote.source !== 'model') {
    const remoteWins = compareNewerWins(remote.lastCalculated, local.lastCalculated)
      || (local.source !== 'model' && remote.source === 'model' && !compareNewerWins(local.lastCalculated, remote.lastCalculated));
    return remoteWins ? { merged: remote, changed: true } : { merged: local, changed: false };
  }

  if (parseTsMs(local.scoredAt) !== null && parseTsMs(remote.scoredAt) !== null) {
    if (compareNewerWins(remote.scoredAt, local.scoredAt)) return { merged: remote, changed: true };
    if (compareNewerWins(local.scoredAt, remote.scoredAt)) return { merged: local, changed: false };
  }

  const lDims = isPlainObject(local.dimensions) ? local.dimensions : {};
  const rDims = isPlainObject(remote.dimensions) ? remote.dimensions : {};
  const dimensions = { ...lDims };
  let changed = false;
  for (const [k, rv] of Object.entries(rDims)) {
    if (typeof rv !== 'number') continue;
    const lv = typeof dimensions[k] === 'number' ? dimensions[k] : -Infinity;
    if (rv > lv) { dimensions[k] = rv; changed = true; }
  }

  const overall = confidenceOverall(dimensions);

  const localStamp = local.lastCalculated || '';
  const remoteStamp = remote.lastCalculated || '';
  const remoteNewer = compareNewerWins(remote.lastCalculated, local.lastCalculated);
  const gaps = remoteNewer && Array.isArray(remote.gaps) ? remote.gaps
    : Array.isArray(local.gaps) ? local.gaps : [];
  const lastCalculated = remoteNewer ? remoteStamp : localStamp;

  const scoredAt = local.scoredAt ?? remote.scoredAt;

  const merged = { ...local, dimensions, overall, gaps, lastCalculated, ...(scoredAt && { scoredAt }) };
  // gaps are derived from dimensions, so the dimension/overall/stamp checks
  // already cover any real change — no separate gaps comparison needed.
  if (!changed) {
    changed = overall !== local.overall || lastCalculated !== (local.lastCalculated || '') || scoredAt !== local.scoredAt;
  }
  return { merged, changed };
}

// The four digital-twin evaluation-run histories on meta.json. Each entry is
// identified by `runId` — NOT `id`.
export const TEST_HISTORY_KEYS = ['testHistory', 'valuesTestHistory', 'adversarialTestHistory', 'multiTurnTestHistory'];

// The run recorders (digital-twin-*-testing.js) `unshift` each new run and then
// `slice(0, 50)`, so these arrays are newest-first and the readers' `slice(0,
// limit)` means "most recent N". A union appends the peer's runs at the END, so
// without re-sorting a freshly-synced peer run would read as the oldest — and
// the next local run's slice(0, 50) would discard the newest entries instead of
// the oldest. Sort descending on the ISO `timestamp` to restore the invariant;
// entries with no timestamp sort last rather than jumping to the front. `runId`
// breaks ties so both peers land on the SAME order for the same set of runs
// (each merges its own side first, so insertion order alone would diverge).
function sortRunsNewestFirst(runs) {
  const at = (r) => parseTsMs(r?.timestamp);
  const id = (r) => (typeof r?.runId === 'string' ? r.runId : '');
  return [...runs].sort((a, b) => {
    const aMs = at(a);
    const bMs = at(b);
    if (aMs !== bMs) {
      if (aMs === null) return 1;
      if (bMs === null) return -1;
      return bMs - aMs;
    }
    if (id(a) === id(b)) return 0;
    return id(a) < id(b) ? -1 : 1;
  });
}

// The tombstone list on meta.json, keyed on document filename (see
// deletedDocumentSchema — document ids are minted per-install, so they can't key
// a cross-machine merge).
const DOC_TOMBSTONE_OPTS = { keyField: 'filename' };

// Federation transports the document, never an operator assertion for this install.
export function withoutDocumentAttestation(record) {
  if (!isPlainObject(record) || !Object.hasOwn(record, 'operatorContentSha')) return record;
  const { operatorContentSha: _local, ...document } = record;
  return document;
}

/** The newer of two timestamp strings; either may be absent/unparseable. */
export function newerStamp(candidate, incumbent) {
  return compareNewerWins(candidate, incumbent) ? candidate : incumbent;
}

/**
 * The instant a record (document, persona, account, story) was last asserted to
 * EXIST — its creation stamp, or a later edit. A delete only wins over a record
 * older than the delete: an edit made after another machine deleted it is the
 * user's latest word on the subject, and reaping it would silently destroy that
 * edit.
 */
export function recordLiveStamp(record) {
  return newerStamp(record?.updatedAt, record?.createdAt);
}

/** When the text of a document last changed; a later change of its settings does not make old text newer. */
export function documentContentStamp(doc) {
  return doc?.contentUpdatedAt ?? recordLiveStamp(doc);
}

/**
 * The shared tombstone settle step for every collection with delete tombstones:
 * drop each `[key, record]` entry a surviving tombstone covers, then prune the
 * tombstones the survivors supersede. Pruning uses the same live stamp as the
 * filter, or a record kept alive by an edit would leave its tombstone behind to
 * retry on every cycle. Returns the surviving entries and the pruned tombstones.
 */
function settleTombstones(entries, tombstones, keyField) {
  const tombstoneIndex = createTombstoneIndex(tombstones, keyField);
  const survivors = entries.filter(([key, record]) => !tombstoneIndex.isTombstoned(key, recordLiveStamp(record)));
  const stamps = survivors.map(([key, record]) => ({ [keyField]: key, createdAt: recordLiveStamp(record) }));
  const pruned = pruneTombstones(tombstones, stamps, { keyField, timestampField: 'createdAt' });
  return { survivors, pruned };
}

const DOCUMENT_SETTINGS = ['title', 'category', 'enabled', 'weight', 'priority'];

/** `doc` with the settings of `peer`, when the peer changed them later. */
function withNewerPeerSettings(doc, peer) {
  if (!compareNewerWins(peer.settingsUpdatedAt, doc.settingsUpdatedAt)) return doc;
  const settings = DOCUMENT_SETTINGS.filter((key) => peer[key] !== undefined).map((key) => [key, peer[key]]);
  return { ...doc, ...Object.fromEntries(settings), settingsUpdatedAt: peer.settingsUpdatedAt };
}

/**
 * Merge the document list against both sides' delete tombstones (#3530).
 *
 * Documents union by filename. When both sides have one, the newer
 * `settingsUpdatedAt` gives its title, category, switch, weight and priority;
 * without a date the local values stay. The tombstone lists union in BOTH
 * directions first, and any document a surviving tombstone covers is then
 * dropped. That makes a delete performed on either machine converge: the
 * deleting side stops resurrecting the entry, and the side that still has the
 * document removes it.
 *
 * A document whose own live stamp is strictly newer than the tombstone
 * supersedes it (re-created, or edited after the delete), and the now-obsolete
 * tombstone is pruned so it can't bounce back from a peer that hasn't seen that
 * yet. Each stamp takes the newer of the two sides, so the knowledge that a
 * document was re-created (or edited) propagates to every peer. Without that, a
 * machine holding a stale entry would keep an older stamp and a third peer's
 * still-live tombstone would reap the document there.
 *
 * Returns the surviving documents plus the merged tombstone list.
 */
export function mergeDocumentsWithTombstones(local, remote) {
  const safeRecords = records => (Array.isArray(records) ? records : [])
    .filter(record => isPlainObject(record) && safeMdName(record.filename));
  const localDocuments = safeRecords(local?.documents);
  const remoteDocuments = safeRecords(remote?.documents).map(withoutDocumentAttestation);
  const { merged: tombstonesUnion } = mergeTombstones(
    safeRecords(local?.deletedDocuments), safeRecords(remote?.deletedDocuments), DOC_TOMBSTONE_OPTS
  );

  const remoteStamps = new Map();
  for (const doc of remoteDocuments) {
    const prev = remoteStamps.get(doc.filename);
    remoteStamps.set(doc.filename, {
      createdAt: newerStamp(doc.createdAt, prev?.createdAt),
      updatedAt: newerStamp(doc.updatedAt, prev?.updatedAt),
      content: newerStamp(documentContentStamp(doc), prev?.content),
      settings: prev ? withNewerPeerSettings(prev.settings, doc) : doc,
    });
  }

  const { merged: unioned } = unionByKey(localDocuments, remoteDocuments, 'filename');
  const withNewerPeerStamps = (local) => {
    const peer = remoteStamps.get(local.filename);
    if (!peer) return local;
    const doc = withNewerPeerSettings(local, peer.settings);
    const createdAt = newerStamp(peer.createdAt, doc.createdAt);
    const updatedAt = newerStamp(peer.updatedAt, doc.updatedAt);
    const content = newerStamp(peer.content, documentContentStamp(doc));
    if (createdAt === doc.createdAt && updatedAt === doc.updatedAt && content === documentContentStamp(doc)) return doc;
    const { contentUpdatedAt: _earlier, ...rest } = doc;
    const merged = { ...rest, ...(createdAt ? { createdAt } : {}), ...(updatedAt ? { updatedAt } : {}) };
    return content && content !== recordLiveStamp(merged) ? { ...merged, contentUpdatedAt: content } : merged;
  };
  const { survivors, pruned } = settleTombstones(
    unioned.map(withNewerPeerStamps).map((doc) => [doc.filename, doc]), tombstonesUnion, 'filename'
  );
  return { documents: survivors.map(([, doc]) => doc), deletedDocuments: pruned };
}

// The persona tombstone list on meta.json, keyed on the persona `id` (see
// deletedPersonaSchema). Unlike a document id, a persona id is minted once by
// the machine that created the persona and then travels with the record, so it
// means the same thing on every peer.
const PERSONA_TOMBSTONE_OPTS = { keyField: 'id' };

/**
 * Merge the persona list against both sides' delete tombstones (#3533).
 *
 * Personas are the same add-only-union shape documents were before #3530: the
 * machine that still had the record simply re-added it, so a deleted persona
 * came back on the next cycle, forever. The tombstone lists union in BOTH
 * directions and any persona a surviving tombstone covers is dropped, so a
 * delete performed on either machine converges. A persona lives entirely inside
 * meta.json, so there is no on-disk companion to reap — unlike documents, the
 * merge alone completes the delete.
 *
 * The union takes the more recently edited copy (LWW on `updatedAt`) rather than
 * always keeping the local one. Persona ids are stable across peers and every
 * persona carries a mandatory `updatedAt` (see personaSchema), so LWW is
 * well-defined here — and it is what keeps supersession honest: a persona edited
 * on one machine after another deleted it must carry that newer stamp to every
 * peer, or a third machine holding a stale copy would still reap it against the
 * older tombstone and the two would never converge.
 *
 * Returns the surviving personas plus the merged tombstone list.
 */
export function mergePersonasWithTombstones(local, remote) {
  const { merged: tombstonesUnion } = mergeTombstones(local?.deletedPersonas, remote?.deletedPersonas, PERSONA_TOMBSTONE_OPTS);
  const { merged: unioned } = unionByKey(local?.personas, remote?.personas, 'id', 'updatedAt');
  const { survivors, pruned } = settleTombstones(unioned.map((p) => [p.id, p]), tombstonesUnion, 'id');
  return { personas: survivors.map(([, p]) => p), deletedPersonas: pruned };
}

/**
 * Merge digital-twin meta.json: documents union by filename (see
 * mergeDocumentsWithTombstones) minus anything either side has tombstoned in
 * `deletedDocuments`, the four test histories union by runId, personas union by
 * id (LWW) minus anything tombstoned in `deletedPersonas`, enrichment
 * deep-unions, settings fill missing keys (local values win), and the newest
 * personality analysis fills missing sections from its peer.
 */
export function mergeMeta(local, remote) {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  if (!isPlainObject(local)) {
    const safeDocuments = mergeDocumentsWithTombstones(null, remote);
    return { merged: { ...remote,
      ...(Object.hasOwn(remote, 'documents') ? { documents: safeDocuments.documents } : {}),
      ...(Object.hasOwn(remote, 'deletedDocuments') ? { deletedDocuments: safeDocuments.deletedDocuments } : {})
    }, changed: true };
  }

  let changed = false;
  const merged = { ...local };

  const { documents, deletedDocuments } = mergeDocumentsWithTombstones(local, remote);
  const localDocs = Array.isArray(local.documents) ? local.documents : [];
  // unionByKey preserves the local record objects, so identity comparison is
  // enough to tell whether anything was added, replaced, or reaped.
  if (documents.length !== localDocs.length || documents.some((d, i) => d !== localDocs[i])) {
    merged.documents = documents; changed = true;
  }
  if (!tombstonesEqual(deletedDocuments, normalizeTombstones(local.deletedDocuments, 'filename'), 'filename')) {
    merged.deletedDocuments = deletedDocuments; changed = true;
  }

  // Test-history entries identify a run by `runId` (see digitalTwinValidation.js)
  // — they carry no `id`. Unioning them on 'id' collapsed every history to a
  // single entry on the first peer merge (#3529).
  for (const key of TEST_HISTORY_KEYS) {
    const u = unionByKey(local[key], remote[key], 'runId');
    if (u.changed) { merged[key] = sortRunsNewestFirst(u.merged); changed = true; }
  }

  const { personas, deletedPersonas } = mergePersonasWithTombstones(local, remote);
  const localPersonas = Array.isArray(local.personas) ? local.personas : [];
  // The union preserves the local record objects it kept, so identity
  // comparison is enough to tell whether anything was added, replaced, or reaped.
  if (personas.length !== localPersonas.length || personas.some((p, i) => p !== localPersonas[i])) {
    merged.personas = personas; changed = true;
  }
  if (!tombstonesEqual(deletedPersonas, normalizeTombstones(local.deletedPersonas, 'id'), 'id')) {
    merged.deletedPersonas = deletedPersonas; changed = true;
  }

  if (isPlainObject(remote.enrichment) || isPlainObject(local.enrichment)) {
    const deletedDocIndex = createTombstoneIndex(deletedDocuments, 'filename');
    const deleted = (filename) => deletedDocIndex.isTombstoned(filename, null) && !documents.some((doc) => doc.filename === filename);
    // A peer that still has the answers of a deleted document would bring them back.
    const enrichment = Object.keys(ENRICHMENT_CATEGORIES)
      .filter((category) => deleted(ENRICHMENT_CATEGORIES[category].targetDoc))
      .reduce(withoutTextAnswers, isPlainObject(remote.enrichment) ? mergeEnrichment(local.enrichment, remote.enrichment) : local.enrichment);
    if (canonicalStringify(enrichment) !== canonicalStringify(local.enrichment)) { merged.enrichment = enrichment; changed = true; }
  }

  if (isPlainObject(remote.traits)) {
    const t = mergeTraits(local.traits, remote.traits);
    merged.traits = t.merged;
    changed ||= t.changed;
  }

  if (isPlainObject(remote.settings)) {
    // includePrivacyContext is machine-local (it gates vault injection into this
    // machine's prompts), so a peer's value is never adopted.
    const { includePrivacyContext: _remoteOnly, ...remoteSettings } = remote.settings;
    const settings = { ...remoteSettings, ...(isPlainObject(local.settings) ? local.settings : {}) };
    if (JSON.stringify(settings) !== JSON.stringify(local.settings || {})) {
      merged.settings = settings; changed = true;
    }
  }

  if (isPlainObject(remote.confidence)) {
    const c = mergeConfidence(local.confidence, remote.confidence);
    if (c.changed) { merged.confidence = c.merged; changed = true; }
  }

  // A persona another machine deleted is reaped above, which can leave
  // `settings.activePersonaId` pointing at an id that is no longer in the list
  // (deletePersona clears it for a LOCAL delete; this is the remote half).
  // Cleared rather than left dangling so the embodied twin falls back to the
  // base twin instead of silently resolving to nothing (#3533).
  const settings = isPlainObject(merged.settings) ? merged.settings : local.settings;
  const activePersonaId = isPlainObject(settings) ? settings.activePersonaId : null;
  const survivingPersonas = merged.personas ?? localPersonas;
  if (activePersonaId && !survivingPersonas.some((p) => p?.id === activePersonaId)) {
    merged.settings = { ...settings, activePersonaId: null };
    changed = true;
  }

  return { merged, changed };
}

// Social-account tombstones (#3532) key on the account id, NOT a platform/handle
// natural key: the id is minted once by whichever machine created the account
// and then travels verbatim as the `accounts` map key, so every peer agrees on
// it — and re-adding the same handle after a delete mints a FRESH id, which a
// natural key would wrongly suppress.
const ACCOUNT_TOMBSTONE_OPTS = { keyField: 'id' };

/**
 * Merge the user's own social accounts (social-accounts.json: `{ accounts: { id:
 * {...} }, deletedAccounts: [{ id, deletedAt }] }`). Accounts union by id, LWW on
 * updatedAt — an account added on either machine survives, and the
 * more-recently-edited copy wins a collision.
 * Key-presence guarded: a peer that sends no socialAccounts can't blank local.
 *
 * DELETES ride the `deletedAccounts` tombstone list (#3532), which unions in
 * BOTH directions before the account union is filtered — so a delete performed
 * on either machine converges: the deleting side stops resurrecting the account,
 * and the side that still has it drops it. An account whose own live stamp is
 * strictly newer than the tombstone supersedes it, and that now-obsolete
 * tombstone is pruned so it can't bounce back from a peer that hasn't caught up.
 */
export function mergeSocialAccounts(local, remote) {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  if (!isPlainObject(local)) return { merged: remote, changed: true };

  const lAcc = isPlainObject(local.accounts) ? local.accounts : {};
  const rAcc = isPlainObject(remote.accounts) ? remote.accounts : {};
  const { merged: tombstones } = mergeTombstones(local.deletedAccounts, remote.deletedAccounts, ACCOUNT_TOMBSTONE_OPTS);

  const unionedAccounts = { ...lAcc };
  for (const [id, rv] of Object.entries(rAcc)) {
    if (!isPlainObject(rv)) continue;
    const lv = unionedAccounts[id];
    if (!isPlainObject(lv)) { unionedAccounts[id] = rv; continue; }
    if (compareNewerWins(rv.updatedAt, lv.updatedAt)) unionedAccounts[id] = rv;
  }
  const { survivors, pruned: deletedAccounts } = settleTombstones(Object.entries(unionedAccounts), tombstones, 'id');
  const accounts = Object.fromEntries(survivors);

  // The account map is rebuilt from the two sides' own objects, so identity
  // comparison catches an add, a replacement, AND a reap.
  const localIds = Object.keys(lAcc);
  const changed = localIds.length !== Object.keys(accounts).length
    || localIds.some((id) => lAcc[id] !== accounts[id])
    || !tombstonesEqual(deletedAccounts, normalizeTombstones(local.deletedAccounts, 'id'), 'id');
  return { merged: { ...local, accounts, deletedAccounts }, changed };
}

// Autobiography story tombstones key on the story `id` (#3531). Unlike the
// per-install document ids of #3530, a story id is minted ONCE by
// `autobiography.saveStory` and travels with the record through sync — every
// peer holds the same logical story under the same id, which is also what this
// merge already unions on.
const STORY_TOMBSTONE_OPTS = { keyField: 'id' };

/**
 * Merge autobiography stories: union by id (LWW on updatedAt||createdAt), union
 * usedPrompts, minus anything either side tombstoned in `deletedStories`. Both
 * outputs are sorted by a stable key — this file feeds the snapshot checksum
 * and union-by-Map preserves insertion order, so without a
 * stable sort two peers with identical stories would emit different array orders
 * → different checksums → never converge. (getStories re-sorts by createdAt for
 * display, so the on-disk order is presentation-free.)
 *
 * DELETES need the tombstone because the story union is add-only: the deleting
 * machine would otherwise re-import the story from any peer that still has it.
 * `deletedStories` unions in BOTH directions, so the delete also propagates to
 * that peer. A story whose own live stamp is strictly newer than the tombstone
 * supersedes it — an edit made after another machine deleted the story is the
 * user's latest word — and the now-obsolete tombstone is pruned so it can't
 * bounce back from a peer that has not seen the edit yet.
 */
// Story LWW compares the edit stamp, falling back to creation (not the max of the two).
const storyEditStamp = (story) => story.updatedAt || story.createdAt;

// A model's text on a story carries its own stamp and leaves the story's edit stamp alone, so the newer edit of the
// story must not take it away.
const STORY_MODEL_TEXTS = [
  { keys: ['wovenNarrative'], madeAt: (story) => story.wovenNarrative?.wovenAt },
  { keys: ['evaluation'], madeAt: (story) => story.evaluation?.evaluatedAt },
  { keys: ['followUpPrompts', 'followUpsGeneratedAt'], madeAt: (story) => story.followUpsGeneratedAt },
];

const withNewerModelTexts = (story, other) => STORY_MODEL_TEXTS.reduce((merged, { keys, madeAt }) => {
  if (!other[keys[0]] || (merged[keys[0]] && !compareNewerWins(madeAt(other), madeAt(merged)))) return merged;
  return { ...merged, ...Object.fromEntries(keys.filter((key) => key in other).map((key) => [key, other[key]])) };
}, story);

/** The story without its woven narrative when that was made from one of the deleted stories. */
export function withoutNarrativeOf(story, deletedIds) {
  if (!story.wovenNarrative?.storyIds?.some((id) => deletedIds.has(id))) return story;
  const { wovenNarrative: _woven, ...rest } = story;
  return rest;
}

export function mergeAutobiographyStories(local, remote) {
  if (!isPlainObject(remote)) return { merged: local, changed: false };
  if (!isPlainObject(local)) return { merged: remote, changed: true };

  const { merged: tombstonesUnion } = mergeTombstones(local.deletedStories, remote.deletedStories, STORY_TOMBSTONE_OPTS);

  const byId = new Map((Array.isArray(local.stories) ? local.stories : []).map((s) => [s.id, s]));
  for (const rs of Array.isArray(remote.stories) ? remote.stories : []) {
    // A peer story without a usable id would key the map on `undefined`, so a
    // second malformed one silently overwrites the first and neither can ever be
    // tombstoned (the tombstone key would be `undefined` too). Drop them.
    if (!isPlainObject(rs) || typeof rs.id !== 'string' || rs.id === '') continue;
    const ls = byId.get(rs.id);
    if (!ls) { byId.set(rs.id, rs); continue; }
    byId.set(rs.id, compareNewerWins(storyEditStamp(rs), storyEditStamp(ls)) ? withNewerModelTexts(rs, ls) : withNewerModelTexts(ls, rs));
  }

  const { survivors, pruned: deletedStories } = settleTombstones(
    Array.from(byId.values()).map((st) => [st.id, st]), tombstonesUnion, 'id'
  );
  const deletedIds = new Set(deletedStories.map((t) => t.id));
  const stories = survivors.map(([, st]) => withoutNarrativeOf(st, deletedIds))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const localUsed = Array.isArray(local.usedPrompts) ? local.usedPrompts : [];
  const usedPrompts = [...new Set([...localUsed, ...(Array.isArray(remote.usedPrompts) ? remote.usedPrompts : [])])].sort();
  // Compare CONTENT, not just length: saveStory appends prompt ids in write
  // order, so a local list that is merely unsorted has the same length as the
  // sorted union and would never be written back — leaving two peers with the
  // same prompts emitting different JSON, different checksums, and a sync that
  // retries forever (the same convergence trap the story sort above avoids).
  let changed = usedPrompts.length !== localUsed.length || usedPrompts.some((p, i) => p !== localUsed[i]);

  if (!tombstonesEqual(deletedStories, normalizeTombstones(local.deletedStories, 'id'), 'id')) changed = true;

  // The union preserves the local story objects, so identity comparison tells
  // whether anything was added, replaced, reaped, or reordered. Comparing the
  // survivors (rather than flagging inside the union loop) keeps a remote story
  // this machine already tombstoned from forcing a no-op write every cycle.
  const localStories = Array.isArray(local.stories) ? local.stories : [];
  if (stories.length !== localStories.length || stories.some((s, i) => s !== localStories[i])) changed = true;

  return { merged: { ...local, stories, usedPrompts, deletedStories }, changed };
}

// Sanitize a peer-supplied document name down to a safe `*.md` basename so a
// malformed/buggy payload can't write outside the digital-twin dir.
export function safeMdName(name) {
  return documentFilenameSchema.safeParse(name).success ? name : null;
}

