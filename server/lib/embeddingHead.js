/**
 * Contract for an embedding head: a per-decision logistic head over the local embeddings model, its artifact schema, staleness and adoption gate.
 *
 * An embedding head answers one fixed decision from the vector the install's own
 * embeddings model gives its premise: a logistic regression over that vector with a
 * fitted temperature (`lib/logisticHead.js`), trained on the decision's corpus under
 * `data/jev/corpora/`. Three properties are load-bearing:
 *
 *  1. **A head is tied to the embeddings model it was trained on.** The artifact
 *     names the provider, the model and the vector length. Another model is
 *     another vector space, so a head trained on one is stale on any other and is
 *     never applied (`embeddingHeadStaleReason`). The decision's option values are
 *     stored for the same reason: a changed option list is a different question.
 *  2. **Adoption needs the Jev head gate and the guarded-option veto.** The head
 *     must strictly beat the majority class and the zero-shot engine on the
 *     held-out split (`headBeatsBaselines`), and at the decision's shipped floors,
 *     per-option floors included, it may decide no held-out item wrong toward a
 *     guarded option: an option whose own floor is wider than the decision's, as
 *     `lib/decisionWordingEval.js` defines it. The held-out table is stored with
 *     the head so the evidence is shown wherever the head is adopted or discarded.
 *  3. **A head is a derived record of private data.** It is fit on this install's
 *     own premises, so it lives under `data/jev/`, is machine-local and never
 *     federates (`sharing/jevNeverFederates.test.js`).
 *
 * Pure: no I/O. `services/embeddingHeads.js` owns the files and
 * `services/embeddingHeadTraining.js` the training run.
 */

import { z } from './schema/index.js';
import { corpusExampleKey, JEV_CORPUS_MIN_EXAMPLES, JEV_CORPUS_MIN_GOLD } from './jevCorpus.js';
import { JEV_LABELS } from './jev.js';
import { JEV_DECISION_IDS, getJevDecision } from './jevDecisions.js';
import { headAdoptionBlocker, JEV_HEAD_MAX_PARAMS, jevHeadMetricsSchema, jevHeadSlug } from './jevHead.js';
import { predictLogisticHead } from './logisticHead.js';

export const EMBEDDING_HEAD_SCHEMA_VERSION = 1;

/**
 * The longest premise the engine embeds. Embeddings models have a token context of
 * their own and some truncate silently; a longer premise passes to the next engine
 * instead, and a longer corpus row is left out of training, so the head never
 * learns from text it would not be shown whole.
 */
export const EMBEDDING_HEAD_MAX_PREMISE_CHARS = 5_000;

/** The Jev head's corpus minimum, spread over its three labels: every option of the decision needs this many rows. */
export const EMBEDDING_HEAD_MIN_PER_OPTION = Math.ceil(JEV_CORPUS_MIN_EXAMPLES / JEV_LABELS.length);

/** The zero-shot engine a head was measured against: Jev where it was ready, else the embeddings model's own similarity to each hypothesis. */
export const EMBEDDING_HEAD_ZERO_SHOT_ENGINES = Object.freeze(['jev', 'embedding-similarity']);

/** The share of the training split that fits the temperature, chosen by each row's own content hash. */
const CALIBRATION_FRACTION = 1 / 4;

const finite = () => z.number().finite();
const vector = () => z.array(finite()).min(1);
const count = () => z.number().int().min(0);

const tallySchema = z.object({
  cases: count(), winnerRight: count(), winnerOf: count(), decidedRight: count(), decidedWrong: count(),
  decidedWrongGuarded: count(), abstained: count(), notScored: count(),
}).strict();

/**
 * The held-out split judged at the decision's shipped floors, in the wording evaluation's own table shape: totals,
 * per option, and each decided-wrong item by its position in the split. Counts, option values and margins only.
 */
export const embeddingHeadHeldOutSchema = tallySchema.extend({
  options: z.record(z.string(), tallySchema),
  wrong: z.array(z.object({
    case: count(), expected: z.string(), decided: z.string(), margin: finite(), floor: finite(), guarded: z.boolean(),
  }).strict()),
}).strict();

export const embeddingHeadSchema = z.object({
  schemaVersion: z.literal(EMBEDDING_HEAD_SCHEMA_VERSION),
  decisionId: z.enum(JEV_DECISION_IDS),
  // The decision's option values, in the order the weights' rows answer them.
  options: z.array(z.string().min(1)).min(2),
  embedding: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    dimensions: z.number().int().min(1),
  }).strict(),
  standardizer: z.object({ mean: vector(), scale: z.array(z.number().positive().finite()).min(1) }).strict(),
  weights: z.array(vector()).min(2),
  bias: vector(),
  temperature: z.number().positive().finite(),
  metrics: jevHeadMetricsSchema,
  zeroShotEngine: z.enum(EMBEDDING_HEAD_ZERO_SHOT_ENGINES),
  heldOut: embeddingHeadHeldOutSchema,
  corpus: z.object({
    hash: z.string().min(8),
    size: z.number().int().min(1),
    trainSize: z.number().int().min(1),
    goldSize: z.number().int().min(1),
    calibrationSize: count(),
  }).strict(),
  training: z.object({ iterations: z.number().int().min(1), learningRate: z.number().positive(), l2: z.number().min(0) }).strict(),
  trainedAt: z.string().min(1),
}).strict();

