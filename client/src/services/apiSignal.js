/**
 * Signal Desktop ingestion status / setup-check / sync.
 */

import { request } from './apiCore.js';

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
