/**
 * Pinned Laya-MLX model, request validation and probability normalization.
 *
 * Entropy confidence stays distinct from entailment.
 */

import { z } from './schema/index.js';

// Runtime and weights are independently pinned. Never download during scoring.
export const LAYA_MLX = Object.freeze({
  id: 'laya-mlx',
  name: 'Laya-MLX multilingual',
  repository: 'aac6fef/laya-multilingual-mlx',
  revision: 'ba40c87fcb357f1643d04d71323af9cdc3b9e591',
  runtimeRevision: 'fc1df62828a3fedf4d8229fdac1cbd85f1cdf337',
  runtimeArchiveSha256: '3b9778b0ffd8ed99e7299f70e470ac9369a18591fd7098c698acd019742b350f',
  contextTokens: 1024,
  parameters: '322M',
});

// ── Bounds ────────────────────────────────────────────────────────────────
export const LAYA_MAX_PREMISE_CHARS = 12_000;
export const LAYA_MAX_INSTRUCTIONS_CHARS = 1_000;
export const LAYA_MAX_OPTION_CHARS = 200;
export const LAYA_MAX_OPTIONS = 12;
// One round trip may carry several questions about the same premise.
export const LAYA_MAX_QUESTIONS = 8;
export const LAYA_DEFAULT_MIN_MARGIN = 0.15;
// Measured on the pinned checkpoint: about 2 s to load, about 2 s for the first
// inference and under 10 ms warm. These bound a wedged process, not a slow one.
export const LAYA_START_TIMEOUT_MS = 2 * 60 * 1000;
export const LAYA_REQUEST_TIMEOUT_MS = 30_000;
export const LAYA_IDLE_UNLOAD_MS = 10 * 60 * 1000;
// Requests waiting behind the one in flight. A caller scores items in sequence,
// so a deeper queue means a runaway loop rather than real work.
export const LAYA_MAX_QUEUED_REQUESTS = 128;
// A reply is at most LAYA_MAX_QUESTIONS answers of LAYA_MAX_OPTIONS short labels.
export const LAYA_MAX_REPLY_CHARS = 64_000;

const layaInstructions = z.string().trim().min(1).max(LAYA_MAX_INSTRUCTIONS_CHARS);
const layaOptions = z.array(z.string().trim().min(1).max(LAYA_MAX_OPTION_CHARS)).min(2).max(LAYA_MAX_OPTIONS)
  .refine(values => new Set(values).size === values.length, 'Options must be unique');
const layaPremise = z.string().trim().min(1).max(LAYA_MAX_PREMISE_CHARS);

export const layaScoreRequestSchema = z.object({
  premise: layaPremise,
  instructions: layaInstructions,
  options: layaOptions,
  minMargin: z.number().min(0).max(1).default(LAYA_DEFAULT_MIN_MARGIN),
}).strict();

/** One premise and the questions asked about it, answered together by one worker round trip. */
export const layaQuestionsRequestSchema = z.object({
  premise: layaPremise,
  questions: z.array(z.object({
    id: z.string().min(1).max(64),
    instructions: layaInstructions,
    options: layaOptions,
    minMargin: z.number().min(0).max(1).default(LAYA_DEFAULT_MIN_MARGIN),
  }).strict()).min(1).max(LAYA_MAX_QUESTIONS)
    .refine(values => new Set(values.map(value => value.id)).size === values.length, 'Question ids must be unique'),
}).strict();

// Laya's entropy-based confidence is NOT Jev's entailment probability. Preserve
// its meaning and independently compute an uncalibrated winner/runner-up margin.
export function normalizeLayaAnswer(answer, options, minMargin) {
  const probabilities = answer?.probabilities;
  if (answer?.type !== 'choice' || !probabilities || typeof probabilities !== 'object'
    || Object.keys(probabilities).length !== options.length
    || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) return null;
  const scores = options.map(option => ({ option, probability: Object.hasOwn(probabilities, option) ? probabilities[option] : null }));
  if (scores.some(row => !Number.isFinite(row.probability) || row.probability < 0 || row.probability > 1)) return null;
  if (Math.abs(scores.reduce((sum, row) => sum + row.probability, 0) - 1) > 0.002) return null;
  const ranked = [...scores].sort((a, b) => b.probability - a.probability);
  if (answer.choice !== ranked[0].option) return null;
  const margin = ranked[0].probability - ranked[1].probability;
  const abstained = margin <= 0 || margin < minMargin;
  return { ok: true, classifier: LAYA_MLX.id, choice: abstained ? null : answer.choice,
    abstained, margin, entropyConfidence: answer.confidence, scores };
}
