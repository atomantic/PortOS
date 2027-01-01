/**
 * Messages drafts: create, edit, approve and send drafts with a send-attempt audit trail.
 *
 * Storage: `file-primary` — `data/messages/drafts.json`, machine-local, never
 * federated; covered by the existing backup. Send-attempt history is capped at 20
 * per draft; startup marks abandoned sends `delivery_unknown` without contacting a
 * provider, and such a draft stays locked until the operator records the outcome.
 */
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from '../lib/schema/index.js';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { atomicWrite, ensureDir, PATHS, readJSONFileStrict } from '../lib/fileUtils.js';
import { ServerError } from '../lib/errorHandler.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { escapeRegExp } from '../lib/textUtils.js';
import { scheduledSendState } from '../lib/messages/scheduledSend.js';
import { emitToOperators } from './socketIo.js';

const DRAFTS_FILE = join(PATHS.messages, 'drafts.json');
const MISSING_STORE = Symbol('missing drafts');
// Older drafts lack send audit fields. Keep their extra fields unchanged while
// rejecting records that recovery or reconciliation cannot safely operate on.
const draftStoreSchema = z.array(z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  privacyErased: z.literal(true).optional(),
  approvedChatId: z.string().min(1).optional(),
  sendAt: z.string().datetime().optional(),
  sendAttemptId: z.string().min(1).nullish(),
  sendAttempts: z.array(z.object({ id: z.string().min(1) }).passthrough()).nullish()
}).passthrough().refine(draft => draft.status !== 'delivery_unknown'
  || (draft.sendAttemptId && draft.sendAttempts?.some(attempt => attempt.id === draft.sendAttemptId))));

// Serialize every read-modify-write of drafts.json onto a single tail so two
// concurrent createDraft/updateDraft/delete calls can't read the same snapshot and
// have one atomic rename clobber the other's just-persisted draft. This matters
// now that Tribe outreach (#2158) permits several draft generations in flight at
// once — each finishing LLM call lands its own createDraft.
const queueWrite = createFileWriteQueue();
const activeAttempts = new Map();
const MAX_SEND_ATTEMPTS = 20;

// Called only under queueWrite. A persisted send with no live dispatcher is
// ambiguous even if it never reached the transport. Never retry it at boot.
// `ensure: false` (erasure helpers) never creates the messages dir: with no
// store there is nothing to erase, and a read must not write into data/.
async function loadDrafts({ ensure = true } = {}) {
  if (ensure) await ensureDir(PATHS.messages);
  const { ok, value } = await readJSONFileStrict(DRAFTS_FILE, MISSING_STORE, { logError: false });
  if (ok && value === MISSING_STORE) return [];
  const parsed = ok && draftStoreSchema.safeParse(value);
  if (!parsed?.success) {
    throw new ServerError('Message drafts storage is unavailable or invalid; original data preserved', {
      status: 503, code: 'MESSAGE_DRAFTS_UNAVAILABLE'
    });
  }
  // Validate without projecting the records: future/legacy audit fields survive.
  const drafts = value;
  let recovered = false;
  for (const draft of drafts) {
    if (draft.status !== 'sending' || activeAttempts.has(draft.id)) continue;
    const now = new Date().toISOString();
    draft.sendAttemptId ||= uuidv4();
    draft.sendAttempts = (draft.sendAttempts || []).slice(-MAX_SEND_ATTEMPTS);
    let attempt = draft.sendAttempts.find(a => a.id === draft.sendAttemptId);
    if (!attempt) {
      attempt = { id: draft.sendAttemptId, startedAt: draft.updatedAt || null };
      draft.sendAttempts = [...draft.sendAttempts, attempt].slice(-MAX_SEND_ATTEMPTS);
    }
    attempt.outcome = 'delivery_unknown';
    attempt.interruptedAt = now;
    draft.status = 'delivery_unknown';
    draft.updatedAt = now;
    recovered = true;
  }
  if (recovered) await saveDrafts(drafts);
  return drafts;
}

