/**
 * Privacy Center draft erasure: removes or redacts the plaintext email drafts Privacy Center renders from vault values when a subject, vault record, case evidence or opt-out consent goes away.
 */
import { emitToOperators } from '../socketIo.js';
import { decryptValue } from '../../lib/vaultCrypto.js';
import { parseCityState } from '../../lib/cityState.js';
import { PRIVACY_SENSITIVE_TYPES } from '../../lib/privacyConstants.js';

// Lazy: most privacy suites never erase, and messageDrafts pulls file storage.
const drafts = () => import('../messageDrafts.js');
const metaOf = d => d.privacyMeta || {};

/** Decrypt vault ciphertexts to the plaintext needles the legacy scrub matches. */
export function decryptForScrub(encryptedValues) {
  return encryptedValues.map(decryptValue).filter(v => v.trim());
}

/** Expand decrypted vault rows into the values legacy draft text may contain. */
export function draftScrubNeedlesForRows(rows) {
  return rows.flatMap(row => {
    if (PRIVACY_SENSITIVE_TYPES.includes(row.type)) return [];
    const needles = decryptForScrub([row.value_enc]);
    if (row.type === 'address') {
      const { city, state } = parseCityState(needles[0]);
      if (city) needles.push(city);
      if (city && state) needles.push(`${city}, ${state}`);
    }
    return needles;
  });
}

// Case links are local metadata. Retain delivery routing only for the exact
// request recorded on a case, so edited or unrelated recipients are erased.
function optOutRecipientFor(cases) {
  const byDraft = new Map(cases.map(c => [c.evidence.draftId, c]));
  return draft => {
    const linked = byDraft.get(draft.id);
    const { caseId, subjectId } = metaOf(draft);
    if (linked && linked.id === caseId && linked.subjectId === subjectId) return linked.evidence.to;
  };
}

/** The case-recorded recipient of each of `optOutDrafts`, for callers that hold drafts rather than cases. */
export async function optOutRecipientsFor(optOutDrafts) {
  const subjectIds = [...new Set(optOutDrafts.map(d => metaOf(d).subjectId).filter(Boolean))];
  if (!subjectIds.length) return () => undefined;
  const { listOptOutDraftCases } = await import('./privacyBrokers.js');
  return optOutRecipientFor((await Promise.all(subjectIds.map(id => listOptOutDraftCases(id)))).flat());
}

export async function recoverMissingOptOutDrafts(cases, now = new Date()) {
  const candidates = cases.filter(c => c.state === 'optout_in_progress' && c.channel === 'email' && c.evidence?.draftId);
  if (!candidates.length) return cases;
  const store = await drafts();
  const draftIds = new Set((await store.listDrafts()).map(d => d.id));
  const { transitionCase } = await import('./privacyBrokers.js');
  const recovered = new Map();
  for (const c of candidates) {
    const draftId = c.evidence.draftId;
    if (draftIds.has(draftId)) continue;
    const result = await transitionCase(c.id, 'found', {
      expectedState: c.state, expectedDraftId: draftId, clearDraftId: true, reason: 'optout_draft_removed', now,
    });
    if (!result.skipped) recovered.set(c.id, { ...c, ...result });
  }
  return cases.map(c => recovered.get(c.id) ?? c);
}

async function eraseSelectedDrafts(predicate, options, legacyValues) {
  const store = await drafts();
  const result = await store.erasePrivacyDrafts(predicate, options);
  // Invalidate open Comms views after each durable change, including when
  // the subsequent scrub of drafts without provenance fails.
  if (result.deleted || result.redacted) emitToOperators('messages:changed', {});
  if (legacyValues && await store.scrubLegacyPrivacyDraftValues(legacyValues, options)) emitToOperators('messages:changed', {});
  return result;
}

export function eraseSubjectDrafts(subjectId, legacyValues = []) {
  return eraseSelectedDrafts(d => metaOf(d).subjectId === subjectId, undefined, legacyValues);
}

/** Return a subject's opt-out cases whose queued draft no longer exists to `found`. */
export async function recoverSubjectOptOutDrafts(subjectId) {
  const { listOptOutDraftCases } = await import('./privacyBrokers.js');
  return recoverMissingOptOutDrafts(await listOptOutDraftCases(subjectId));
}

export async function revokeOptOutDrafts(subjectId) {
  const { listOptOutDraftCases } = await import('./privacyBrokers.js');
  const cases = await listOptOutDraftCases(subjectId);
  await eraseSelectedDrafts(d => metaOf(d).subjectId === subjectId, {
    onlyUnsent: true, generatedBy: ['privacy-optout'], optOutRecipient: optOutRecipientFor(cases),
  });
  await recoverMissingOptOutDrafts(cases);
}

async function eraseDraftsCitingVaultRecord(vaultRecordId, { subjectId, client }, options, legacyValues) {
  if (subjectId) {
    const { listOptOutDraftCases } = await import('./privacyBrokers.js');
    const cases = await listOptOutDraftCases(subjectId, { client });
    options = { ...options, optOutRecipient: optOutRecipientFor(cases) };
  }
  return eraseSelectedDrafts(d => (metaOf(d).vaultRecordIds || []).includes(vaultRecordId), options, legacyValues);
}

export function eraseVaultRecordDrafts(vaultRecordId, legacyValues, scope = {}) {
  return eraseDraftsCitingVaultRecord(vaultRecordId, scope, undefined, legacyValues);
}

// `legacyValues` also catch drafts whose provenance omits the record, e.g. a
// listing URL built from an older address than the one the disclosure cites.
// Case recovery is the caller's job (recoverSubjectOptOutDrafts): inside a
// transaction it would wait on case rows that transaction holds.
export function eraseVaultRecordOptOutDrafts(vaultRecordId, legacyValues, scope) {
  return eraseDraftsCitingVaultRecord(vaultRecordId, scope, {
    onlyUnsent: true, generatedBy: ['privacy-optout'],
  }, legacyValues);
}

export function eraseCaseDrafts(caseId, draftId = null) {
  return eraseSelectedDrafts(d => metaOf(d).caseId === caseId || (draftId && d.id === draftId), { generatedBy: ['privacy-optout'] });
}
