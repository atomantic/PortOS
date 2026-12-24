/**
 * Train one embedding head, on this machine, when the operator asks for it.
 *
 *     the decision's newest corpus                      ← data/jev/corpora/ (built for Jev heads; scope-adherence is
 *                                                          rebuilt from the forge) or data/jev/decision-corpora/
 *                                                          (examples collected from comparisons, services/decisionExamples.js)
 *       ↓ one local embedding call per premise
 *     a logistic head + temperature (lib/logisticHead.js), deterministic
 *       ↓ the held-out split judged at the shipped floors, against both baselines
 *     saveCandidateEmbeddingHead()                       ← a CANDIDATE. Never adopted here.
 *
 * AN EXPLICIT ACTION ONLY. Training costs one embedding call per corpus premise,
 * so it runs from the page's button or its route, never on a schedule or at
 * boot. One run at a time; a second request for the same decision joins the
 * first, one for another decision is refused. Progress is announced on the
 * existing `jev:heads` invalidation and read from `getEmbeddingHeadTraining`;
 * a cancel stops the run between steps.
 *
 * PREMISES STAY WHERE THEY ARE. The corpus is read from the directory it was
 * built in, its vectors live only in this run's memory, and the head keeps
 * weights, counts and margins, never a premise. Embedding goes only to a provider
 * on this machine (`services/decisionEmbeddings.js`).
 *
 * The zero-shot baseline is the engine that would answer the decision here
 * without the head: Jev when it is ready, asked through its own head if one is
 * adopted, and otherwise the embeddings model's own similarity between the
 * premise and each option's hypothesis.
 */

import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { notifyJevChanged } from './jevEvents.js';
import { saveCandidateEmbeddingHead } from './embeddingHeads.js';
import { embedDecisionText, resolveDecisionEmbeddings } from './decisionEmbeddings.js';
import { planFixedCase, runWordingEval, summarizeWordingEval } from '../lib/decisionWordingEval.js';
import { DECISION_ENGINE_EMBEDDING_HEAD } from '../lib/decisionEngineSettings.js';
import {
  EMBEDDING_HEAD_MAX_PREMISE_CHARS, EMBEDDING_HEAD_SCHEMA_VERSION, embeddingHeadAdoptionBlocker, embeddingHeadCorpusProblem,
  scoreEmbeddingHead, splitCalibration,
} from '../lib/embeddingHead.js';
import { PATHS, safeJSONParse, tryReadFile } from '../lib/fileUtils.js';
import { majorityClassAccuracy } from '../lib/jevCorpus.js';
import { getJevDecision, JEV_DECISION_IDS, jevHypotheses } from '../lib/jevDecisions.js';
import { decisionCorpusDir, jevCorporaDir } from '../lib/jevPaths.js';
import { readDecisionExampleCounts } from './decisionExamples.js';
import {
  fitStandardizer, fitTemperature, LOGISTIC_HEAD_TRAINING, logisticRegressionSteps, logitsOf, standardize,
} from '../lib/logisticHead.js';
import { SCOPE_ADHERENCE_DECISION_ID } from '../lib/scopeAdherence.js';
import { cosineSimilarity } from '../lib/vectorMath.js';

const failure = (code, extra = {}) => ({ ok: false, code, ...extra });
// Steps run between two yields to the event loop while fitting.
const STEPS_PER_YIELD = 10;
// Progress is announced at most this often.
const PROGRESS_INTERVAL_MS = 500;

let run = null;

/** The run in progress, `{ decisionId, phase, done, total }`, or null. */
export const getEmbeddingHeadTraining = () => (run ? { decisionId: run.decisionId, ...run.progress } : null);

export function cancelEmbeddingHeadTraining() {
  if (!run) return { cancelled: false };
  run.controller.abort();
  return { cancelled: true };
}