let onDraftsSaved = null;

/** Scheduled-send timers follow every write of the store, so no change to a draft has to remember them. */
export function watchDraftSaves(listener) {
  onDraftsSaved = listener;
}

async function saveDrafts(drafts) {
  await atomicWrite(DRAFTS_FILE, drafts, { mode: 0o600, dirMode: 0o700 });
  try {
    onDraftsSaved?.(drafts);
  } catch (error) {
    // The draft is saved. A start of PortOS arms its timer from the store.
    console.error(`❌ Scheduled send timers could not follow a draft change: ${error.message}`);
  }
}

// Boot and request-time recovery share the same queue and active-attempt guard.
export async function initializeMessageDrafts() {
  await queueWrite(loadDrafts);
}

// A restored drafts.json does not know a send that runs now, so its message could be sent twice.
export function assertNoDraftIsSending() {
  if (activeAttempts.size === 0) return;
  throw new ServerError('Wait for in-flight message draft sends to finish before restoring message drafts.', {
    status: 409,
    code: 'MESSAGE_DRAFTS_RESTORE_BUSY',
  });
}

export async function listDrafts(filters = {}) {
  let drafts = await queueWrite(loadDrafts);
  if (filters.accountId) drafts = drafts.filter(d => d.accountId === filters.accountId);
  if (filters.status) {
    // `status` accepts a single value or an array (OR filter), so callers like
    // the review-queue aggregator can push a multi-status query down to the
    // data layer instead of loading every draft and filtering in memory.
    // An explicit empty array means "match no status" → returns nothing,
    // rather than collapsing back to "no filter".
    const wanted = Array.isArray(filters.status) ? filters.status : [filters.status];
    drafts = drafts.filter(d => wanted.includes(d.status));
  }
  return drafts.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export async function getDraft(id) {
  const drafts = await queueWrite(loadDrafts);
  return drafts.find(d => d.id === id) || null;
}

export async function createDraft(data) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = {
      id: uuidv4(),
      accountId: data.accountId,
      replyToMessageId: data.replyToMessageId || null,
      threadId: data.threadId || null,
      // Stable per-conversation key + the inbound timestamp it answers, for
      // provenance-scoped dedup (Tribe outreach, #2158) — null for ordinary drafts.
      conversationKey: data.conversationKey || null,
      lastInboundAt: data.lastInboundAt || null,
      to: data.to || [],
      cc: data.cc || [],
      subject: data.subject || '',
      body: data.body || '',
      status: 'draft',
      sendAttemptId: null,
      sendAttempts: [],
      generatedBy: data.generatedBy || 'manual',
      // Non-PII provenance ids so Privacy Center erasure can find this draft later.
      ...(data.privacyMeta ? { privacyMeta: data.privacyMeta } : {}),
      sendVia: data.sendVia || 'api',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    drafts.push(draft);
    await saveDrafts(drafts);
    console.log(`📝 Message draft created: ${draft.id} via ${draft.sendVia}`);
    return draft;
  });
}

export async function updateDraft(id, updates, validateEdit) {
  return writeDraftUpdate(id, updates, { validateEdit });
}

