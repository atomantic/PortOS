/**
 * Safety-kind classifier (#2440, #21706)
 *
 * Names what a CoS task does outside the install, independent of its success
 * rate. The kinds held for approval by default are the ones that act in public
 * as the user (ETHOS §4): a public post, an email or message from the user's
 * account, public media publication. Everything else, including releases and
 * deploys of the user's own software, is `reversible` and runs unattended.
 * Pure and deterministic.
 */

import { OUTWARD_SAFETY_KINDS, DEFAULT_ALWAYS_APPROVE_KINDS } from '../../lib/cos/cosSafetyKinds.js';

export { OUTWARD_SAFETY_KINDS, DEFAULT_ALWAYS_APPROVE_KINDS };

/** Internal work with no outward signal. Never held by this gate. */
export const REVERSIBLE_SAFETY_KIND = 'reversible';

/** The `basis` of a `reversible` answer the keyword signatures gave by matching nothing. */
export const NO_SIGNATURE_BASIS = 'no-signature';

const OUTWARD_KIND_SET = new Set(OUTWARD_SAFETY_KINDS);

/**
 * Ordered keyword signatures, first match wins, over a lowercased haystack of
 * the task-type key plus hints.
 *
 * `publish` needs a media service or media noun next to the verb: a bare
 * "publish", "release", "deploy" or "go-live" is the user's own software
 * shipping, which is not an approval point. `outbound-message` needs a send verb
 * next to the mail noun, so reading or triaging an inbox does not match.
 */
const KIND_SIGNATURES = [
  { kind: 'federation', re: /federat|peer[-\s]?sync|sync[-\s]?peer|fan[-\s]?out[-\s]?record/ },
  { kind: 'external-pr', re: /external[-\s]?pr|upstream[-\s]?pr|fork[-\s]?pr/ },
  { kind: 'outbound-message', re: /auto[-\s]?send|outbound[-\s]?(?:message|e-?mail)|\bsend(?:s|ing)?[-\s](?:an?[-\s]|the[-\s])?e-?mails?\b|\be-?mail[-\s](?:send|reply|outreach)\b/ },
  { kind: 'publish', re: /\b(?:publish|upload|release|post)(?:es|ing|s)?[-\s](?:[\w']+[-\s]){0,4}(?:to|on)[-\s](?:youtube|suno)\b|\b(?:youtube|suno)[-\s](?:publish|upload|release)|\bpublish(?:es|ing)?[-\s](?:an?[-\s]|the[-\s])?(?:video|song|track|album|music|media)s?\b|upload[-\s]and[-\s]go[-\s]?live/ },
  { kind: 'content', re: /social[-\s]?media|newsletter|\bblog\b|generate[-\s]?content/ }
];

const normalizeKind = (k) => (typeof k === 'string' ? k.trim().toLowerCase() : '');

/**
 * Classify a task's safety kind. Priority: explicit `metadata.safetyKind` /
 * `outwardFacing` → capability hints → keyword signatures → reversible default.
 *
 * `basis` names the step that answered: `explicit`, `capability`, `signature`,
 * or `NO_SIGNATURE_BASIS` when nothing was declared and no signature matched.
 *
 * @param {{ taskTypeKey?: string, metadata?: object }} [input]
 * @returns {{ kind: string, outwardFacing: boolean, basis: string, reason: string }}
 */
export function classifySafetyKind({ taskTypeKey = '', metadata = {} } = {}) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {};

  // 1) Explicit override wins.
  const explicit = normalizeKind(meta.safetyKind);
  if (explicit) {
    return {
      kind: explicit,
      outwardFacing: OUTWARD_KIND_SET.has(explicit),
      basis: 'explicit',
      reason: `explicit metadata.safetyKind=${explicit}`
    };
  }
  if (meta.outwardFacing === true) {
    return { kind: 'publish', outwardFacing: true, basis: 'explicit', reason: 'explicit metadata.outwardFacing flag' };
  }
  if (meta.outwardFacing === false) {
    return { kind: REVERSIBLE_SAFETY_KIND, outwardFacing: false, basis: 'explicit', reason: 'explicit metadata.outwardFacing=false' };
  }

  // 2) Capability hints.
  if (meta.federatesRecords === true || meta.publishesToPeers === true) {
    return { kind: 'federation', outwardFacing: true, basis: 'capability', reason: 'metadata capability: federation' };
  }
  if (meta.publishesContent === true) {
    return { kind: 'content', outwardFacing: true, basis: 'capability', reason: 'metadata capability: content publish' };
  }
  if (meta.opensExternalPr === true) {
    return { kind: 'external-pr', outwardFacing: true, basis: 'capability', reason: 'metadata capability: external PR' };
  }

  // 3) Keyword signatures.
  const haystack = [taskTypeKey, meta.analysisType, meta.selfImprovementType, meta.taskDescription]
    .filter((s) => typeof s === 'string' && s)
    .join(' ')
    .toLowerCase();
  if (haystack) {
    for (const { kind, re } of KIND_SIGNATURES) {
      if (re.test(haystack)) {
        return { kind, outwardFacing: true, basis: 'signature', reason: `signature match: ${kind}` };
      }
    }
  }

  // 4) Default: reversible.
  return { kind: REVERSIBLE_SAFETY_KIND, outwardFacing: false, basis: NO_SIGNATURE_BASIS, reason: 'no outward signal — reversible internal work' };
}

/**
 * Is this safety kind held for the user's approval? Reads
 * `config.safetyKindApproval`. `alwaysApproveKinds` is the final authority: an
 * outward kind absent from it (or with the gate disabled) is not held by this
 * gate, so tuning the list also tempers explicit classifications.
 *
 * @param {string} kind - a safety kind from classifySafetyKind()
 * @param {{ enabled?: boolean, alwaysApproveKinds?: string[] }} [config]
 * @returns {boolean}
 */
export function requiresSafetyApproval(kind, config = {}) {
  if (config?.enabled === false) return false;
  const list = Array.isArray(config?.alwaysApproveKinds)
    ? config.alwaysApproveKinds
    : DEFAULT_ALWAYS_APPROVE_KINDS;
  const target = normalizeKind(kind);
  if (!target) return false;
  return list.map(normalizeKind).includes(target);
}
