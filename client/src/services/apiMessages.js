/**
 * Messages / notifications + iMessage manager (#2413).
 */

import { request } from './apiCore.js';

// Messages
export const getMessageAccounts = (options) => request('/messages/accounts', options);
export const createMessageAccount = (data, options = {}) => request('/messages/accounts', { method: 'POST', body: JSON.stringify(data), ...options });
export const updateMessageAccount = (id, data, options = {}) => request(`/messages/accounts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data), ...options });
export const deleteMessageAccount = (id) => request(`/messages/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
// Chat bridge pairing: one step per call (start with phone, then code, then password when asked).
export const pairBridgeAccount = (id, step, options = {}) => request(`/messages/accounts/${encodeURIComponent(id)}/bridge/pair`, { method: 'POST', body: JSON.stringify(step), ...options });
export const getSlackBridgeChannels = (id, options) => request(`/messages/accounts/${encodeURIComponent(id)}/bridge/slack/channels`, options);
export const cancelBridgePairing = (id, options = {}) => request(`/messages/accounts/${encodeURIComponent(id)}/bridge/cancel`, { method: 'POST', ...options });
export const connectBridgeAccount = (id, options = {}) => request(`/messages/accounts/${encodeURIComponent(id)}/bridge/connect`, { method: 'POST', ...options });
export const unpairBridgeAccount = (id, options = {}) => request(`/messages/accounts/${encodeURIComponent(id)}/bridge/unpair`, { method: 'POST', ...options });
export const getMessageTokenStatus = (options = {}) => request('/messages/debug/token-status', options);
export const testMessageToken = (provider, options = {}) => request('/messages/debug/test-token', { method: 'POST', body: JSON.stringify({ provider }), ...options });
export const clearMessageToken = (provider) => request('/messages/debug/clear-token', { method: 'POST', body: JSON.stringify({ provider }) });
export const syncMessageAccount = (accountId, mode = 'unread', options = {}) => request(`/messages/sync/${encodeURIComponent(accountId)}`, { method: 'POST', body: JSON.stringify({ mode }), ...options });
// Returns evaluations plus missingMessageIds for explicit requests (1–100 IDs).
// Default requests evaluate at most 20 pending messages; accountId is optional.
export const evaluateMessages = (data = {}, options = {}) => request('/messages/evaluate', { method: 'POST', body: JSON.stringify(data), ...options });
export const getMessageInbox = (params = {}, options = {}) => {
  const qs = new URLSearchParams();
  if (params.accountId) qs.set('accountId', params.accountId);
  if (params.search) qs.set('search', params.search);
  if (params.triage) qs.set('triage', params.triage);
  if (params.limit) qs.set('limit', params.limit);
  if (params.offset) qs.set('offset', params.offset);
  if (params.summary) qs.set('summary', 'true');
  const str = qs.toString();
  return request(`/messages/inbox${str ? `?${str}` : ''}`, options);
};
export const getMessageDetail = (accountId, messageId, options = {}) => request(`/messages/${encodeURIComponent(accountId)}/${encodeURIComponent(messageId)}`, options);
export const getMessageThread = (accountId, threadId, options = {}) => request(`/messages/thread/${encodeURIComponent(accountId)}/${encodeURIComponent(threadId)}`, options);
export const getMessageDrafts = (params = {}, options = {}) => {
  const qs = new URLSearchParams();
  if (params.accountId) qs.set('accountId', params.accountId);
  if (params.status) qs.set('status', params.status);
  const str = qs.toString();
  return request(`/messages/drafts${str ? `?${str}` : ''}`, options);
};
export const createMessageDraft = (data) => request('/messages/drafts', { method: 'POST', body: JSON.stringify(data) });
export const generateMessageDraft = (data) => request('/messages/drafts/generate', { method: 'POST', body: JSON.stringify(data) });
export const updateMessageDraft = (id, data) => request(`/messages/drafts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) });
export const approveMessageDraft = (id, destination) => request(`/messages/drafts/${encodeURIComponent(id)}/approve`, {
  method: 'POST', ...(destination && { body: JSON.stringify(destination) })
});
export const reconcileMessageDraft = (id, data, options = {}) => request(`/messages/drafts/${encodeURIComponent(id)}/reconcile`, {
  method: 'POST', body: JSON.stringify(data), ...options
});
export const sendMessageDraft = (id) => request(`/messages/drafts/${encodeURIComponent(id)}/send`, { method: 'POST' });
export const scheduleMessageDraft = (id, sendAt, options = {}) => request(`/messages/drafts/${encodeURIComponent(id)}/schedule`, {
  method: 'PUT', body: JSON.stringify({ sendAt }), ...options
});
export const cancelMessageDraftSchedule = (id, options = {}) => request(`/messages/drafts/${encodeURIComponent(id)}/schedule`, { method: 'DELETE', ...options });
export const deleteMessageDraft = (id) => request(`/messages/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' });
// Unsubscribing acts on the exact cached message whose address was on screen; `previousRequestId` names the attempt it repeats.
export const getNewsletters = (options = {}) => request('/messages/newsletters', options);
export const getNewsletterMessages = ({ accountId, listKey }, options = {}) => {
  const qs = new URLSearchParams({ accountId, listKey });
  return request(`/messages/newsletters/messages?${qs}`, options);
};
export const scanNewsletters = (accountId, options = {}) => request('/messages/newsletters/scan', { method: 'POST', body: JSON.stringify({ accountId }), ...options });
export const requestUnsubscribe = (data, options = {}) => request('/messages/newsletters/unsubscribe', { method: 'POST', body: JSON.stringify(data), ...options });
export const clearNewsletterMail = (data, options = {}) => request('/messages/newsletters/clear', { method: 'POST', body: JSON.stringify(data), ...options });
export const dismissNewsletterRecord = (data, options = {}) => request('/messages/newsletters/dismiss', { method: 'POST', body: JSON.stringify(data), ...options });
export const getMessageSelectors = (options = {}) => request('/messages/selectors', options);
export const updateMessageSelectors = (provider, selectors) => request(`/messages/selectors/${encodeURIComponent(provider)}`, { method: 'PUT', body: JSON.stringify({ selectors }) });
export const testMessageSelectors = (provider) => request(`/messages/selectors/${encodeURIComponent(provider)}/test`, { method: 'POST' });
export const launchMessageBrowser = (accountId) => request(`/messages/launch/${encodeURIComponent(accountId)}`, { method: 'POST' });
export const refreshMessage = (accountId, messageId) =>
  request(`/messages/${encodeURIComponent(accountId)}/${encodeURIComponent(messageId)}/refresh`, { method: 'POST' });
export const fetchFullContent = (accountId, { force } = {}) =>
  request(`/messages/fetch-full/${encodeURIComponent(accountId)}`, { method: 'POST', body: force ? JSON.stringify({ force: true }) : undefined });
export const executeMessageAction = (accountId, messageId, action, options = {}) =>
  request(`/messages/${encodeURIComponent(accountId)}/${encodeURIComponent(messageId)}/action`, { method: 'POST', body: JSON.stringify({ action }), silent: true, ...options });
export const clearMessageCache = (accountId) =>
  request(`/messages/accounts/${encodeURIComponent(accountId)}/cache/clear`, { method: 'POST' });
export const enableGmailApi = (options = {}) => request('/messages/gmail/enable-api', { method: 'POST', ...options });

// iMessage ingestion (#2151) — read-only chat.db sync, tribe + timeline feed.
export const getImessageStatus = (options = {}) => request('/imessage/status', options);
export const checkImessageSetup = (options = {}) => request('/imessage/setup-check', options);
export const syncImessage = (options = {}) => request('/imessage/sync', { method: 'POST', ...options });

// iMessage manager (#2413) — PortOS-side browse / purge / blocklist (never writes chat.db).
export const getImessageStats = (options = {}) => request('/imessage/stats', options);
export const getImessageConversations = ({ q, limit, silent } = {}) => {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (limit) params.set('limit', String(limit));
  const qs = params.toString();
  return request(`/imessage/conversations${qs ? `?${qs}` : ''}`, { silent });
};
export const getImessageConversationEvents = (chatKey, { limit, before, cursor, silent } = {}) => {
  const params = new URLSearchParams();
  if (limit) params.set('limit', String(limit));
  if (before) params.set('before', before);
  if (cursor) params.set('cursor', cursor);
  const qs = params.toString();
  return request(`/imessage/conversations/${encodeURIComponent(chatKey)}/events${qs ? `?${qs}` : ''}`, { silent });
};
export const purgeImessageConversation = (chatKey, options = {}) =>
  request(`/imessage/conversations/${encodeURIComponent(chatKey)}`, { method: 'DELETE', ...options });
export const deleteImessageEvent = (id, options = {}) =>
  request(`/imessage/events/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const getImessageBlocklist = (options = {}) => request('/imessage/blocklist', options);
export const addImessageBlocklist = (handles, { purgeExisting = false, ...options } = {}) =>
  request('/imessage/blocklist', {
    method: 'POST',
    body: JSON.stringify({ handles, purgeExisting }),
    ...options,
  });
export const removeImessageBlocklist = (handle, options = {}) =>
  request(`/imessage/blocklist/${encodeURIComponent(handle)}`, { method: 'DELETE', ...options });

// Feeds - RSS/Atom Feed Ingestion
export const getFeeds = (options = {}) => request('/feeds', options);
export const getFeedStats = (options = {}) => request('/feeds/stats', options);
export const getFeedItems = ({ feedId, unreadOnly } = {}, options = {}) => {
  const params = new URLSearchParams();
  if (feedId) params.set('feedId', feedId);
  if (unreadOnly) params.set('unreadOnly', 'true');
  return request(`/feeds/items?${params}`, options);
};
export const addFeed = (url) => request('/feeds', {
  method: 'POST',
  body: JSON.stringify({ url })
});
export const removeFeed = (id) => request(`/feeds/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const refreshFeed = (id) => request(`/feeds/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
export const refreshAllFeeds = () => request('/feeds/refresh-all', { method: 'POST' });
export const markFeedItemRead = (id) => request(`/feeds/items/${encodeURIComponent(id)}/read`, { method: 'POST' });
export const markAllFeedItemsRead = (feedId) => {
  const params = feedId ? `?${new URLSearchParams({ feedId })}` : '';
  return request(`/feeds/items/read-all${params}`, { method: 'POST' });
};

// Signal Desktop ingestion (#2154, #11149) — read-only SQLCipher snapshot of the
// local chat DB (keychain-wrapped key, committed WAL frames included).
// Machine-local; OFF by default. These wrappers drive the settings tab.
export const getSignalStatus = (options = {}) => request('/signal/status', options);
export const checkSignalSetup = (options = {}) => request('/signal/setup-check', options);
export const syncSignal = (options = {}) => request('/signal/sync', { method: 'POST', ...options });
export const listSignalConversations = (q = '', options = {}) => request(`/signal/conversations?${new URLSearchParams({ q, limit: 500 })}`, options);
export const getSignalBlocklist = (options = {}) => request('/signal/blocklist', options);
export const setSignalBlocklist = (body, options = {}) => request('/signal/blocklist', { method: 'PUT', body: JSON.stringify(body), ...options });
export const purgeSignalConversation = (conversationId, options = {}) => request('/signal/purge', { method: 'POST', body: JSON.stringify({ conversationId }), ...options });
export const blockSignalConversation = (conversationId, options = {}) => request('/signal/blocklist/conversations', { method: 'POST', body: JSON.stringify({ conversationId, purgeExisting: true }), ...options });
