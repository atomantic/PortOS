/**
 * Newsletters in Messages: group bulk mail by list, send one unsubscribe request per click and clear old mail.
 *
 * Everything is decided from cached headers by fixed rules. Listing and scanning never contact a sender or move
 * mail, and no message content reaches an AI provider (docs/features/google-workspace-access.md).
 */
import { ServerError } from '../lib/errorHandler.js';
import { safeDate } from '../lib/fileUtils.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { messageLogError } from '../lib/messageLogError.js';
import { normalizeEmail } from '../lib/messageRecipientEmail.js';
import { MESSAGE_ACCOUNT_TRANSPORT } from '../lib/messageTransport.js';
import { NEWSLETTER_HEADERS, parseNewsletterHeaders, unsubscribeMethod } from '../lib/messages/newsletterHeaders.js';
import { fetchPublicResponse } from '../lib/safeUrlFetch.js';
import { getAccount, listAccounts } from './messageAccounts.js';
import { approveDraft, createDraft, updateDraft } from './messageDrafts.js';
import { sendDraft } from './messageSender.js';
import { getCachedMessages, removeMessagesFromCache, updateCachedMessages } from './messageSync.js';
import {
  claimUnsubscribe, dismissClearedUnsubscribeRecords, dismissUnsubscribeRecord, isStillSending, listUnsubscribeRecords,
  mayRequest, releaseUnsubscribe, updateUnsubscribe,
} from './messageUnsubscribeRecords.js';
import { emitToOperatorsOn } from './socketIo.js';

const SCAN_CONCURRENCY = 10;
// Each move costs 5 of the 250 quota units Gmail allows a user per second.
const CLEAR_CONCURRENCY = 5;
const activeScans = new Map();

// Answering spam tells its sender that the address is live.
const isOutOfView = message => message.labels?.some(label => label === 'SPAM' || label === 'TRASH') === true;
// Absent is "not scanned"; null is "no List-Unsubscribe header".
const isUnscanned = message => message.newsletter === undefined && Boolean(message.apiId) && !isOutOfView(message);

function newsletterListKey(message) {
  if (!message.newsletter || isOutOfView(message)) return null;
  if (message.newsletter.listId) return `list:${message.newsletter.listId}`;
  const sender = normalizeEmail(message.from?.email);
  return sender && `from:${sender}`;
}

function groupByList(messages) {
  const groups = new Map();
  for (const message of messages) {
    const key = newsletterListKey(message);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(message);
  }
  for (const group of groups.values()) group.sort((a, b) => safeDate(b.date) - safeDate(a.date));
  return groups;
}

const listName = ({ from, newsletter }) => from?.name || newsletter.listId || from?.email;

function presentList(accountId, key, messages, record) {
  const [latest] = messages;
  const latestMs = safeDate(latest?.date);
  // The newest usable address, because older ones can have expired.
  const source = messages.find(message => unsubscribeMethod(message.newsletter));
  return {
    accountId,
    key,
    groupedBy: key.startsWith('list:') ? 'list-id' : 'sender',
    name: latest ? listName(latest) : record.name,
    sender: latest?.from?.email ?? null,
    messageIds: messages.map(message => message.id),
    latestAt: latest?.date ?? null,
    sampleSubject: latest?.subject ?? '',
    method: source ? unsubscribeMethod(source.newsletter) : null,
    sourceMessageId: source?.id ?? null,
    request: record ?? null,
    stillSending: isStillSending(record, latestMs),
    canRequest: mayRequest(record, latestMs),
  };
}

function presentNewsletterMessage(message) {
  return {
    id: message.id,
    subject: message.subject ?? '',
    date: message.date ?? null,
    from: message.from ? { name: message.from.name ?? '', email: message.from.email ?? '' } : null,
    // Detach the short preview so V8 cannot retain the full body behind it.
    preview: typeof message.bodyText === 'string' ? message.bodyText.slice(0, 100).split('').join('') : '',
  };
}

export async function listNewsletters() {
  const accounts = (await listAccounts()).filter(account => MESSAGE_ACCOUNT_TRANSPORT[account.type]?.email);
  const records = await listUnsubscribeRecords();
  const lists = [];
  const presented = [];
  for (const { id, name, type } of accounts) {
    const supported = type === 'gmail';
    const messages = supported ? await getCachedMessages(id) : [];
    presented.push({ id, name, type, supported, unscanned: messages.filter(isUnscanned).length });
    const recordsByList = new Map(records.filter(record => record.accountId === id).map(record => [record.listKey, record]));
    const groups = groupByList(messages);
    for (const [key, group] of groups) lists.push(presentList(id, key, group, recordsByList.get(key)));
    // A request stays visible after its mail is cleared.
    for (const [key, record] of recordsByList) if (!groups.has(key)) lists.push(presentList(id, key, [], record));
  }
  lists.sort((a, b) => b.messageIds.length - a.messageIds.length || safeDate(b.latestAt) - safeDate(a.latestAt));
  return { accounts: presented, lists };
}