async function writeDraftUpdate(id, updates, { validateEdit, verifyDestination } = {}) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = drafts.find(d => d.id === id);
    if (!draft) return null;
    if (draft.privacyErased || ['sending', 'delivery_unknown', 'sent'].includes(draft.status)
      || ['sending', 'delivery_unknown', 'sent', 'failed', 'erased'].includes(updates.status)) {
      throw new ServerError('Draft cannot be edited in its current send state', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
    }
    await validateEdit?.(draft);
    if (updates.status === 'approved') {
      const chatId = await verifyDestination?.(draft);
      if (draft.sendVia === 'bridge' && !chatId) {
        throw new ServerError('Open the draft and approve its destination chat.', {
          status: 409, code: 'BRIDGE_DESTINATION_NOT_APPROVED'
        });
      }
      if (chatId) draft.approvedChatId = chatId;
    }
    // Approval is send intent for the content the approver saw (#13055): an
    // edit to who or what gets sent drops it unless the same update re-approves.
    const contentChanged = ['to', 'cc', 'subject', 'body']
      .some((key) => updates[key] !== undefined && !isDeepStrictEqual(updates[key], draft[key]));
    const allowed = ['to', 'cc', 'subject', 'body', 'status'];
    for (const key of allowed) {
      if (updates[key] !== undefined) draft[key] = updates[key];
    }
    if (contentChanged && draft.status === 'approved' && updates.status !== 'approved') draft.status = 'draft';
    if (draft.status !== 'approved') delete draft.approvedChatId;
    // A send time belongs to one approval of one content, so a new approval needs a new time.
    if (contentChanged || updates.status !== undefined) delete draft.sendAt;
    draft.updatedAt = new Date().toISOString();
    await saveDrafts(drafts);
    return draft;
  });
}

const optOutSources = z.object({ subjectId: z.uuid(), vaultRecordIds: z.array(z.uuid()) });
const optOutMeta = draft => draft?.generatedBy === 'privacy-optout' ? draft.privacyMeta : undefined;
const staleOptOut = () => new ServerError(
  'A vault record is no longer eligible for scans. Delete this draft and regenerate the request in Privacy Center.',
  { status: 409, code: 'OPT_OUT_REGENERATION_REQUIRED' }
);

// Match vault revocation's lock order: lock all cited rows before joining the
// draft write queue. The transaction must finish before dispatch can begin.
// `scheduledFor` marks a claim made by the timer of that send time.
export async function claimDraftForSend(id, validateClaim, snapshot, scheduledFor) {
  const draft = snapshot ?? await getDraft(id);
  const meta = optOutMeta(draft);
  const claim = () => claimApprovedDraft(id, validateClaim, meta, scheduledFor);
  if (draft?.generatedBy !== 'privacy-optout') return claim();
  // Fail closed: an opt-out without parseable sources cannot prove consent.
  const parsed = optOutSources.safeParse(meta);
  if (!parsed.success) throw staleOptOut();
  const { subjectId, vaultRecordIds } = parsed.data;

  // Subject queue first so revokeConsent()/deleteSubject() cannot interleave
  // between the consent check and the claim; then Postgres; then queueWrite.
  const { withSubjectConsent } = await import('./privacy/privacySubjects.js');
  return withSubjectConsent(subjectId, { scope: 'broker_optout', action: 'send opt-out email' }, async () => {
    if (!vaultRecordIds.length) return claim();
    const { withTransaction } = await import('../lib/db.js');
    let claimed;
    try {
      return await withTransaction(async client => {
        const { rowCount } = await client.query(
          `SELECT id FROM privacy_vault_records
           WHERE subject_id = $1 AND id = ANY($2::uuid[]) AND use_for_scans
           ORDER BY id FOR SHARE`,
          [subjectId, vaultRecordIds]
        );
        if (rowCount !== vaultRecordIds.length) throw staleOptOut();
        claimed = await claim();
        return claimed;
      });
    } catch (error) {
      // A commit failure after the file write leaves no dispatcher to release it.
      if (claimed) releaseDraftSend(id, claimed.sendAttemptId);
      throw error;
    }
  });
}

