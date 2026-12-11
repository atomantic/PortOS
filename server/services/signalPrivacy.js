import { z } from '../lib/schema/index.js';
// Machine-local exclusions share a queue with sync so a completed privacy change
// cannot be followed by an older in-flight batch writing excluded records.
import { dataPath, readJSONFileStrict, unreadableStoreError } from '../lib/fileUtils.js';
import { writeSecureJson } from '../lib/secureAuthStore.js';
import { identityFromHandle } from '../lib/tribeMatch.js';
import { createKeyCachedQueue } from '../lib/createKeyCachedQueue.js';

const blocklistSchema = z.object({
  handles: z.array(z.string()).default([]),
  conversationIds: z.array(z.string()).default([]),
  conversationAliases: z.record(z.string(), z.array(z.string())).default({}),
  updatedAt: z.string().nullable().optional(),
});
const queue = createKeyCachedQueue();
export const withSignalPrivacyLock = (work) => queue('signal', work);
export function signalAci(value) {
  return /^(?:aci:)?([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.exec(String(value ?? '').trim())?.[1].toLowerCase();
}
export function handleKey(value) {
  const raw = String(value ?? '').trim();
  const aci = signalAci(raw);
  if (aci) return aci;
  const identity = identityFromHandle(raw);
  return identity.phone || identity.email || raw.toLowerCase();
}
// Group IDs contain case-sensitive base64; direct identifiers use normalized keys.
export const signalChatKey = (value) => String(value ?? '').startsWith('group:') ? value : handleKey(value);

export function signalBridgeMessageKeys(row) {
  const sent = row.labels?.includes('SENT');
  const counterpart = sent ? row.to?.[0] : row.from;
  // Legacy group rows store the incoming ACI in the provider identity.
  const author = !sent && typeof row.externalId === 'string' && row.externalId.startsWith(`signal:${row.chatId}:`) ? row.externalId.split(':').at(-2) : null;
  const handle = counterpart?.phone || counterpart?.handle;
  const isGroup = row.chatType === 'group' || row.chatId?.startsWith('group:');
  return {
    conversationId: row.chatId,
    aliases: !isGroup && handle ? [handle] : [],
    handles: [...new Set([handle, author].filter(Boolean))],
  };
}

export const getSignalAliases = (aliases, id) => Object.hasOwn(aliases ?? {}, id) ? aliases[id] : [];

export function createSignalBlockMatcher(blocklist) {
  const handles = new Set(blocklist.handles);
  const conversations = new Set(blocklist.conversationIds.flatMap(id => [id, ...getSignalAliases(blocklist.conversationAliases, id)]).map(signalChatKey));
  return ({ conversationId, aliases, handles: candidates }) => conversations.has(signalChatKey(conversationId))
    || aliases?.some(alias => conversations.has(signalChatKey(alias)) || handles.has(handleKey(alias)))
    || candidates?.some(handle => handles.has(handleKey(handle)))
    || handles.has(handleKey(conversationId));
}

const unique = (values, normalize) => [...new Set((values || []).map(normalize).filter(Boolean))].sort();
export async function readBlocklist() {
  const path = dataPath('signal-blocklist.json');
  const { ok, value } = await readJSONFileStrict(path, { handles: [], conversationIds: [] }, { allowArray: false });
  const parsed = blocklistSchema.safeParse(value);
  if (!ok || !parsed.success) throw unreadableStoreError(path);
  return {
    handles: unique(parsed.data.handles, handleKey),
    conversationIds: unique(parsed.data.conversationIds, (v) => String(v).trim()),
    conversationAliases: parsed.data.conversationAliases,
    updatedAt: parsed.data.updatedAt || null,
  };
}
export async function writeBlocklist({ handles, conversationIds, conversationAliases }, updatedAt = new Date().toISOString()) {
  const payload = {
    handles: unique(handles, handleKey),
    conversationIds: unique(conversationIds, (v) => String(v).trim()),
    updatedAt,
  };
  payload.conversationAliases = Object.fromEntries(payload.conversationIds
    .filter(id => Object.hasOwn(conversationAliases ?? {}, id))
    .map(id => [id, unique(conversationAliases[id], signalChatKey)]));
  await writeSecureJson(dataPath('signal-blocklist.json'), payload);
  return payload;
}
export function filterBlockedMessages(messages, blocklist) {
  const isBlocked = createSignalBlockMatcher(blocklist);
  return messages.filter(message => !isBlocked(message));
}