async function requireGmailAccount(accountId) {
  const account = await getAccount(accountId);
  if (!account) throw new ServerError('Account not found', { status: 404, code: 'NOT_FOUND' });
  if (account.type !== 'gmail') {
    throw new ServerError('Newsletters are not available for this account.', { status: 400, code: 'NEWSLETTERS_NOT_SUPPORTED' });
  }
}

async function connectGmail() {
  const { getAuthenticatedClient } = await import('./googleAuth.js');
  const auth = await getAuthenticatedClient();
  if (!auth) throw new ServerError('Google OAuth not configured', { status: 503, code: 'GOOGLE_OAUTH_NOT_CONFIGURED' });
  const { createGmailApi } = await import('./gmailApi.js');
  return createGmailApi(auth);
}

// One refused message must not stop the rest: each answer is `{ item, value }` or `{ item, error }`.
const settleAll = (items, limit, work) => mapWithConcurrency(items, limit, item =>
  work(item).then(value => ({ item, value }), error => ({ item, error })));

async function runScan(accountId) {
  const pending = (await getCachedMessages(accountId)).filter(isUnscanned);
  if (!pending.length) return { scanned: 0, failed: 0 };
  const gmail = await connectGmail();
  const updates = new Map();
  const answers = await settleAll(pending, SCAN_CONCURRENCY, message =>
    gmail.getMessage(message.apiId, { format: 'metadata', metadataHeaders: NEWSLETTER_HEADERS }));
  for (const { item, value, error } of answers) {
    // Gmail no longer has the message, so there is nothing left to read.
    if (error?.response?.status === 404) updates.set(item.id, { newsletter: null });
    else if (value?.id === item.apiId && value.payload) {
      updates.set(item.id, {
        newsletter: parseNewsletterHeaders(value.payload.headers),
        // The message can have moved to Spam or Trash since it was cached.
        ...(Array.isArray(value.labelIds) && { labels: value.labelIds }),
      });
    }
  }
  await updateCachedMessages(accountId, updates);
  const failed = pending.length - updates.size;
  console.log(`📧 Newsletter scan for account ${accountId}: ${updates.size} read${failed ? `, ${failed} not read` : ''}`);
  return { scanned: updates.size, failed };
}

/** Read the list headers of cached mail that predates them. Metadata only; a repeated call joins the running scan. */
export async function scanNewsletters(accountId) {
  await requireGmailAccount(accountId);
  if (!activeScans.has(accountId)) {
    activeScans.set(accountId, runScan(accountId).finally(() => activeScans.delete(accountId)));
  }
  return activeScans.get(accountId);
}

// RFC 8058: one POST with this exact body, no cookies and no redirect. The address is vetted and pinned
// by the public fetch, which refuses every private one.
async function postOneClick(url) {
  let response;
  try {
    response = await fetchPublicResponse(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
      blockPrivate: true,
    });
  } catch (error) {
    if (error.code !== 'UNSAFE_URL') throw error;
    return { status: 'failed', detail: 'The address could not be found or is on a private network, so nothing was sent.' };
  }
  if (!response) return { status: 'unknown', detail: 'The sender’s server did not answer.' };
  await response.body?.cancel().catch(() => {});
  if (response.ok) return { status: 'requested' };
  if (response.status >= 300 && response.status < 400) {
    return { status: 'failed', detail: 'The sender’s server redirected the request, which PortOS does not follow.' };
  }
  // A timeout or server error can come after the request took effect.
  const ambiguous = response.status === 408 || response.status >= 500;
  return { status: ambiguous ? 'unknown' : 'failed', detail: `The sender’s server answered with HTTP ${response.status}.` };
}

async function sendEmailRequest(record, { to, subject, body }, io) {
  const content = { to: [to], cc: [], subject, body };
  // Nothing has left until sendDraft runs, so a failure to prepare the draft is a definite one.
  let draft;
  try {
    // Restore the content on screen in case the failed draft was edited since.
    draft = record.draftId ? await updateDraft(record.draftId, { ...content, status: 'approved' }) : null;
    if (!draft) {
      draft = await createDraft({ accountId: record.accountId, ...content, generatedBy: 'newsletter-unsubscribe', sendVia: 'api' });
      await updateUnsubscribe(record.id, { draftId: draft.id });
      await approveDraft(draft.id);
    }
  } catch (error) {
    console.error(`❌ Unsubscribe email could not be prepared: ${messageLogError(error)}`);
    return { status: 'failed', detail: 'The email could not be prepared, so nothing was sent.' };
  }
  const result = await sendDraft(draft.id, io);
  if (result.success) return { status: 'requested' };
  return { status: result.code === 'DELIVERY_UNKNOWN' ? 'unknown' : 'failed', detail: result.error };
}