function claimApprovedDraft(id, validateClaim, meta, scheduledFor) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = drafts.find(d => d.id === id);
    if (!draft) throw new ServerError('Draft not found', { status: 404, code: 'DRAFT_NOT_FOUND' });
    if (draft.privacyErased || draft.status !== 'approved') {
      throw new ServerError('Draft must be approved and not already sending or sent', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
    }
    if (!isDeepStrictEqual(optOutMeta(draft), meta)) throw staleOptOut();
    // The checks before a claim can take minutes, in which the user can move or cancel the send.
    if (scheduledFor && (draft.sendAt !== scheduledFor || scheduledSendState(scheduledFor) !== 'due')) {
      throw new ServerError('The send time of this draft changed or passed', { status: 409, code: 'DRAFT_SCHEDULE_CHANGED' });
    }
    validateClaim?.(draft);
    // Keep uncertain delivery blocked after a crash; never silently retry it.
    draft.status = 'sending';
    delete draft.sendAt;
    draft.updatedAt = new Date().toISOString();
    draft.sendAttemptId = uuidv4();
    draft.sendAttempts = [...(draft.sendAttempts || []), {
      id: draft.sendAttemptId, startedAt: draft.updatedAt, outcome: 'sending', ...(scheduledFor && { scheduledFor })
    }].slice(-MAX_SEND_ATTEMPTS);
    await saveDrafts(drafts);
    activeAttempts.set(id, draft.sendAttemptId);
    return draft;
  });
}

// `outcome` is true (delivered), false (definitely not delivered, may be re-approved)
// or 'delivery_unknown' (the transport cannot say — same state a crash leaves, and
// it likewise needs a human to check the mailbox before the draft can move again).
export async function finishDraftSend(id, attemptId, outcome) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = drafts.find(d => d.id === id);
    if (!draft) return null;
    if (draft.status !== 'sending' || draft.sendAttemptId !== attemptId || activeAttempts.get(id) !== attemptId) {
      throw new ServerError('Draft is not sending', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
    }
    const deliveryStatus = outcome === 'delivery_unknown' ? 'delivery_unknown' : outcome === true ? 'sent' : 'failed';
    draft.status = draft.privacyErased && deliveryStatus === 'failed' ? 'erased' : deliveryStatus;
    draft.updatedAt = new Date().toISOString();
    const attempt = draft.sendAttempts.find(a => a.id === attemptId);
    attempt.outcome = deliveryStatus;
    attempt.finishedAt = draft.updatedAt;
    await saveDrafts(drafts);
    return draft;
  });
}

// Only the dispatcher releases its own lease, after all transport I/O settles.
// A failed terminal write remains sending on disk and is recovered on next read.
export function releaseDraftSend(id, attemptId) {
  if (activeAttempts.get(id) === attemptId) activeAttempts.delete(id);
}

export async function reconcileDraftSend(id, { attemptId, outcome }) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = drafts.find(d => d.id === id);
    if (!draft) throw new ServerError('Draft not found', { status: 404, code: 'DRAFT_NOT_FOUND' });
    if (activeAttempts.has(id) || draft.status !== 'delivery_unknown' || draft.sendAttemptId !== attemptId) {
      throw new ServerError('Draft delivery cannot be reconciled in its current state', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
    }
    if (!['sent', 'not_sent'].includes(outcome)) {
      throw new ServerError('Confirm sent or not sent after checking your mailbox', { status: 400 });
    }
    const now = new Date().toISOString();
    const attempt = draft.sendAttempts.find(a => a.id === attemptId);
    attempt.reconciliation = outcome;
    attempt.reconciledAt = now;
    draft.status = outcome === 'sent' ? 'sent' : draft.privacyErased ? 'erased' : 'draft';
    draft.updatedAt = now;
    await saveDrafts(drafts);
    return draft;
  });
}

export async function approveDraft(id, verifyDestination) {
  return writeDraftUpdate(id, { status: 'approved' }, { verifyDestination });
}

/** Store the time the operator chose for one approved draft. `sendAt` is an ISO instant. */
export async function scheduleDraftSend(id, sendAt) {
  if (!onDraftsSaved) {
    throw new ServerError('Scheduled sends are not running. Restart PortOS, then choose the time again.', {
      status: 503, code: 'SCHEDULED_SENDS_UNAVAILABLE'
    });
  }
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = drafts.find(d => d.id === id);
    if (!draft) throw new ServerError('Draft not found', { status: 404, code: 'DRAFT_NOT_FOUND' });
    if (draft.privacyErased || draft.status !== 'approved') {
      throw new ServerError('Approve the draft before you choose a send time', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
    }
    if (scheduledSendState(sendAt) !== 'waiting') {
      throw new ServerError('Choose a send time in the future', { status: 400, code: 'SEND_TIME_PASSED' });
    }
    draft.sendAt = sendAt;
    draft.updatedAt = new Date().toISOString();
    await saveDrafts(drafts);
    return draft;
  });
}

