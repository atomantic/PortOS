/**
 * Gmail API sync — fetches messages and sends drafts via the Google API.
 * Uses the shared Google OAuth client from googleAuth.js (same credentials as Calendar).
 */

import { emitToOperatorsOn } from './socketIo.js';
import { messageLogError } from '../lib/messageLogError.js';
import { isSingleLineEmailHeader, matchesReplySubject, REPLY_SUBJECT_MISMATCH_MESSAGE, unfoldEmailHeader } from '../lib/messageReplySubject.js';
import { normalizeEmail } from '../lib/messageRecipientEmail.js';
import { v4 as uuidv4 } from '../lib/uuid.js';
import crypto from 'node:crypto';
import { getAuthenticatedClient } from './googleAuth.js';
import { createGmailApi } from './gmailApi.js';
import { htmlToText as sharedHtmlToText } from '../lib/htmlToText.js';
import { ServerError } from '../lib/errorHandler.js';
import { cleanMessageId, optOutMessageId } from '../lib/emailMessageId.js';
import { gmailConversationThreadKey } from '../lib/gmailThreadKey.js';
import { parseNewsletterHeaders } from '../lib/messages/newsletterHeaders.js';

function makeExternalId(gmailId) {
  return 'api-gmail-' + crypto.createHash('md5').update(gmailId).digest('hex').slice(0, 12);
}

/**
 * Fetch the account's Gmail "send-as" alias addresses (#2831) — the primary address
 * plus every configured alias the owner can send/receive as. Used to exclude ALL owner
 * addresses (not just account.email) from received-message participants, so a 1:1 email
 * delivered to an alias isn't misread as a group thread and dropped by outreach detection.
 *
 * Best-effort with a `null` sentinel vs `[]` distinction: a FAILED call returns `null`
 * so the caller keeps the previously-stored alias set (degrade to the primary email),
 * while a SUCCESSFUL call returns the fetched list (possibly empty). The primary email
 * is normally itself a `sendAs` entry, so a healthy account returns at least `[primary]`.
 */
export async function fetchSendAsAliases(gmailClient) {
  const res = await gmailClient.listSendAs().catch((err) => {
    console.warn(`📧 Gmail send-as alias fetch failed: ${messageLogError(err)}`);
    return null;
  });
  if (!res) return null; // sentinel: fetch failed — do not clobber the stored aliases
  const list = res?.sendAs || [];
  return list.map((a) => String(a?.sendAsEmail || '').trim().toLowerCase()).filter(Boolean);
}

// How far back to pull sent mail when reply-detection ingestion is on. Must stay
// >= tribeOutreach's DEFAULT_WITHIN_DAYS (14) — a reply older than the detection
// window can't answer an inbound that's still actionable, so no need to ingest it;
// but if this were SHORTER than the window, a reply inside the window would be
// missed and its inbound would falsely read as unanswered. The coupling is pinned
// by a test in messageGmailSync.test.js.
export const SENT_INGEST_DAYS = 14;

// Sent mail gets its OWN fetch budget (a separate list pass), never a share of the
// inbox cap — sent is activity-only and must not crowd inbox out of the primary
// sync. The sent pass paginates the ENTIRE `in:sent newer_than:14d` window up to
// this generous ceiling (#2820) so a heavy sender's reply beyond the first page
// still gets ingested and can cancel its inbound — a reply un-ingested here would
// falsely read as unanswered. The ceiling only bounds the pathological case (>1000
// sent in 14 days); if it's actually hit the sync reports `sentTruncated`, which
// marks the reply-detection watermark PARTIAL (`sentCoveragePartial`) so the
// outreach detector drops that account for the scan rather than trusting an
// incomplete sent window (fail closed). Sent isn't cached, so this also bounds the
// per-sync detail-fetch cost.
export const SENT_INGEST_MAX = 1000;

// The inbox search query for a sync mode. `unread` scopes to unread inbox; `full`
// takes the whole inbox (capped downstream).
export function inboxQuery(mode) {
  return mode === 'unread' ? 'is:unread in:inbox' : 'in:inbox';
}

// Recent sent mail — no unread state, bounded by date instead. Ingested so it lands
// in the same cache the human-activity timeline reads, recording `message.sent`
// events that let Tribe-outreach detection see a Gmail thread as replied (#2796).
export function sentQuery() {
  return `in:sent newer_than:${SENT_INGEST_DAYS}d`;
}

