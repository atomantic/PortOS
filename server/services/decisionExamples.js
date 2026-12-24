/**
 * Keep the labelled examples PortOS's own decision comparisons produce, one rolling corpus per decision, so an embedding head can train on any fixed decision.
 *
 * Storage: `ephemeral-file` — `data/jev/decision-corpora/<decisionId>/` holds
 * `train.jsonl`, `gold.jsonl` (the content-hash split of `lib/jevCorpus.js`) and
 * `manifest.json` (counts and a corpus hash), the layout
 * `services/embeddingHeadTraining.js` already reads. Machine-local and never
 * federated; excluded from backups because every row is a copy of text a
 * source store already keeps, and traffic refills it. The heads trained from
 * it are backed up. Absent is empty, so no seed.
 *
 * ERASURE. A row is a copy of private text, so every corpus is owner-only, and
 * removing the source removes the row: an inbox entry deleted or rewritten
 * (`removeDecisionExample`), a message or GitHub account removed (the purges).
 * Erasure runs with collection off.
 *
 * WHAT BECOMES A ROW. A comparison that was counted and has a label: the chat
 * model's answer beside a shadow or measured prefer run (`collectDecisionExamples`),
 * or an operator correction at a call site that already learns one
 * (`correctDecisionExample`). A classifier answer with no chat call has no
 * label and adds nothing, and nothing here ever takes the classifier's own
 * verdict as a label. Screening happens before any chat answer exists, so a
 * premise the abuse guard blocked never reaches this module.
 *
 * OFF THE HOT PATH. Callers start a recording after the counter write and do not
 * await it. It never rejects: a failure is logged once per decision, as a skip,
 * with the error code only. Writes are serialized per decision and each file is
 * written atomically.
 *
 * THE PREMISE STAYS HERE. Nothing in this module logs a premise or a label, and
 * the reads it exports return counts.
 */

import { join } from 'node:path';
import { notifyJevChanged } from './jevEvents.js';
import { atomicWrite, rmGuarded, safeJSONParse, tryReadFileStrict } from '../lib/fileUtils.js';
import { createKeyedFileWriteQueue } from '../lib/fileWriteQueue.js';
import { buildDecisionExample, DECISION_EXAMPLE_SOURCES, isCurrentDecisionExample, mergeDecisionExamples } from '../lib/decisionExamples.js';
import { resolveCollectExamples } from '../lib/decisionEngineSettings.js';
import { corpusHash, JEV_CORPUS_SCHEMA_VERSION, splitCorpus } from '../lib/jevCorpus.js';
import { getJevDecision, JEV_DECISION_IDS } from '../lib/jevDecisions.js';
import { decisionCorpusDir } from '../lib/jevPaths.js';

const queueWrite = createKeyedFileWriteQueue();
const inFlight = new Set();
const reported = new Set();
const MESSAGE_DECISION_IDS = Object.freeze(JEV_DECISION_IDS.filter((id) => id.startsWith('message-')));
const CORPUS_WRITE_OPTIONS = Object.freeze({ mode: 0o600, dirMode: 0o700 });

/**
 * Whether a recording may write now: the decision-classifiers feature is on and the operator has not turned
 * collection off. An unreadable settings file reads as off. Deferred imports keep the settings and feature graphs out
 * of this module's static closure.
 */
async function collecting() {
  const { isJevFeatureEnabled } = await import('./jevRouter.js');
  if (!await isJevFeatureEnabled()) return false;
  const { readSettingsStrict } = await import('./settings.js');
  const state = await readSettingsStrict();
  return !state.corrupt && resolveCollectExamples(state.settings?.decisionClassifiers);
}

const fileOf = (decisionId, name) => join(decisionCorpusDir(decisionId), name);

async function readJsonlStrict(path) {
  const read = await tryReadFileStrict(path);
  // Anything but absence is a read that cannot be trusted: rewriting from it would drop the rows it could not read.
  if (!read.ok) throw Object.assign(new Error('decision examples unreadable'), { code: 'decision-examples-unreadable' });
  if (read.value === null) return [];
  return read.value.split('\n').filter((line) => line.trim())
    .map((line) => safeJSONParse(line, null, { allowArray: false, logError: false }));
}