export async function cancelDraftSend(id) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = drafts.find(d => d.id === id);
    if (!draft) throw new ServerError('Draft not found', { status: 404, code: 'DRAFT_NOT_FOUND' });
    // The timer can win the race. Reporting a cancel then would hide that the message leaves.
    if (draft.status !== 'approved' || !draft.sendAt) {
      throw new ServerError('This draft has no send time to cancel. Check its current status.', { status: 409, code: 'DRAFT_NOT_SCHEDULED' });
    }
    delete draft.sendAt;
    draft.updatedAt = new Date().toISOString();
    await saveDrafts(drafts);
    return draft;
  });
}

/**
 * End a scheduled send that did not succeed, so it is never tried again. Resolves 'not_started' (the draft
 * stays approved, without a time), the outcome of the attempt this time started, or null when the
 * user changed, sent or deleted the draft first.
 */
export async function settleScheduledSend(id, sendAt) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const draft = drafts.find(d => d.id === id);
    if (draft?.status === 'approved' && draft.sendAt === sendAt) {
      delete draft.sendAt;
      draft.updatedAt = new Date().toISOString();
      await saveDrafts(drafts);
      return 'not_started';
    }
    const attempt = draft?.sendAttempts?.find(a => a.id === draft.sendAttemptId);
    return attempt?.scheduledFor === sendAt ? attempt.outcome : null;
  });
}

// Privacy Center reads a missing opt-out draft as never sent: it reopens the
// case and drafts the same request again (recoverMissingOptOutDrafts).
const isRetainedOptOut = d => d.status === 'sent' && d.generatedBy === 'privacy-optout';

export async function deleteDraftsByAccountId(accountId) {
  // Recipients stay editable in Comms, so only the address the case records is
  // kept. Read outside the queue: a failed lookup leaves every draft in place.
  const optOuts = (await queueWrite(loadDrafts)).filter(d => d.accountId === accountId
    && d.generatedBy === 'privacy-optout' && !d.privacyErased);
  const optOutRecipient = optOuts.length
    ? await (await import('./privacy/privacyDraftErasure.js')).optOutRecipientsFor(optOuts)
    : undefined;
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    if (drafts.some(d => d.accountId === accountId && ['sending', 'delivery_unknown'].includes(d.status))) {
      throw new ServerError('Account has a draft sending or awaiting delivery reconciliation', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
    }
    // A sent opt-out draft is the only record of the send, so it outlives the
    // account, stripped to what stops Privacy Center from repeating the request.
    const remaining = drafts.flatMap(d => {
      if (d.accountId !== accountId) return [d];
      if (!isRetainedOptOut(d)) return [];
      return [d.privacyErased ? d : erasedPrivacyDraft(d, optOutRecipient?.(d))];
    });
    const deleted = drafts.length - remaining.length;
    if (deleted || remaining.some((d, i) => d !== drafts[i])) {
      await saveDrafts(remaining);
      console.log(`🗑️ Deleted ${deleted} drafts for account ${accountId}`);
    }
  });
}

/**
 * Delete each Tribe outreach draft whose conversation has no Timeline event left (#26121): it holds the contact's
 * address and an answer to their message. Call it once an erase of messages has committed. It finds its drafts
 * without knowing what was erased, so an erase that failed later can be repeated.
 */