/**
 * The ordered (query, cap) list-passes for one Gmail sync. Inbox always runs with
 * the full `inboxCap`; recent sent mail runs as a SEPARATE pass with its own
 * `SENT_INGEST_MAX` budget when the account opts into reply-detection ingestion
 * (the per-account default, opt out via `syncConfig.ingestSent === false`). Separate
 * passes mean sent volume never crowds the inbox out of a shared cap.
 */
export function gmailSyncPasses(mode, ingestSent, inboxCap) {
  const passes = [{ query: inboxQuery(mode), cap: inboxCap }];
  if (ingestSent) passes.push({ query: sentQuery(), cap: SENT_INGEST_MAX });
  return passes;
}

/**
 * List message ids across every pass, paginating each pass FULLY up to its cap
 * (#2820) — the sent pass must walk past the first page or a heavy sender's reply
 * beyond page 1 goes un-ingested and its inbound falsely reads as unanswered.
 * Dedupes by gmail id across passes (a thread can appear in both inbox and sent).
 *
 * `listFn({ q, maxResults, pageToken })` returns `{ messages: [{ id }], nextPageToken }`.
 * Injected so the pagination is unit-testable without a live Gmail client.
 *
 * `truncated` lists the queries that hit their cap with MORE pages remaining — i.e.
 * coverage of that query's window is incomplete. The caller must fail CLOSED on a
 * truncated sent pass (don't trust that account's reply evidence for this scan),
 * or an un-ingested older reply would falsely read as unanswered.
 *
 * @returns {Promise<{ items: Array<{ id: string }>, truncated: string[] }>}
 */
export async function collectMessageIds(passes, listFn, { onProgress } = {}) {
  const items = [];
  const seen = new Set();
  const truncated = [];
  for (const pass of passes) {
    let pageToken = null;
    let fetched = 0;
    do {
      onProgress?.(items.length);
      const { messages = [], nextPageToken = null } = await listFn({
        q: pass.query,
        maxResults: Math.min(100, pass.cap - fetched),
        pageToken,
      });
      fetched += messages.length;
      for (const item of messages) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      pageToken = nextPageToken;
      // Stopped by the cap while a next page still exists → incomplete coverage.
      if (pageToken && fetched >= pass.cap) { truncated.push(pass.query); break; }
    } while (pageToken);
  }
  return { items, truncated };
}

// Per-sync ceiling on cached messages whose Message-ID is backfilled (#15308).
// The first sync after upgrade would otherwise issue one metadata request per
// cached message (up to the 500-message cache cap) while holding the account's
// write queue; the remainder is picked up by the following syncs.
export const RFC_MESSAGE_ID_BACKFILL_MAX = 200;

// Parallel message fetches per round, for full details and the backfill alike.
const FETCH_BATCH_SIZE = 10;

/**
 * Backfill `rfcMessageId` onto cached API messages synced before it was
 * recorded (#15308), so the activity ingest can re-key their legacy rows onto
 * the Takeout importer's `gmail:<Message-ID>` key. Mutates `messages` in place.
 *
 * `rfcMessageId` sentinel: absent = not yet known (retried next sync after a
 * transient failure); `''` = Gmail answered and the message has no Message-ID,
 * or is gone (404), so it keeps its legacy key and is never fetched again.
 */
async function backfillRfcMessageIds(gmailClient, messages, skipApiIds) {
  const pending = (messages || [])
    .filter((m) => m?.apiId && m.rfcMessageId === undefined && !skipApiIds.has(m.apiId))
    .slice(0, RFC_MESSAGE_ID_BACKFILL_MAX);
  let failed = 0;
  for (let i = 0; i < pending.length; i += FETCH_BATCH_SIZE) {
    const batch = pending.slice(i, i + FETCH_BATCH_SIZE);
    const results = await Promise.all(batch.map((m) =>
      gmailClient.getMessage(m.apiId, { format: 'metadata', metadataHeaders: ['Message-ID'] })
        .then((data) => ({ data }), (err) => ({ status: err?.response?.status }))));
    results.forEach(({ data, status }, j) => {
      if (status === 404) { batch[j].rfcMessageId = ''; return; }
      if (!data || data.id !== batch[j].apiId || !data.payload) { failed++; return; }
      batch[j].rfcMessageId = cleanMessageId(getHeader(data.payload.headers, 'Message-ID'));
    });
  }
  if (pending.length > 0) {
    console.log(`📧 Gmail: backfilled Message-ID for ${pending.length - failed}/${pending.length} cached message(s)${failed ? ` (${failed} retry next sync)` : ''}`);
  }
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const value = headers.find(h => typeof h?.name === 'string' && h.name.toLowerCase() === name.toLowerCase())?.value;
  return typeof value === 'string' ? value : '';
}

