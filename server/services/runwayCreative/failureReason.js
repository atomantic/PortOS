/**
 * Why Runway Creative refused or failed a request, read from an MCP result or task.
 *
 * Everything here is untrusted provider text: only named fields (or the prose of a reply that has none) are kept,
 * with URLs and credential shapes removed and the length capped. It is shown as data and never followed.
 */
import { scrubSecretTokens } from '../../lib/secretText.js';

const REASON_LIMIT = 300;
const REASON_KEYS = ['failure', 'failureReason', 'failureMessage', 'errorMessage', 'error', 'message', 'reason', 'detail'];
const CODE_KEYS = ['failureCode', 'errorCode', 'code'];
const MODERATION = /safety|moderat|content.?polic|policy violation|flagged|guardrail|nsfw/i;
const TECHNICAL = /\binternal\b|third.?party|timed? ?out|unavailable|overloaded|server error/i;

const clean = (value) => {
  if (typeof value !== 'string') return null;
  const text = scrubSecretTokens(value.toWellFormed())
    .replace(/\b(?:https?|s3|file|data):[^\s"'<>)\]]+/gi, '[url]')
    .replace(/\b(?:token|signature|api[_-]?key|secret|password|authorization)\s*[=:]\s*(?:bearer\s+)?[^\s,;&]+/gi, '[redacted]')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!text) return null;
  return text.length > REASON_LIMIT ? `${text.slice(0, REASON_LIMIT).toWellFormed()}…` : text;
};

const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
/** Keys are ordered most specific first, so a task's `failure` beats a wrapper's generic `message`. */
const first = (records, keys) => {
  for (const key of keys) {
    for (const record of records) {
      const text = clean(record[key]);
      if (text) return text;
    }
  }
  return null;
};

/** The reply's data record, or the prose of a reply that carries none. */
function readReply(value) {
  if (!isRecord(value)) return { data: null, prose: null };
  if (isRecord(value.structuredContent) && Object.keys(value.structuredContent).length) return { data: value.structuredContent, prose: null };
  if (!Array.isArray(value.content)) return { data: value, prose: null };
  const texts = value.content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text);
  for (const text of texts) {
    try {
      const data = JSON.parse(text);
      if (isRecord(data)) return { data, prose: null };
    } catch { /* A plain-language reply. */ }
  }
  // Identity and state lines say nothing about why it failed.
  const prose = texts.join('\n').split('\n').filter((line) => !/^\W*(?:task id|status)\b/i.test(line)).join(' ');
  return { data: null, prose };
}

/**
 * `{ kind, message, code?, category?, refund? }`, or null when Runway supplied no reason. `kind` is `moderation`,
 * `technical` or `unknown`; `message` is the one operator-facing sentence, including all of the other fields.
 */
export function runwayFailure(value) {
  const { data, prose } = readReply(value);
  const records = data ? [data, data.task, data.error, data.task?.error, data.moderation, data.task?.moderation].filter(isRecord) : [];
  const reason = first(records, REASON_KEYS) ?? clean(prose);
  const code = first(records, CODE_KEYS);
  const moderation = records.map((record) => record.moderation).find(isRecord);
  const category = first(records, ['moderationCategory', 'category']);
  const side = clean(moderation?.stage ?? moderation?.target)?.match(/input|output/i)?.[0]
    ?? code?.match(/\b(input|output)\b/i)?.[1];
  const refunded = records.some((record) => record.creditsRefunded === true || record.refunded === true);
  const refund = first(records, ['refundNote', 'refund']) ?? (refunded ? 'Credits refunded.' : null);
  if (!reason && !code && !category && !moderation) return null;
  const evidence = [code, category, reason].filter(Boolean).join(' ');
  const kind = moderation || MODERATION.test(evidence) ? 'moderation' : TECHNICAL.test(evidence) ? 'technical' : 'unknown';
  const detail = [side && `${side.toLowerCase()} check`, category, code].filter(Boolean).join(', ');
  const label = { moderation: 'Moderation refusal', technical: 'Technical failure', unknown: 'Runway said' }[kind];
  const sentence = (text) => (/[.!?…]$/.test(text) ? text : `${text}.`);
  const advice = { moderation: 'Change the prompt or references before retrying.', technical: 'Retrying may help.' }[kind];
  const message = [
    reason || detail ? sentence(`${label}: ${[reason, detail && `(${detail})`].filter(Boolean).join(' ')}`) : `${label}.`,
    refund && sentence(refund), advice,
  ].filter(Boolean).join(' ');
  return { kind, message, ...(code ? { code } : {}), ...(category ? { category } : {}), ...(refund ? { refund } : {}) };
}

/** `message`, followed by Runway's own reason when it gave one. */
export const withRunwayReason = (message, value) => {
  const failure = runwayFailure(value);
  return failure ? `${message} ${failure.message}` : message;
};