export async function deleteErasedOutreachDrafts() {
  const outreachKey = draft => draft.generatedBy === 'tribe-outreach' ? draft.conversationKey : null;
  const drafts = await queueWrite(() => loadDrafts({ ensure: false }));
  const keys = [...new Set(drafts.map(outreachKey).filter(Boolean))];
  if (keys.length === 0) return;
  const { findConversationKeysWithEvents } = await import('./humanActivity.js');
  const kept = await findConversationKeysWithEvents(keys);
  const erased = new Set(keys.filter(key => !kept.includes(key)));
  if (erased.size === 0) return;
  await queueWrite(async () => {
    const current = await loadDrafts({ ensure: false });
    const remaining = current.filter(draft => !erased.has(outreachKey(draft)));
    await saveDrafts(remaining);
    console.log(`🗑️ Deleted ${current.length - remaining.length} outreach draft(s) of erased conversations`);
  });
  emitToOperators('messages:changed', {});
}

export async function deleteDraft(id) {
  return queueWrite(async () => {
    const drafts = await loadDrafts();
    const idx = drafts.findIndex(d => d.id === id);
    if (idx === -1) return false;
    if (['sending', 'delivery_unknown'].includes(drafts[idx].status)) {
      throw new ServerError('Draft is sending or awaiting delivery reconciliation', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
    }
    if (isRetainedOptOut(drafts[idx])) {
      throw new ServerError('Privacy Center keeps sent opt-out requests to track them and prevent a repeat send', {
        status: 409, code: 'DRAFT_SENT_OPT_OUT_RETAINED'
      });
    }
    drafts.splice(idx, 1);
    await saveDrafts(drafts);
    console.log(`🗑️ Message draft deleted: ${id}`);
    return true;
  });
}

// Privacy Center drafts hold decrypted vault PII in plaintext (#17233).
const PRIVACY_GENERATORS = ['privacy-optout', 'privacy-change'];
const UNSENT_STATUSES = ['draft', 'pending_review', 'approved', 'failed'];
export const PRIVACY_DRAFT_REDACTION_NOTICE = '[Privacy draft body redacted after erasure]';
// Opt-out templates put the subject's legal name in the Subject line.
export const PRIVACY_DRAFT_SUBJECT_REDACTION_NOTICE = '[Privacy draft subject redacted after erasure]';

const isPrivacyDraft = d => PRIVACY_GENERATORS.includes(d.generatedBy);
const isSendLocked = d => ['sending', 'delivery_unknown'].includes(d.status);
const ATTEMPT_AUDIT_FIELDS = ['id', 'startedAt', 'scheduledFor', 'outcome', 'finishedAt', 'interruptedAt', 'reconciliation', 'reconciledAt'];

// A live dispatcher owns its claim snapshot and finishes by attempt ID.
function erasedPrivacyDraft(draft, optOutRecipient) {
  const { caseId, subjectId } = draft.privacyMeta ?? {};
  // Comms can edit addresses. Keep the case's public broker address only if
  // it was the sole actual destination before removing the recipient lists.
  const keepDestination = draft.generatedBy === 'privacy-optout' && caseId && subjectId
    && optOutRecipient && draft.to?.length === 1 && draft.to[0] === optOutRecipient && !draft.cc?.length;
  return {
    id: draft.id, accountId: draft.accountId, status: draft.status, generatedBy: draft.generatedBy,
    sendAttemptId: draft.sendAttemptId,
    sendAttempts: draft.sendAttempts?.map(attempt =>
      Object.fromEntries(Object.entries(attempt).filter(([key]) => ATTEMPT_AUDIT_FIELDS.includes(key)))),
    createdAt: draft.createdAt, updatedAt: new Date().toISOString(), privacyErased: true,
    to: keepDestination ? [optOutRecipient] : [], cc: [],
    ...(keepDestination ? { privacyMeta: { caseId, subjectId }, sendVia: draft.sendVia } : {}),
    subject: PRIVACY_DRAFT_SUBJECT_REDACTION_NOTICE, body: PRIVACY_DRAFT_REDACTION_NOTICE
  };
}

/** Delete queued matches, redact outstanding attempts, and keep settled sent drafts on consent withdrawal. */
export async function erasePrivacyDrafts(predicate, {
  onlyUnsent = false, generatedBy = PRIVACY_GENERATORS, optOutRecipient,
} = {}) {
  return queueWrite(async () => {
    const drafts = await loadDrafts({ ensure: false });
    const result = { deleted: 0, redacted: 0, skipped: 0 };
    const remaining = [];
    for (const d of drafts) {
      // A case or subject erase also removes previously retained routing.
      const alreadyErased = d.privacyErased && (!d.privacyMeta || optOutRecipient);
      if (alreadyErased || !isPrivacyDraft(d) || !generatedBy.includes(d.generatedBy) || !predicate(d)) { remaining.push(d); continue; }
      if (UNSENT_STATUSES.includes(d.status)) { result.deleted += 1; continue; }
      if (!onlyUnsent || isSendLocked(d)) {
        remaining.push(erasedPrivacyDraft(d, optOutRecipient?.(d)));
        result.redacted += 1;
      } else {
        remaining.push(d);
      }
    }
    if (result.deleted || result.redacted) {
      await saveDrafts(remaining);
      console.log(`🗑️ Privacy draft erasure: deleted=${result.deleted} redacted=${result.redacted}`);
    }
    return result;
  });
}

/**
 * Scrub decrypted `values` out of every privacy draft, including legacy ones
 * that predate `privacyMeta` and tagged ones whose meta names no vault record
 * (opt-out drafts disclose several fields). Mirrors
 * privacyPromptScrub: whole-token match, `[redacted]` replacement.
 * `generatedBy` limits which draft kinds are touched. `onlyUnsent` (a scan
 * revocation) deletes matching unsent drafts, redacts send-locked ones and
 * leaves settled sent drafts alone, like erasePrivacyDrafts.
 */
export async function scrubLegacyPrivacyDraftValues(values, {
  onlyUnsent = false, generatedBy = PRIVACY_GENERATORS, optOutRecipient,
} = {}) {
  const needles = [...new Set((values || []).filter(v => typeof v === 'string' && v.trim()))];
  if (needles.length === 0) return 0;
  const alternatives = needles.sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives})(?![\\p{L}\\p{N}_])`, 'gu');
  return queueWrite(async () => {
    const drafts = await loadDrafts({ ensure: false });
    let changed = 0;
    const deleted = new Set();
    const scrub = value => typeof value === 'string' ? value.replace(pattern, '[redacted]') : value;
    // An edited recipient can carry the erased value. Remove matching
    // addresses altogether because partial redaction leaves an invalid target.
    const scrubRecipients = recipients => {
      if (Array.isArray(recipients)) return recipients.filter(value => scrub(value) === value);
      return scrub(recipients) === recipients ? recipients : [];
    };
    for (const [index, d] of drafts.entries()) {
      if (d.privacyErased || !isPrivacyDraft(d) || !generatedBy.includes(d.generatedBy)) continue;
      const body = scrub(d.body);
      const subject = scrub(d.subject);
      const to = scrubRecipients(d.to);
      const cc = scrubRecipients(d.cc);
      if (body === d.body && subject === d.subject && isDeepStrictEqual(to, d.to) && isDeepStrictEqual(cc, d.cc)) continue;
      if (onlyUnsent && !UNSENT_STATUSES.includes(d.status) && !isSendLocked(d)) continue;
      changed += 1;
      if (onlyUnsent && UNSENT_STATUSES.includes(d.status)) {
        deleted.add(d.id);
        continue;
      }
      if (isSendLocked(d) || (d.generatedBy === 'privacy-optout' && d.status === 'sent')) {
        drafts[index] = erasedPrivacyDraft(d, optOutRecipient?.(d));
        continue;
      }
      Object.assign(d, { body, subject, to, cc });
      d.updatedAt = new Date().toISOString();
      if (d.status === 'approved') d.status = 'draft';
      delete d.sendAt;
    }
    if (changed) await saveDrafts(deleted.size ? drafts.filter(d => !deleted.has(d.id)) : drafts);
    return changed;
  });
}