function decodeBase64Url(str) {
  if (!str) return '';
  let padded = str.replace(/-/g, '+').replace(/_/g, '/');
  padded += '=='.slice(0, (4 - (padded.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf-8');
}

/**
 * Convert HTML to readable plain text via the shared strip-tags pipeline.
 * Mail-specific options: `&zwnj;` decodes to nothing, `</p>` keeps a blank
 * line between paragraphs, and space/tab runs collapse (email HTML is
 * whitespace-noisy and carries no meaningful column alignment).
 */
function htmlToText(html) {
  return sharedHtmlToText(html, { extraEntities: { zwnj: '' }, paragraphBreak: '\n\n', collapseSpaces: true });
}

/**
 * Extract text and HTML body from Gmail message payload.
 * Returns { text, html } — prefers text/plain for text, keeps raw HTML separately.
 */
function extractBody(payload) {
  if (!payload) return { text: '', html: '' };

  // Simple message with body data directly
  if (payload.body?.data) {
    const content = decodeBase64Url(payload.body.data);
    const isHtml = payload.mimeType === 'text/html';
    return {
      text: isHtml ? htmlToText(content) : content,
      html: isHtml ? content : ''
    };
  }

  // Multipart — collect both text/plain and text/html
  if (payload.parts) {
    let text = '';
    let html = '';

    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data && !text) {
        text = decodeBase64Url(part.body.data);
      }
      if (part.mimeType === 'text/html' && part.body?.data && !html) {
        html = decodeBase64Url(part.body.data);
      }
      // Recurse into nested multipart
      if (part.parts && !text && !html) {
        const nested = extractBody(part);
        if (nested.text) text = nested.text;
        if (nested.html) html = nested.html;
      }
    }

    // If no plain text but have HTML, derive text from HTML
    if (!text && html) {
      text = htmlToText(html);
    }

    return { text, html };
  }

  return { text: '', html: '' };
}

/**
 * Parse recipient string "Name <email>" or just "email"
 */
function parseRecipients(headerValue) {
  if (!headerValue) return [];
  return headerValue.split(',').map(r => {
    const match = r.trim().match(/<([^>]+)>/);
    return match ? match[1] : r.trim();
  }).filter(Boolean);
}

/**
 * Parse sender into { name, email }
 */
function parseSender(fromHeader) {
  const unfolded = unfoldEmailHeader(fromHeader);
  if (!isSingleLineEmailHeader(unfolded)) return { name: '', email: '' };
  const match = unfolded.match(/^(.*?)\s*<([^>]+)>$/);
  if (match) return { name: match[1].replace(/^"|"$/g, '').trim(), email: match[2].trim() };
  return { name: '', email: unfolded };
}

/**
 * Sync Gmail messages via the Google API.
 * @param {object} account - Account config
 * @param {object} cache - Existing cache
 * @param {object} io - Socket.IO instance
 * @param {object} options - { mode: 'unread' | 'full' }
 * @returns {{ messages, status, syncMethod }}
 */
export async function syncGmail(account, cache, io, options = {}) {
  const mode = options.mode || 'unread';
  const auth = await getAuthenticatedClient();

  if (!auth) {
    console.log(`📧 Gmail sync for account ${account.id}: Google OAuth not configured`);
    return { messages: [], status: 'not-configured' };
  }

  const gmailClient = createGmailApi(auth);
  // Refresh the owner's send-as aliases opportunistically each sync (#2831) — one cheap
  // settings call. Returned up to syncAccount so the activity timeline can exclude every
  // owner address, not just the primary, from received-message participants. `null` on
  // failure (keep prior stored set); an array (possibly empty) on success.
  const sendAsAliases = await fetchSendAsAliases(gmailClient);
  const maxMessages = mode === 'full' ? 200 : 100;
  // Ingest sent mail unless the account explicitly opted out — the default-on
  // capability powers per-account Tribe-outreach reply detection (#2796).
  const ingestSent = account?.syncConfig?.ingestSent !== false;
  const passes = gmailSyncPasses(mode, ingestSent, maxMessages);
  const totalCap = passes.reduce((sum, p) => sum + p.cap, 0);

  console.log(`📧 Gmail API sync (${mode}${ingestSent ? '+sent' : ''}) for account ${account.id}`);

  // Step 1: List message IDs — one pass per (query, cap), each paginated fully up
  // to its cap and deduped across passes (a thread can appear in both inbox and
  // sent). See `collectMessageIds` for the pagination contract (#2820).
  const { items: messageIds, truncated } = await collectMessageIds(
    passes,
    async ({ q, maxResults, pageToken }) => {
      const data = await gmailClient.listMessages({ q, maxResults, pageToken });
      // Gmail omits messages for an empty inbox, but a missing/malformed body
      // cannot prove that the inbox is empty.
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || (data.messages !== undefined && !Array.isArray(data.messages))
        || (data.nextPageToken !== undefined && typeof data.nextPageToken !== 'string')) {
        throw new Error('Malformed Gmail message listing');
      }
      const listed = data.messages ?? [];
      if (listed.some(item => !item || typeof item.id !== 'string' || !item.id)) {
        throw new Error('Malformed Gmail message ID');
      }
      return { messages: listed, nextPageToken: data.nextPageToken || null };
    },
    { onProgress: (current) => emitToOperatorsOn(io, 'messages:sync:progress', { accountId: account.id, current, total: totalCap }) },
  );
  // Sent-coverage fail-closed signal (#2820): the sent pass hit its ceiling with
  // more pages remaining, so an older reply may be un-ingested this scan. Reported
  // up so the reply-detection watermark is marked partial and the outreach detector
  // drops the account rather than nudging on incomplete reply evidence.
  const sentTruncated = ingestSent && truncated.includes(sentQuery());
  if (sentTruncated) {
    console.warn(`📧 Gmail sent-mail coverage partial for account ${account.id} — >${SENT_INGEST_MAX} sent in ${SENT_INGEST_DAYS}d; reply detection paused for this account until a full sync`);
  }

  console.log(`📧 Gmail: found ${messageIds.length} message IDs, fetching details`);

  // Step 2: Fetch full message details in parallel batches
  const messages = [];
  let detailFetchFailures = 0;

  for (let i = 0; i < messageIds.length; i += FETCH_BATCH_SIZE) {
    emitToOperatorsOn(io, 'messages:sync:progress', { accountId: account.id, current: i, total: messageIds.length });

    const batch = messageIds.slice(i, i + FETCH_BATCH_SIZE);
    const results = await Promise.all(batch.map(({ id: gmailId }) =>
      gmailClient.getMessage(gmailId, { format: 'full' })
        .catch(err => { console.warn(`📧 Gmail: failed to fetch message detail: ${messageLogError(err)}`); return null; })
    ));

    for (let j = 0; j < results.length; j++) {
      if (!results[j] || results[j].id !== batch[j].id
        || !Array.isArray(results[j].labelIds) || !results[j].payload) {
        detailFetchFailures++;
        continue;
      }
      const data = results[j];
      const { id: gmailId, threadId: gmailThreadId } = batch[j];
      const headers = data.payload?.headers || [];
      const from = parseSender(getHeader(headers, 'From'));
      const labelIds = data.labelIds || [];
      const body = extractBody(data.payload);
      const inReplyTo = getHeader(headers, 'In-Reply-To').trim();

      messages.push({
        id: uuidv4(),
        externalId: makeExternalId(gmailId),
        apiId: gmailId,
        conversationId: gmailThreadId || null,
        threadId: gmailConversationThreadKey(gmailThreadId),
        from,
        to: parseRecipients(getHeader(headers, 'To')),
        cc: parseRecipients(getHeader(headers, 'Cc')),
        subject: getHeader(headers, 'Subject'),
        rfcMessageId: cleanMessageId(getHeader(headers, 'Message-ID')),
        newsletter: parseNewsletterHeaders(headers),
        // Without a provider receipt time the fallback display date cannot order a reply.
        ...(data.internalDate && inReplyTo && { inReplyTo }),
        bodyText: body.text,
        bodyHtml: body.html || undefined,
        bodyFull: !!(body.text || body.html),
        date: data.internalDate ? new Date(parseInt(data.internalDate)).toISOString() : new Date().toISOString(),
        isRead: !labelIds.includes('UNREAD'),
        isUnread: labelIds.includes('UNREAD'),
        isPinned: false,
        isFlagged: labelIds.includes('STARRED'),
        isReplied: false,
        hasMeetingInvite: (getHeader(headers, 'Subject') || '').toLowerCase().includes('invitation'),
        importance: labelIds.includes('IMPORTANT') ? 'High' : 'Normal',
        categories: labelIds.filter(l => !['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT'].includes(l)),
        labels: labelIds,
        source: 'gmail',
        syncMethod: 'api',
        syncedAt: new Date().toISOString()
      });
    }
  }

  // Messages fetched in full above already carry their Message-ID.
  await backfillRfcMessageIds(gmailClient, cache?.messages, new Set(messages.map((m) => m.apiId)));

  // Split inbox vs sent: sent mail is ingested ONLY for the human-activity timeline
  // (reply detection, #2796) — it must NOT enter the inbox cache, or it would show
  // up in /api/messages/inbox, run through triage/eval, and compete with real inbox
  // mail under the maxMessages trim (which could evict a message before its activity
  // is recorded). A message the user sent carries Gmail's SENT label and no INBOX
  // label; anything with INBOX (including a self-addressed SENT+INBOX message) stays
  // inbox. syncAccount records sent activity from `sentMessages` separately.
  const inboxMessages = [];
  const sentMessages = [];
  for (const m of messages) {
    const lbl = m.labels || [];
    if (lbl.includes('SENT') && !lbl.includes('INBOX')) sentMessages.push(m);
    else inboxMessages.push(m);
  }

  // Sent-coverage fail-closed also covers a dropped detail fetch (#2820): a
  // `users.messages.get` that failed above was skipped, but `sentTruncated` only
  // reflects LIST pagination — so a dropped message (possibly the user's reply)
  // would otherwise be certified as full coverage. We can't read a failed fetch's
  // SENT label to know whether the dropped message was a reply, so when the account
  // is ingesting sent mail we fail closed on ANY detail-fetch failure: the outreach
  // detector pauses this account for the scan rather than nudging on incomplete
  // reply evidence. Self-heals on the next clean sync. (When ingestSent is off,
  // reply detection isn't trusted for this account anyway, so don't over-signal.)
  const sentCoveragePartial = sentTruncated || (ingestSent && detailFetchFailures > 0);
  if (ingestSent && detailFetchFailures > 0 && !sentTruncated) {
    console.warn(`📧 Gmail: ${detailFetchFailures} message detail fetch(es) failed for account ${account.id} — reply detection paused for this account this sync (incomplete coverage)`);
  }

  console.log(`📧 Gmail API sync complete: ${inboxMessages.length} inbox, ${sentMessages.length} sent (activity-only)`);
  const inboxComplete = mode === 'full' && !truncated.includes(inboxQuery(mode)) && detailFetchFailures === 0;
  return { messages: inboxMessages, inboxComplete, sentMessages, sentTruncated: sentCoveragePartial, sendAsAliases, status: 'success', syncMethod: 'api' };
}

