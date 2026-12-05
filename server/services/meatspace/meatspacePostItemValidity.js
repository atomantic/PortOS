/**
 * The decision classifier beside the POST drill semantic validator: measured on a sample in shadow, answering decided items in prefer.
 *
 * The premises are the operator's own drill answers (`source: null`), so the
 * shared own-text rung asks them: no source policy, no Prompt Guard screen.
 * A verdict changes the operator's own cognitive-tracking score, and both
 * directions of a mistake cost the same, so the decision has one floor and an
 * abstention or a fault always goes to the chat call that scores the drill
 * today. Nothing here logs, stores or counts an item: the counters hold the
 * decision id, the engine and integers.
 *
 * Shadow (the default): the chat call scores every item, and afterwards a
 * deterministic sample of at most `POST_ITEM_SHADOW_SAMPLE` items is scored as
 * a measurement the drill never waits for. A submission can carry 200 items,
 * and Jev takes about 0.3 seconds for each, so measuring all of them
 * would hold the engine for over a minute after every drill.
 *
 * Prefer: the first `POST_ITEM_PREFER_LIMIT` items are asked before the chat
 * call, one after another, and a decided item skips it. The decision is
 * `accurate`, so only Jev can answer; at its measured 0.28 s median the limit
 * bounds what a submission waits for at about ten seconds. The first fault
 * stops the asking. Everything not decided goes to the one chat call.
 */

import { askOwnTextDecision, measureOwnTextDecisions, resolveOwnTextMode } from '../ownTextDecisions.js';

export const POST_ITEM_VALIDITY_DECISION_ID = 'post-item-validity';

/** Items one shadow submission measures. */
export const POST_ITEM_SHADOW_SAMPLE = 16;

/** Items one prefer submission asks the classifier before the chat call. */
export const POST_ITEM_PREFER_LIMIT = 32;

const optionValue = (valid) => (valid ? 'valid' : 'invalid');

// A label and its plural: "Animals", " animal " and "ANIMALS" read alike.
function labelForms(text) {
  const folded = String(text ?? '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
  return [folded, folded.replace(/s$/, ''), folded.replace(/es$/, '')].filter(Boolean);
}

/**
 * Whether a verbal-fluency answer is its category's own name, up to case,
 * spacing and a trailing plural `s` or `es` on either side. The chat prompt
 * already rejects a category label, and Jev reads one as a member of its
 * category, so such an answer is never asked of the classifier. False when
 * there is no category (a compound drill).
 */
export function isCategoryLabelAnswer(item, category) {
  if (typeof category !== 'string' || !category.trim()) return false;
  const answer = labelForms(item);
  return labelForms(category).some((form) => answer.includes(form));
}

/** `count` of `indices` spread evenly over them, the same ones for the same submission. */
function sampleOf(indices, count) {
  const size = Math.min(indices.length, count);
  return Array.from({ length: size }, (_, step) => indices[Math.floor((step * indices.length) / size)]);
}

const askable = (premises) => premises.flatMap((premise, index) => (premise === null ? [] : [index]));

/**
 * Ask the classifier about a submission's semantic items before the chat call.
 * `premises[index]` is an item's premise, or null for an item the classifier
 * is never asked about (it stays with the chat call).
 *
 * Resolves `{ mode, verdicts, acting }`: `verdicts` maps an item's index to
 * true or false for each item the classifier decided, and `acting` holds
 * `{ index, outcome }` for every item asked, in order. Outside prefer nothing
 * is asked and both are empty, so the caller's chat call is exactly today's.
 */
export async function classifyPostItems(premises) {
  const mode = await resolveOwnTextMode(POST_ITEM_VALIDITY_DECISION_ID);
  const verdicts = new Map();
  const acting = [];
  if (mode !== 'prefer') return { mode, verdicts, acting };
  for (const index of askable(premises).slice(0, POST_ITEM_PREFER_LIMIT)) {
    const outcome = await askOwnTextDecision({ decisionId: POST_ITEM_VALIDITY_DECISION_ID, premise: premises[index] });
    if (outcome.ok && outcome.kind === 'decided') verdicts.set(index, outcome.value === 'valid');
    acting.push({ index, outcome });
    // A fault, or an engine that may not answer, would repeat for every item: the rest go to chat.
    if (!outcome.ok) break;
  }
  return { mode, verdicts, acting };
}

/**
 * Count one submission once the chat call has answered. `chatValid[index]` is
 * the chat verdict, or undefined for an item the classifier decided. In prefer
 * the items asked are counted as they were answered. In shadow, and in prefer
 * when the only ready engine may not answer this decision, a sample of the
 * askable items is scored and compared. Resolves when counted and never
 * rejects, so the caller does not wait for it.
 */
export function measurePostItems({ mode, premises, acting, chatValid }) {
  if (mode === 'disabled') return Promise.resolve([]);
  const chatValue = (index) => (typeof chatValid[index] === 'boolean' ? optionValue(chatValid[index]) : null);
  const entries = mode === 'prefer' && !acting.at(-1)?.outcome.measurable
    ? acting.map(({ index, outcome }) => ({ premise: premises[index], acting: outcome, chatValue: chatValue(index) }))
    : sampleOf(askable(premises), POST_ITEM_SHADOW_SAMPLE).map((index) => ({ premise: premises[index], chatValue: chatValue(index) }));
  return measureOwnTextDecisions({ decisionId: POST_ITEM_VALIDITY_DECISION_ID, entries });
}