/** The stored rows that still ask today's question, oldest first. */
async function readRows(decisionId) {
  const [train, gold] = await Promise.all(['train.jsonl', 'gold.jsonl'].map((name) => readJsonlStrict(fileOf(decisionId, name))));
  return [...train, ...gold]
    .filter((row) => isCurrentDecisionExample(decisionId, row))
    .sort((a, b) => a.seq - b.seq);
}

async function writeRows(decisionId, rows) {
  const { train, gold } = splitCorpus(rows);
  // Strings, so `atomicWrite` writes them as they are rather than as one JSON document.
  const jsonl = (list) => list.map((row) => JSON.stringify(row)).join('\n');
  await atomicWrite(fileOf(decisionId, 'train.jsonl'), jsonl(train), CORPUS_WRITE_OPTIONS);
  await atomicWrite(fileOf(decisionId, 'gold.jsonl'), jsonl(gold), CORPUS_WRITE_OPTIONS);
  await atomicWrite(fileOf(decisionId, 'manifest.json'), {
    schemaVersion: JEV_CORPUS_SCHEMA_VERSION,
    decisionId,
    corpusHash: corpusHash(rows),
    trainSize: train.length,
    goldSize: gold.length,
    sources: Object.fromEntries(DECISION_EXAMPLE_SOURCES.map((source) => [source, rows.filter((row) => row.source === source).length])),
    builtAt: new Date().toISOString(),
  }, CORPUS_WRITE_OPTIONS);
}

/** Run one serialized change for a decision. Resolves when it is written or refused, never rejects. */
function enqueue(decisionId, work) {
  const job = queueWrite(decisionId, work)
    .then((wrote) => {
      if (wrote) notifyJevChanged('examples');
    })
    .catch((error) => {
      if (reported.has(decisionId)) return;
      reported.add(decisionId);
      console.log(`⏭️ Decision examples for ${decisionId} were not recorded: ${error?.code || error?.name || 'write failed'}`);
    });
  inFlight.add(job);
  job.finally(() => inFlight.delete(job));
  return job;
}

function applyChanges(decisionId, changes) {
  return enqueue(decisionId, async () => {
    if (!changes.length || !await collecting()) return false;
    const rows = await readRows(decisionId);
    const next = mergeDecisionExamples(rows, changes);
    const unchanged = next.length === rows.length && next.every((row, index) => row === rows[index]);
    if (unchanged) return false;
    await writeRows(decisionId, next);
    return true;
  });
}

/**
 * Keep the chat model's labels from counted comparisons. `examples` is `[{ decisionId, premise, label }]`, `premise`
 * exactly the text the engine scored and `label` an option value of the decision. A premise already kept is left as
 * it is. One write per decision. Resolves when written and never rejects; callers do not await it.
 */
export function collectDecisionExamples(examples) {
  const byDecision = new Map();
  for (const { decisionId, premise, label, accountId } of Array.isArray(examples) ? examples : []) {
    const row = buildDecisionExample({ decisionId, premise, label, source: 'chat', accountId });
    if (row) byDecision.set(decisionId, [...(byDecision.get(decisionId) || []), { row }]);
  }
  return Promise.all([...byDecision].map(([decisionId, changes]) => applyChanges(decisionId, changes))).then(() => undefined);
}

/**
 * Keep an operator's correction as the label for a premise, replacing any earlier label for it. Give `premise` when
 * the caller has the text the engine read (the row is added if it was never kept), or `key`
 * (`lib/decisionExamples.js` `decisionExampleKey`) when it kept only that (only an existing row is relabelled). Never rejects.
 */
export function correctDecisionExample({ decisionId, premise = null, key = null, label, accountId }) {
  if (premise !== null) {
    const row = buildDecisionExample({ decisionId, premise, label, source: 'operator', accountId });
    return row ? applyChanges(decisionId, [{ row, replace: true }]) : Promise.resolve();
  }
  const index = getJevDecision(decisionId)?.options.findIndex((option) => option.value === label) ?? -1;
  if (typeof key !== 'string' || !key || index === -1) return Promise.resolve();
  return applyChanges(decisionId, [{ key, label: index, source: 'operator' }]);
}