// `users.messages.send` carries no idempotency key, so once the request may have
// reached Gmail only a 2xx proves delivery and only a 4xx proves refusal. A lost
// acknowledgement (timeout, reset socket, 5xx after acceptance) cannot say
// whether the message left — report it as unknown so the draft is parked for
// reconciliation, never as a `failed` draft that can be re-approved and resent.
const GMAIL_DELIVERY_UNKNOWN = {
  success: false,
  deliveryUnknown: true,
  status: 502,
  code: 'DELIVERY_UNKNOWN',
  error: 'Gmail did not confirm delivery and it may already have been sent. Check Sent Mail, then record the outcome. PortOS will not resend it.'
};

// A 4xx is Gmail refusing the request, so nothing was sent. 408 is excluded: it
// is a timeout, which is exactly the ambiguity this classification exists for.
const isDefinitiveRefusal = (status) => Number.isInteger(status) && status >= 400 && status < 500 && status !== 408;

const replyRefusal = (code, error, status = 422) => ({ refusal: { success: false, status, code, error } });
const invalidGmailSubject = () =>
  replyRefusal('GMAIL_HEADERS_INVALID', 'The email subject must be a single line without NUL characters.');

// Serialize one bare dot-atom mailbox per entry. The optional display name is
// accepted on input but never copied into the outgoing MIME address list.
const NAMED_MAILBOX = /^(?:"(?:[^"\\]|\\.)*"\s*|[^"<>,;:@]*)<([^<>]+)>$/;
const LOCAL_ATOM = /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u;
const DOMAIN_LABEL = /^[\p{L}\p{M}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?$/u;

function normalizeGmailRecipient(value) {
  if (!isSingleLineEmailHeader(value)) return null;
  const trimmed = value.trim();
  const mailbox = trimmed.match(NAMED_MAILBOX)?.[1].trim() ?? trimmed;
  if (/[<>]/.test(mailbox)) return null;
  const address = normalizeEmail(mailbox);
  if (!address) return null;
  const [local, domain] = address.split('@');
  return local.split('.').every(atom => LOCAL_ATOM.test(atom))
    && domain.split('.').every(label => DOMAIN_LABEL.test(label)) ? address : null;
}

export function validateGmailDraftHeaders(draft, delivery) {
  const draftSubject = draft.subject ?? '';
  const subject = delivery?.subject ?? draftSubject;
  // Older drafts could store a single address as a string.
  const recipients = value => (Array.isArray(value) ? value : [value]).map(normalizeGmailRecipient);
  const to = recipients(draft.to);
  const cc = recipients(draft.cc ?? []);
  if (!to.length || to.includes(null) || cc.includes(null)) {
    return replyRefusal('GMAIL_HEADERS_INVALID', 'Enter one valid email address per recipient and include at least one To address.');
  }
  if (!isSingleLineEmailHeader(draftSubject) || !isSingleLineEmailHeader(subject)) {
    return invalidGmailSubject();
  }
  return { headers: { to, cc, subject } };
}

// Resolve legacy cached messages through their Gmail API identity. Never persist
// RFC metadata or interpret a PortOS UUID/thread hash as a provider identity.
export async function prepareGmailReply(account, draft, original) {
  if (!original || original.id !== draft.replyToMessageId || original.accountId !== account.id) {
    return replyRefusal('REPLY_TARGET_NOT_FOUND', 'The original message is unavailable in this account. Sync this account and select the reply target again.', 404);
  }
  if (draft.threadId && draft.threadId !== original.threadId) {
    return replyRefusal('THREAD_MISMATCH', 'The reply target does not belong to the selected conversation. Select the original message again.');
  }
  if (!original.apiId) {
    return replyRefusal('GMAIL_REPLY_METADATA_UNAVAILABLE', 'The original message has no Gmail identity. Sync it through the Gmail API before replying.');
  }
  const auth = await getAuthenticatedClient();
  if (!auth) return replyRefusal('GMAIL_NOT_CONFIGURED', 'Google OAuth is not configured. Connect Google before sending this reply.', 502);
  const gmailClient = createGmailApi(auth);
  const metadata = await gmailClient.getMessage(original.apiId, {
    format: 'metadata',
    metadataHeaders: ['Message-ID', 'References', 'In-Reply-To', 'Subject']
  }, { timeout: 10_000, retry: false }).catch(() => null);
  if (!metadata || metadata.id !== original.apiId || !metadata.threadId
    || (original.conversationId && metadata.threadId !== original.conversationId)) {
    return replyRefusal('GMAIL_REPLY_METADATA_UNAVAILABLE', 'Gmail could not verify the original message and conversation. Sync the account or reconnect Google, then try again.', 502);
  }
  const headers = metadata.payload?.headers;
  const messageId = unfoldEmailHeader(getHeader(headers, 'Message-ID'));
  const subject = unfoldEmailHeader(getHeader(headers, 'Subject'));
  if (!/^<[^<>\s@]+@[^<>\s@]+>$/.test(messageId)) {
    return replyRefusal('GMAIL_REPLY_METADATA_INVALID', 'The original message lacks valid reply headers. Select a different message or send a new email.');
  }
  if (!isSingleLineEmailHeader(subject)) return invalidGmailSubject();
  // RFC 2822: use the parent's References, falling back to its single
  // In-Reply-To when References is absent, then append the parent's Message-ID.
  const parentReferences = getHeader(headers, 'References');
  const referenceIds = unfoldEmailHeader(parentReferences || getHeader(headers, 'In-Reply-To')).match(/<[^<>\s@]+@[^<>\s@]+>/g) || [];
  const references = parentReferences ? referenceIds : (referenceIds.length === 1 ? referenceIds : []);
  const delivery = Object.freeze({
    accountId: account.id, replyToMessageId: original.id, localThreadId: draft.threadId,
    messageId, references: [...references, messageId].join(' '), threadId: metadata.threadId, subject
  });
  const refusal = gmailReplyDraftRefusal(account, draft, delivery);
  return refusal ? { refusal } : { delivery };
}

function gmailReplyDraftRefusal(account, draft, delivery) {
  if (!delivery || delivery.accountId !== account.id || draft.accountId !== account.id || draft.sendVia !== 'api'
    || delivery.replyToMessageId !== draft.replyToMessageId
    || delivery.localThreadId !== draft.threadId) {
    return replyRefusal('GMAIL_REPLY_NOT_PREPARED', 'The Gmail reply target was not verified. Select the original message and try again.').refusal;
  }
  if (!matchesReplySubject(draft.subject, delivery.subject)) {
    return replyRefusal('GMAIL_REPLY_SUBJECT_MISMATCH', REPLY_SUBJECT_MISMATCH_MESSAGE).refusal;
  }
  return null;
}

// Called inside the draft store's claim queue, so an edit while metadata is
// loading cannot consume approval or send an incompatible reply subject.
export function assertGmailReplyDraft(account, draft, delivery) {
  const refusal = gmailReplyDraftRefusal(account, draft, delivery);
  if (refusal) throw new ServerError(refusal.error, { status: refusal.status, code: refusal.code });
}

/**
 * Send email via Gmail API.
 * @param {object} account - Account config
 * @param {object} draft - Draft with to, cc, subject, body
 * @returns {{ success: boolean, deliveryUnknown?: boolean, error?: string }}
 */
export async function sendGmail(account, draft, delivery = null) {
  const { headers, refusal: headerRefusal } = validateGmailDraftHeaders(draft, delivery);
  if (headerRefusal) return headerRefusal;
  if (draft.replyToMessageId) {
    const refusal = gmailReplyDraftRefusal(account, draft, delivery);
    if (refusal) return refusal;
  }
  const auth = await getAuthenticatedClient();
  if (!auth) {
    return { success: false, error: 'Google OAuth not configured', status: 502, code: 'GMAIL_NOT_CONFIGURED' };
  }

  // Refresh the access token before dispatch, so a token failure is a definite
  // "not sent" rather than an error from inside the send call.
  const tokenError = await auth.getAccessToken().then(() => null, err => err);
  if (tokenError) {
    console.error(`📧 Gmail send failed before dispatch: draft ${draft.id}: ${messageLogError(tokenError)}`);
    return { success: false, error: 'Google sign-in could not be refreshed — nothing was sent', status: 502, code: 'GMAIL_AUTH_FAILED' };
  }

  const gmailClient = createGmailApi(auth);

  // Build RFC 2822 message
  const lines = [
    `To: ${headers.to.join(', ')}`,
    `Subject: ${headers.subject}`,
    'Content-Type: text/plain; charset=utf-8',
    'MIME-Version: 1.0'
  ];
  if (draft.generatedBy === 'privacy-optout' && draft.sendAttemptId) {
    lines.push(`Message-ID: ${optOutMessageId(draft.sendAttemptId)}`);
  }
  if (headers.cc.length) lines.push(`Cc: ${headers.cc.join(', ')}`);
  if (draft.replyToMessageId) {
    lines.push(`In-Reply-To: ${delivery.messageId}`);
    lines.push(`References: ${delivery.references}`);
  }
  lines.push('', draft.body || '');

  const raw = Buffer.from(lines.join('\r\n')).toString('base64url');

  // `retry: false`: the client must never resubmit a send on its own — a retry
  // after a lost acknowledgement is a duplicate message.
  const sendError = await gmailClient.sendMessage(
    { raw, ...(draft.replyToMessageId ? { threadId: delivery.threadId } : {}) },
    { retry: false }
  ).then(() => null, err => err);

  if (sendError) {
    if (isDefinitiveRefusal(sendError.response?.status)) {
      console.error(`📧 Gmail send failed: draft ${draft.id}: ${messageLogError(sendError)}`);
      return { success: false, error: 'Gmail refused the message — nothing was sent', status: 502, code: 'GMAIL_SEND_FAILED' };
    }
    console.warn(`⚠️ Gmail delivery unconfirmed: draft ${draft.id}: ${messageLogError(sendError)}`);
    return GMAIL_DELIVERY_UNKNOWN;
  }

  console.log(`📧 Gmail sent: draft ${draft.id}`);
  return { success: true };
}
