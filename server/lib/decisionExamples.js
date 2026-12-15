/**
 * Rules for the labelled examples PortOS collects from its own decision comparisons: what a row is, its key, the cap, and the request schemas.
 *
 * Pure: no I/O. `services/decisionExamples.js` gates, serializes and writes.
 *
 * A row is a corpus row in the format `lib/jevCorpus.js` defines and the
 * embedding-head trainer reads: `{ context, options, label }`, with `options`
 * the decision's hypotheses in order and `label` an index into them. Additional
 * fields are PortOS's own and ignored by every reader of the format: `source`
 * (`chat`, the chat model's answer beside a comparison, or `operator`, a
 * correction), `seq`, the order rows were kept in (which is the order the cap
 * drops them in), and optional provenance such as `accountId`.
 *
 * Only fixed decisions collect. A template decision (`reply-option-choice`,
 * `ad-hoc-choice`) is asked over options its caller supplies, so a row would
 * have no fixed option set to train a head on.
 */

import { corpusExampleKey } from './jevCorpus.js';
import { EMBEDDING_HEAD_MAX_PREMISE_CHARS } from './embeddingHead.js';
import { getJevDecision, JEV_DECISION_IDS, jevHypotheses } from './jevDecisions.js';
import { z } from './schema/index.js';

/** Rows kept per decision. Past it the oldest go first. */
export const DECISION_EXAMPLES_MAX_ROWS = 2000;

export const DECISION_EXAMPLE_SOURCES = Object.freeze(['chat', 'operator']);

/**
 * The row's key: the corpus key of the premise against the decision's hypotheses today, so a reworded decision
 * starts new rows rather than relabelling old ones. Null for an unknown decision.
 */
export function decisionExampleKey(decisionId, premise) {
  const options = jevHypotheses(decisionId);
  return options && typeof premise === 'string' ? corpusExampleKey({ context: premise, options }) : null;
}

/**
 * The row for one labelled premise, or null when it cannot be one: an unknown or template decision, a label that is
 * not one of the decision's options, an empty premise, or one longer than an embedding head reads (it would be
 * left out of training, so it is not kept).
 */
export function buildDecisionExample({ decisionId, premise, label, source, accountId }) {
  const decision = getJevDecision(decisionId);
  if (!decision || !DECISION_EXAMPLE_SOURCES.includes(source)) return null;
  if (typeof premise !== 'string' || !premise.trim() || premise.length > EMBEDDING_HEAD_MAX_PREMISE_CHARS) return null;
  const index = decision.options.findIndex((option) => option.value === label);
  if (index === -1) return null;
  return {
    context: premise,
    options: jevHypotheses(decisionId),
    label: index,
    source,
    ...(typeof accountId === 'string' && accountId ? { accountId } : {}),
  };
}

/** A stored row is kept only while it still asks the decision's question as worded today. */
export function isCurrentDecisionExample(decisionId, row) {
  const options = jevHypotheses(decisionId);
  return Boolean(options) && typeof row?.context === 'string' && row.context.length > 0
    && Array.isArray(row.options) && row.options.length === options.length && row.options.every((text, index) => text === options[index])
    && Number.isInteger(row.label) && row.label >= 0 && row.label < options.length
    && DECISION_EXAMPLE_SOURCES.includes(row.source) && Number.isInteger(row.seq);
}

/**
 * Fold `changes` into `rows` (oldest first) and return the rows to keep, oldest first.
 *
 * A change is `{ row, replace }` or `{ key, label, source }`:
 * - a `row` with no `replace` is a chat label: added when its key is new, otherwise dropped, so the first label stands;
 * - a `row` with `replace` is an operator label: it replaces the row with its key, or is added;
 * - a `key` alone relabels the row with that key and adds nothing when there is none, for a caller that kept the key
 *   but not the premise.
 * An added or replaced row becomes the newest, with the next `seq`. Then the oldest rows past `max` are dropped.
 */
export function mergeDecisionExamples(rows, changes, { max = DECISION_EXAMPLES_MAX_ROWS } = {}) {
  const byKey = new Map(rows.map((row) => [corpusExampleKey(row), row]));
  let seq = rows.reduce((highest, row) => Math.max(highest, row.seq), 0);
  for (const change of changes) {
    const key = change.row ? corpusExampleKey(change.row) : change.key;
    const existing = byKey.get(key);
    if (change.row ? existing && !change.replace : !existing) continue;
    byKey.delete(key);
    seq += 1;
    const nextRow = change.row
      ? { ...(existing?.accountId && !change.row.accountId ? { accountId: existing.accountId } : {}), ...change.row, seq }
      : { ...existing, label: change.label, source: change.source, seq };
    byKey.set(key, nextRow);
  }
  const kept = [...byKey.values()];
  return kept.length > max ? kept.slice(kept.length - max) : kept;
}

/** Body of `PUT /api/local-llm/decision-classifiers/embedding-heads/examples/collect`. */
export const decisionExamplesCollectRequestSchema = z.object({
  collect: z.boolean(),
}).strict();

/** Body of `POST /api/local-llm/decision-classifiers/embedding-heads/examples/delete`. */
export const decisionExamplesDeleteRequestSchema = z.object({
  decisionId: z.enum(JEV_DECISION_IDS),
}).strict();