async function countOf(decisionId) {
  const read = await tryReadFileStrict(fileOf(decisionId, 'manifest.json'));
  const manifest = read.value ? safeJSONParse(read.value, null, { allowArray: false, logError: false }) : null;
  return (Number(manifest?.trainSize) || 0) + (Number(manifest?.goldSize) || 0);
}

/** Rows kept per decision that has any, as `{ [decisionId]: count }`, from the manifests. Counts only. */
export async function readDecisionExampleCounts() {
  const counts = await Promise.all(JEV_DECISION_IDS.map(countOf));
  return Object.fromEntries(JEV_DECISION_IDS.map((decisionId, index) => [decisionId, counts[index]]).filter(([, count]) => count > 0));
}

/** Delete every row kept for a decision, whether or not collection is on. Resolves `{ decisionId, deleted }`. */
export function deleteDecisionExamples(decisionId) {
  if (!getJevDecision(decisionId)) return Promise.resolve({ decisionId, deleted: 0 });
  return queueWrite(decisionId, async () => {
    const deleted = await countOf(decisionId);
    await rmGuarded(decisionCorpusDir(decisionId), { recursive: true, force: true });
    notifyJevChanged('examples');
    return { decisionId, deleted };
  });
}

/** Drop the rows `shouldErase` picks from one corpus, whether or not collection is on. Resolves how many went. */
function eraseRows(decisionId, shouldErase) {
  return queueWrite(decisionId, async () => {
    const [train, gold] = await Promise.all(['train.jsonl', 'gold.jsonl'].map((name) => readJsonlStrict(fileOf(decisionId, name))));
    const rawCount = train.length + gold.length;
    if (rawCount === 0) return 0;
    const kept = [...train, ...gold]
      .filter((row) => isCurrentDecisionExample(decisionId, row) && !shouldErase(row))
      .sort((a, b) => a.seq - b.seq);
    // Rows that no longer ask today's question go with any rewrite.
    const deleted = rawCount - kept.length;
    if (deleted === 0) return 0;
    if (kept.length === 0) {
      await rmGuarded(decisionCorpusDir(decisionId), { recursive: true, force: true });
    } else {
      await writeRows(decisionId, kept);
    }
    notifyJevChanged('examples');
    return deleted;
  });
}

async function eraseAcross(decisionIds, shouldErase) {
  const counts = await Promise.all(decisionIds.map((decisionId) => eraseRows(decisionId, shouldErase)));
  return { deleted: counts.reduce((sum, count) => sum + count, 0) };
}

/**
 * Remove the row kept for a premise whose source was deleted or rewritten. Never rejects, since the source change
 * has already happened: a failed erasure is logged with the error code only.
 */
export async function removeDecisionExample({ decisionId, premise }) {
  if (!getJevDecision(decisionId) || typeof premise !== 'string' || !premise) return { deleted: 0 };
  return eraseAcross([decisionId], (row) => row.context === premise).catch((error) => {
    console.error(`❌ A decision example for ${decisionId} was not erased: ${error?.code || error?.name || 'write failed'}`);
    return { deleted: 0 };
  });
}

/**
 * Remove rows belonging to a deleted message account from every `message-*` decision corpus. When no message accounts
 * remain (`remainingAccountCount === 0`), also remove legacy untagged rows so no plaintext message excerpts survive
 * the last account deletion.
 */
export async function purgeMessageDecisionCorpora(accountId, { remainingAccountCount } = {}) {
  if (typeof accountId !== 'string' || !accountId) return { deleted: 0 };
  const clearLegacy = remainingAccountCount === 0;
  return eraseAcross(MESSAGE_DECISION_IDS, (row) => row.accountId === accountId || (clearLegacy && !row.accountId));
}

/**
 * Remove the notification examples of every GitHub account not in `keepAccountIds`, like the notification tables
 * (`github/githubNotificationPurge.js`). With no account left, rows naming none go too.
 */
export function purgeGithubDecisionExamples(keepAccountIds) {
  const keep = new Set(keepAccountIds);
  return eraseAcross(['github-notification-sort'], (row) => (row.accountId ? !keep.has(row.accountId) : keep.size === 0));
}

/** Test seam: resolves once every recording started so far has settled. */
export const settleDecisionExamples = () => Promise.all([...inFlight]).then(() => undefined);