/**
 * Send the one request the user clicked. `messageId` names the cached message whose address was on screen, so
 * the request can only go there. Resolves to the finished record, whatever its outcome.
 */
export async function requestUnsubscribe({ accountId, listKey, messageId, previousRequestId }, io) {
  await requireGmailAccount(accountId);
  const messages = groupByList(await getCachedMessages(accountId)).get(listKey) ?? [];
  const message = messages.find(({ id }) => id === messageId);
  if (!message) {
    throw new ServerError('This newsletter changed. Check it again before you unsubscribe.', { status: 409, code: 'NEWSLETTER_CHANGED' });
  }
  const method = unsubscribeMethod(message.newsletter);
  if (method?.type !== 'one-click' && method?.type !== 'email') {
    throw new ServerError('PortOS cannot send this request. Open the sender’s page in your browser instead.', {
      status: 400, code: 'UNSUBSCRIBE_NOT_SUPPORTED',
    });
  }
  const record = await claimUnsubscribe({
    accountId, listKey, name: listName(message), method: method.type, destination: method.destination,
    previousRequestId, latestMailMs: safeDate(messages[0].date),
  });
  try {
    emitToOperatorsOn(io, 'messages:changed', {});
    const outcome = await (method.type === 'email' ? sendEmailRequest(record, method, io) : postOneClick(method.url))
      // A throw after the request started proves nothing about whether it arrived.
      .catch(error => {
        console.warn(`⚠️ Unsubscribe request ${record.id} ended without an answer: ${messageLogError(error)}`);
        return { status: 'unknown' };
      });
    console.log(`📧 Unsubscribe request ${record.id} by ${method.type}: ${outcome.status}`);
    return await updateUnsubscribe(record.id, { ...outcome, finishedAt: new Date().toISOString() }) ?? { ...record, ...outcome };
  } finally {
    releaseUnsubscribe(record.id);
    emitToOperatorsOn(io, 'messages:changed', {});
  }
}

/**
 * Archive or trash exactly the messages the user confirmed. An id that is not (or no longer) in this list and
 * account is skipped. Mail Gmail did not confirm as moved stays cached, so the view keeps showing it.
 */
export async function clearNewsletterMail({ accountId, listKey, messageIds, action }) {
  await requireGmailAccount(accountId);
  const requested = new Set(messageIds);
  const targets = (groupByList(await getCachedMessages(accountId)).get(listKey) ?? []).filter(({ id }) => requested.has(id));
  const moved = [];
  if (targets.length) {
    const gmail = await connectGmail();
    const answers = await settleAll(targets, CLEAR_CONCURRENCY, ({ apiId }) => (action === 'trash'
      ? gmail.trashMessage(apiId)
      : gmail.modifyMessage(apiId, { removeLabelIds: ['INBOX'] })));
    moved.push(...answers.filter(({ error }) => !error).map(({ item }) => item.id));
    if (moved.length) await removeMessagesFromCache(accountId, moved);
  }
  const result = { action, movedIds: moved, failed: targets.length - moved.length, skipped: requested.size - targets.length };
  console.log(`📧 Newsletter ${action} for account ${accountId}: ${moved.length} moved, ${result.failed} failed, ${result.skipped} skipped`);
  return result;
}

/** Read-only preview of cached messages in one newsletter group. Never contacts Gmail or any sender. */
export async function listNewsletterMessages({ accountId, listKey }) {
  await requireGmailAccount(accountId);
  const messages = groupByList(await getCachedMessages(accountId)).get(listKey) ?? [];
  return { messages: messages.map(presentNewsletterMessage) };
}

/** Dismiss one cleared unsubscribe record or all cleared records (for one account or all accounts). */
export async function dismissNewsletterRecord({ accountId, listKey, all }) {
  if (!all) return dismissUnsubscribeRecord(accountId, listKey);
  const accounts = accountId
    ? [{ id: accountId, type: (await getAccount(accountId))?.type }]
    : (await listAccounts()).filter(account => account.type === 'gmail');
  const activeKeys = new Set();
  for (const account of accounts) {
    if (account.type !== 'gmail') continue;
    for (const key of groupByList(await getCachedMessages(account.id)).keys()) {
      activeKeys.add(`${account.id}:${key}`);
    }
  }
  return dismissClearedUnsubscribeRecords(accountId, { activeKeys });
}