const INVALID = Object.freeze({ ok: false, code: 'embedding-head-invalid' });

/** A head artifact, checked for shape and for weights that match its own option count and vector length. */
export function parseEmbeddingHead(raw) {
  const result = embeddingHeadSchema.safeParse(raw);
  if (!result.success) return INVALID;
  const head = result.data;
  const { dimensions } = head.embedding;
  if (head.weights.length !== head.options.length || head.bias.length !== head.options.length) return INVALID;
  if (head.weights.some((row) => row.length !== dimensions)) return INVALID;
  if (head.standardizer.mean.length !== dimensions || head.standardizer.scale.length !== dimensions) return INVALID;
  if ((dimensions + 1) * head.options.length > JEV_HEAD_MAX_PARAMS) return { ok: false, code: 'embedding-head-too-large' };
  return { ok: true, head };
}

/** The on-disk filename for a decision's adopted or candidate head, or null when the id cannot be a filename. */
export function embeddingHeadFileName(decisionId, { candidate = false } = {}) {
  const slug = jevHeadSlug(decisionId);
  return slug === null ? null : `${slug}${candidate ? '.candidate' : ''}.json`;
}

const optionValues = (decisionId) => getJevDecision(decisionId)?.options.map((option) => option.value) ?? null;

/**
 * Why a head may not be applied with this embeddings model, or null when it may: another provider or model, or a
 * decision whose options changed since training. The vector length is checked on each answer, against what came back.
 */
export function embeddingHeadStaleReason(head, { provider, model } = {}) {
  if (head.embedding.provider !== provider || head.embedding.model !== model) return 'embedding-head-model-changed';
  const values = optionValues(head.decisionId);
  if (!values || values.join('\u0000') !== head.options.join('\u0000')) return 'embedding-head-options-changed';
  return null;
}

/**
 * THE ADOPTION GATE. The reason a head may not be adopted, or null: it loses to a baseline (`headAdoptionBlocker`,
 * ties lose), or it decided a held-out item wrong toward a guarded option at the shipped floors.
 */
export function embeddingHeadAdoptionBlocker(head) {
  const blocker = headAdoptionBlocker(head?.metrics);
  if (blocker) return blocker.replace(/^jev-head-/, 'embedding-head-');
  return head.heldOut.decidedWrongGuarded > 0 ? 'embedding-head-guarded-wrong' : null;
}

/** Per-option probabilities for one premise vector, in the head's option order. */
export const scoreEmbeddingHead = (head, embedding) => predictLogisticHead(head, embedding);

/**
 * Why a corpus is too small to train on, or null: every option needs `EMBEDDING_HEAD_MIN_PER_OPTION` rows across both
 * splits and at least one in training, and the held-out split needs `JEV_CORPUS_MIN_GOLD` rows.
 */
export function embeddingHeadCorpusProblem({ train, gold, classes }) {
  const perOption = new Array(classes).fill(0);
  const inTrain = new Array(classes).fill(0);
  for (const row of train) { perOption[row.label] += 1; inTrain[row.label] += 1; }
  for (const row of gold) perOption[row.label] += 1;
  if (perOption.some((total) => total < EMBEDDING_HEAD_MIN_PER_OPTION) || inTrain.some((total) => total === 0)) return 'embedding-head-corpus-too-small';
  if (gold.length < JEV_CORPUS_MIN_GOLD) return 'embedding-head-corpus-too-small';
  return null;
}

/**
 * Split the training rows into the part the weights are fit on and the part the temperature is fit on. The bucket is
 * the row's own content hash, as `splitCorpus` assigns the held-out split, but on other bits of it.
 */
export function splitCalibration(rows) {
  const cutoff = Math.round(CALIBRATION_FRACTION * 0x10000);
  const fit = [];
  const calibration = [];
  for (const row of rows) (parseInt(corpusExampleKey(row).slice(4, 8), 16) < cutoff ? calibration : fit).push(row);
  return { fit, calibration };
}

/** Route input for a training run: one fixed decision. */
export const embeddingHeadTrainRequestSchema = z.object({
  decisionId: z.enum(JEV_DECISION_IDS),
}).strict();

/** Route input for adopting or discarding an artifact. `adopted` names the adopted head for a discard. */
export const embeddingHeadActionRequestSchema = z.object({
  decisionId: z.enum(JEV_DECISION_IDS),
  adopted: z.boolean().optional(),
}).strict();

/** Every failure the store, the trainer and the engine can report. */
export const EMBEDDING_HEAD_FAILURE_CODES = Object.freeze([
  'embedding-head-invalid',
  'embedding-head-too-large',
  'embedding-head-not-found',
  'embedding-head-unreadable',
  'embedding-head-model-changed',
  'embedding-head-options-changed',
  'embedding-head-below-zero-shot',
  'embedding-head-below-majority-class',
  'embedding-head-metrics-invalid',
  'embedding-head-guarded-wrong',
  'embedding-head-no-provider',
  'embedding-head-no-model',
  'embedding-head-provider-not-local',
  'embedding-head-not-ready',
  'embedding-head-unavailable',
  'embedding-head-premise-too-large',
  'embedding-head-corpus-missing',
  'embedding-head-corpus-too-small',
  'embedding-head-embedding-failed',
  'embedding-head-training-busy',
  'embedding-head-training-cancelled',
]);