function report(progress, { force = false } = {}) {
  if (!run) return;
  run.progress = progress;
  const now = Date.now();
  if (!force && now - run.announcedAt < PROGRESS_INTERVAL_MS) return;
  run.announcedAt = now;
  notifyJevChanged('heads');
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Train a candidate head for `decisionId`. Resolves `{ ok: true, decisionId, metrics, zeroShotEngine, heldOut, blocker }`
 * or `{ ok: false, code }`; a cancelled run resolves `{ ok: false, code: 'embedding-head-training-cancelled', cancelled: true }`.
 */
export function trainEmbeddingHead({ decisionId }) {
  if (run) return run.decisionId === decisionId ? run.promise : Promise.resolve(failure('embedding-head-training-busy'));
  const controller = new AbortController();
  const { signal } = controller;
  run = { decisionId, controller, progress: { phase: 'corpus', done: 0, total: 0 }, announcedAt: 0 };
  run.promise = runTraining({ decisionId, signal })
    .catch((error) => {
      if (!signal.aborted) throw error;
      return failure('embedding-head-training-cancelled', { cancelled: true });
    })
    .finally(() => { run = null; notifyJevChanged('heads'); });
  notifyJevChanged('heads');
  return run.promise;
}

const CORPUS_DIR = (decisionId) => new RegExp(`^${decisionId}-[0-9a-f]{8,64}$`);

async function readJsonl(path) {
  const content = await tryReadFile(path);
  if (content === null) return null;
  return content.split('\n').filter((line) => line.trim())
    .map((line) => safeJSONParse(line, null, { allowArray: false, logError: false }));
}

/**
 * A corpus row as `{ context, label }`, with `label` the index of its hypothesis in the decision's options today. A row
 * whose hypothesis was reworded since, or whose premise the engine would not embed whole, is left out.
 */
function toRow(raw, hypotheses) {
  if (typeof raw?.context !== 'string' || !raw.context.trim() || raw.context.length > EMBEDDING_HEAD_MAX_PREMISE_CHARS) return null;
  if (!Array.isArray(raw.options) || !Number.isInteger(raw.label)) return null;
  const label = hypotheses.indexOf(raw.options[raw.label]);
  return label === -1 ? null : { context: raw.context, options: raw.options, label };
}

/**
 * The newest corpus for the decision, by its manifest, as `{ dir, builtAt, hash, size }`, or null: one built under
 * `data/jev/corpora/` or the examples collected for it under `data/jev/decision-corpora/`. Both have the same layout.
 */
async function latestCorpus(decisionId, names) {
  const candidates = [
    ...names.filter((entry) => CORPUS_DIR(decisionId).test(entry))
      .map((name) => ({ dir: join(jevCorporaDir(), name), namedHash: name.slice(decisionId.length + 1) })),
    { dir: decisionCorpusDir(decisionId), namedHash: null },
  ];
  let latest = null;
  for (const { dir, namedHash } of candidates) {
    const manifest = safeJSONParse(await tryReadFile(join(dir, 'manifest.json')) ?? 'null', null, { allowArray: false, logError: false });
    const builtAt = Date.parse(manifest?.builtAt);
    if (!Number.isFinite(builtAt) || (latest && builtAt <= latest.builtAt)) continue;
    const hash = typeof manifest.corpusHash === 'string' && manifest.corpusHash.length >= 8 ? manifest.corpusHash : namedHash;
    if (!hash) continue;
    latest = { dir, builtAt, hash, size: (Number(manifest.trainSize) || 0) + (Number(manifest.goldSize) || 0) };
  }
  return latest;
}

/**
 * Which decisions a head can be trained for: each one with a corpus on disk (its size and when it was built), and
 * scope-adherence, whose corpus a run builds from the forge. `collected` is how many examples were collected for it
 * from comparisons. Counts and dates only.
 */
export async function listEmbeddingHeadCorpora() {
  const [names, collected] = await Promise.all([readdir(jevCorporaDir()).catch(() => []), readDecisionExampleCounts()]);
  const rows = [];
  for (const decisionId of JEV_DECISION_IDS) {
    const latest = await latestCorpus(decisionId, names);
    const buildsFromForge = decisionId === SCOPE_ADHERENCE_DECISION_ID;
    if (latest || buildsFromForge) {
      rows.push({
        decisionId, label: getJevDecision(decisionId).label, size: latest?.size ?? null,
        builtAt: latest ? new Date(latest.builtAt).toISOString() : null, buildsFromForge, collected: collected[decisionId] ?? 0,
      });
    }
  }
  return rows;
}

/** The decision's newest corpus, a built or a collected one, or a failure. */
async function readLatestCorpus(decisionId) {
  const latest = await latestCorpus(decisionId, await readdir(jevCorporaDir()).catch(() => []));
  if (!latest) return failure('embedding-head-corpus-missing');
  const [train, gold] = await Promise.all(['train.jsonl', 'gold.jsonl'].map((file) => readJsonl(join(latest.dir, file))));
  if (!train || !gold) return failure('embedding-head-corpus-missing');
  const hypotheses = jevHypotheses(decisionId);
  const rows = (list) => list.map((raw) => toRow(raw, hypotheses)).filter(Boolean);
  return { ok: true, hash: latest.hash, train: rows(train), gold: rows(gold) };
}

/** scope-adherence is the one decision PortOS builds a corpus for; it is rebuilt from the forge each run, as Jev's head training does. */
async function loadCorpus(decisionId, signal) {
  if (decisionId === SCOPE_ADHERENCE_DECISION_ID) {
    const { resolveForgeForRepo } = await import('./forgeAuth.js');
    const forge = await resolveForgeForRepo(PATHS.root);
    signal.throwIfAborted();
    const { buildScopeAdherenceCorpus } = await import('./jevCorpusBuilder.js');
    const built = await buildScopeAdherenceCorpus({ repoPath: PATHS.root, env: forge?.env || null, signal });
    if (!built.ok) return built;
  }
  return readLatestCorpus(decisionId);
}

async function embedAll(texts, resolved, signal, phase) {
  const vectors = new Map();
  for (const text of texts) {
    signal.throwIfAborted();
    if (vectors.has(text)) continue;
    const embedded = await embedDecisionText(text, resolved, { timeout: 60_000 });
    if (!embedded.ok) return null;
    vectors.set(text, embedded.vector);
    report({ phase, done: vectors.size, total: texts.length });
  }
  return vectors;
}

const argmax = (values) => values.reduce((best, value, index) => (value > values[best] ? index : best), 0);

/** The zero-shot engine's held-out accuracy and its name. */
async function zeroShotAccuracy({ decisionId, gold, vectors, resolved, signal }) {
  const hypotheses = jevHypotheses(decisionId);
  const { readDecisionEngineStatus } = await import('./decisionEngines.js');
  if ((await readDecisionEngineStatus('jev')).ready === true) {
    const [{ decide }, { getAdoptedJevHeadSlug }] = await Promise.all([import('./jev.js'), import('./jevHeads.js')]);
    const head = await getAdoptedJevHeadSlug(decisionId);
    let right = 0;
    for (const [index, row] of gold.entries()) {
      signal.throwIfAborted();
      const scored = await decide({ premise: row.context, options: hypotheses, head, minMargin: 0 });
      if (scored.ok && scored.choice === hypotheses[row.label]) right += 1;
      report({ phase: 'zero-shot', done: index + 1, total: gold.length });
    }
    return { engine: 'jev', accuracy: right / gold.length };
  }
  const options = await embedAll(hypotheses, resolved, signal, 'zero-shot');
  if (!options) return null;
  const right = gold.filter((row) => argmax(hypotheses.map((text) => cosineSimilarity(vectors.get(row.context), options.get(text)))) === row.label).length;
  return { engine: 'embedding-similarity', accuracy: right / gold.length };
}

async function fit({ features, labels, classes, signal }) {
  const steps = logisticRegressionSteps({ features, labels, classes, ...LOGISTIC_HEAD_TRAINING });
  for (let next = steps.next(); ; next = steps.next()) {
    if (next.done) return next.value;
    if (next.value % STEPS_PER_YIELD === 0) {
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
  }
}

/**
 * The held-out split judged as the wording evaluation judges a fixture: the head's probabilities at the decision's
 * shipped floors, per-option floors included. Returns the table the head stores.
 */
async function judgeHeldOut({ decisionId, gold, probabilitiesOf, model }) {
  const decision = getJevDecision(decisionId);
  const plans = gold.map((row, index) => planFixedCase(decisionId, decision, { expected: decision.options[row.label].value, premise: row.context }, index));
  const outcomes = await runWordingEval({
    plans,
    engine: DECISION_ENGINE_EMBEDDING_HEAD,
    score: async ({ premise }) => ({ ok: true, probabilities: probabilitiesOf(premise) }),
  });
  const summary = summarizeWordingEval({ engine: DECISION_ENGINE_EMBEDDING_HEAD, model, outcomes });
  const { id: _id, kind: _kind, profile: _profile, medianMs: _medianMs, options, ...totals } = summary.decisions[0];
  const tallies = Object.fromEntries(Object.entries(options).map(([value, { medianMs: _ms, ...tally }]) => [value, tally]));
  const wrong = summary.wrong.map(({ id: _wrongId, adversarial: _adversarial, ...entry }) => entry);
  return { ...totals, options: tallies, wrong };
}

async function runTraining({ decisionId, signal }) {
  const resolved = await resolveDecisionEmbeddings();
  if (!resolved.ok) return failure(resolved.code);
  const corpus = await loadCorpus(decisionId, signal);
  signal.throwIfAborted();
  if (!corpus.ok) return corpus;
  const classes = getJevDecision(decisionId).options.length;
  const problem = embeddingHeadCorpusProblem({ train: corpus.train, gold: corpus.gold, classes });
  if (problem) return failure(problem);

  const texts = [...corpus.train, ...corpus.gold].map((row) => row.context);
  const vectors = await embedAll(texts, resolved, signal, 'embedding');
  if (!vectors) return failure('embedding-head-embedding-failed');
  const dimensions = vectors.get(texts[0]).length;
  if ([...vectors.values()].some((vector) => vector.length !== dimensions)) return failure('embedding-head-embedding-failed');

  const zeroShot = await zeroShotAccuracy({ decisionId, gold: corpus.gold, vectors, resolved, signal });
  if (!zeroShot) return failure('embedding-head-embedding-failed');

  report({ phase: 'fitting', done: 0, total: 1 }, { force: true });
  const standardizer = fitStandardizer(corpus.train.map((row) => vectors.get(row.context)));
  const featuresOf = (rows) => rows.map((row) => standardize(standardizer, vectors.get(row.context)));
  const labelsOf = (rows) => rows.map((row) => row.label);
  // The temperature is fit on rows the weights did not see, then the weights are refit on every training row.
  const { fit: fitRows, calibration } = splitCalibration(corpus.train);
  let temperature = 1;
  if (calibration.length >= classes && fitRows.length) {
    const partial = await fit({ features: featuresOf(fitRows), labels: labelsOf(fitRows), classes, signal });
    temperature = fitTemperature(featuresOf(calibration).map((features) => logitsOf(partial, features)), labelsOf(calibration));
  }
  const { weights, bias } = await fit({ features: featuresOf(corpus.train), labels: labelsOf(corpus.train), classes, signal });

  const draft = {
    schemaVersion: EMBEDDING_HEAD_SCHEMA_VERSION,
    decisionId,
    options: getJevDecision(decisionId).options.map((option) => option.value),
    embedding: { provider: resolved.provider, model: resolved.model, dimensions },
    standardizer, weights, bias, temperature,
  };
  const probabilitiesOf = (premise) => scoreEmbeddingHead(draft, vectors.get(premise));
  const heldOut = await judgeHeldOut({ decisionId, gold: corpus.gold, probabilitiesOf, model: resolved.model });
  const head = {
    ...draft,
    metrics: {
      trained: heldOut.winnerOf ? heldOut.winnerRight / heldOut.winnerOf : 0,
      stockZeroShot: zeroShot.accuracy,
      majorityClass: majorityClassAccuracy(corpus.gold),
      goldSize: corpus.gold.length,
      trainSize: corpus.train.length,
    },
    zeroShotEngine: zeroShot.engine,
    heldOut,
    corpus: {
      hash: corpus.hash,
      size: corpus.train.length + corpus.gold.length,
      trainSize: corpus.train.length,
      goldSize: corpus.gold.length,
      calibrationSize: calibration.length,
    },
    training: { ...LOGISTIC_HEAD_TRAINING },
    trainedAt: new Date().toISOString(),
  };
  signal.throwIfAborted();
  const saved = await saveCandidateEmbeddingHead(decisionId, head);
  if (!saved.ok) return saved;
  console.log(`🧠 Embedding head trained for ${decisionId}: held-out ${(head.metrics.trained * 100).toFixed(1)}% vs zero-shot ${(head.metrics.stockZeroShot * 100).toFixed(1)}% (${head.zeroShotEngine}) and majority ${(head.metrics.majorityClass * 100).toFixed(1)}% on ${head.metrics.goldSize} items`);
  return { ok: true, decisionId, metrics: head.metrics, zeroShotEngine: head.zeroShotEngine, heldOut, blocker: embeddingHeadAdoptionBlocker(head) };
}
