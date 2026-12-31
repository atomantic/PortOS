/** Resolve bounded, advisory issue model and effort hints for verified claim dispatch. */
import { normalizeDispatchModel, normalizeDispatchEffort, forgeLabelName, DISPATCH_BODY_OPEN, DISPATCH_BODY_CLOSE } from './dispatchLabels.js';
import { PREFETCHED_ISSUE_CONTEXT_MAX_CHARS } from './cos/issueContext.js';

const NO_HINT = Object.freeze({ model: null, effort: null });
const BODY_LIMIT = PREFETCHED_ISSUE_CONTEXT_MAX_CHARS.body;

/** A single complete final advisory block. Ignore arbitrary prose, quoted
 * examples, category labels, commands, and exact provider/model ids. */
export function dispatchHintFromIssueBody(body) {
  if (typeof body !== 'string' || body.length > BODY_LIMIT) return NO_HINT;
  const normalized = body.replaceAll('\r\n', '\n').trimEnd();
  if (normalized.split('portos-dispatch:').length !== 3) return NO_HINT;
  const lines = normalized.split('\n');
  if (lines.at(-1) !== DISPATCH_BODY_CLOSE) return NO_HINT;
  const start = lines.lastIndexOf(DISPATCH_BODY_OPEN);
  if (start < 0 || lines.length - start < 3 || lines.length - start > 4) return NO_HINT;
  let fence = null;
  for (const line of lines.slice(0, start)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!marker) continue;
    if (!fence) fence = marker[1];
    else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
  }
  if (fence) return NO_HINT;
  const result = { ...NO_HINT };
  for (const line of lines.slice(start + 1, -1)) {
    const match = /^(model|effort):([a-z]+)$/.exec(line);
    if (!match || result[match[1]] !== null) return NO_HINT;
    const [, axis, value] = match;
    const valid = axis === 'model' ? normalizeDispatchModel(value) : normalizeDispatchEffort(value);
    if (!valid) return NO_HINT;
    result[axis] = valid;
  }
  return result;
}

/** Real labels win independently. A conflicting label axis uses the default,
 * never a body suggestion. Infer only clear claim-specific signals from
 * bounded content; uncertain work retains the configured provider default. */
export function issueDispatchHints({ labels, title, body } = {}) {
  const axes = { model: new Set(), effort: new Set() };
  for (const label of Array.isArray(labels) ? labels : []) {
    const name = typeof label === 'string' ? label : label?.name;
    const match = /^(model|effort):([a-z]+)$/.exec(typeof name === 'string' ? forgeLabelName(name) : '');
    if (!match) continue;
    const [, axis, value] = match;
    const valid = axis === 'model' ? normalizeDispatchModel(value) : normalizeDispatchEffort(value);
    if (valid) axes[axis].add(valid);
  }
  const suggested = dispatchHintFromIssueBody(body);
  const boundedTitle = typeof title === 'string' ? title.slice(0, PREFETCHED_ISSUE_CONTEXT_MAX_CHARS.title) : '';
  const evidence = boundedTitle + '\n' + (typeof body === 'string' && body.length <= BODY_LIMIT ? body.split(DISPATCH_BODY_OPEN)[0] : '');
  const complex = /\b(?:race condition|deadlock|concurrency|schema migration|architectural redesign|transactional consistency|memory corruption|cross-version compatibility)\b/i.test(evidence);
  const precise = /\b(?:data loss|authorization boundary|authentication bypass|privilege escalation|race condition|deadlock|cryptograph(?:y|ic)|memory corruption)\b/i.test(evidence);
  const mechanical = /^(?:(?:fix|correct)\s+(?:a\s+)?(?:typo|spelling)|(?:rename|reword)\s+(?:a\s+|the\s+)?(?:button|label|heading)|update\s+(?:the\s+)?(?:help text|wording|copy))\b/i.test(boundedTitle);
  const inferred = { model: complex ? 'heavy' : mechanical ? 'light' : null, effort: precise ? 'high' : mechanical && !complex ? 'low' : null };
  const choose = axis => axes[axis].size === 1 ? [...axes[axis]][0] : axes[axis].size > 1 ? null : suggested[axis] || inferred[axis];
  return { model: choose('model'), effort: choose('effort') };
}

/** Apply only validated tier/effort requests, never provider ids or policies.
 * Operator and schedule pins take precedence over issue recommendations. */
export function applyIssueDispatchHints(metadata, hints, explicit = {}) {
  const model = normalizeDispatchModel(hints?.model);
  const effort = normalizeDispatchEffort(hints?.effort);
  if (!metadata.model && explicit.model === undefined && model) metadata.model = model;
  if (!metadata.effort && explicit.effort === undefined && effort) metadata.effort = effort;
}
