/** PortOS-side Signal management. Never mutates Signal's own database. */
import { ensureSchema, withTransaction } from '../lib/db.js';
import * as humanActivity from './humanActivity.js';
import { createSignalBlockMatcher, getSignalAliases, handleKey, readBlocklist, signalBridgeMessageKeys, signalChatKey, withSignalPrivacyLock, writeBlocklist } from './signalPrivacy.js';
import { resolveSignalConversationAliases } from './signalSync.js';
export { readBlocklist } from './signalPrivacy.js';

export async function listConversations(options = {}) {
  const [rows, blocked] = await Promise.all([
    humanActivity.listConversations({ ...options, source: 'signal' }), readBlocklist(),
  ]);
  const isBlocked = createSignalBlockMatcher(blocked);
  return rows.map((row) => ({
    ...row,
    conversationId: row.chatGuid,
    blocked: isBlocked({ conversationId: row.chatGuid, handles: [row.handle] }),
  }));
}
// Runs once the purge has committed, so what was made from the erased events is rebuilt without them or deleted.
async function eraseCopies(days) {
  if (days.size) {
    const { refreshDigestsAfterErase } = await import('./activityDigest.js');
    await refreshDigestsAfterErase([...days]);
  }
  const { deleteErasedOutreachDrafts } = await import('./messageDrafts.js');
  await deleteErasedOutreachDrafts();
}

async function purge(conversationId, aliases = []) {
  const { deleteAutoTouchpoints } = await import('./tribe.js');
  await ensureSchema();
  const erasedDays = new Set();
  const purged = await withTransaction(async (client) => {
    const result = { deleted: 0, touchpoints: 0, auditRows: 0, conversationId };
    for (const id of new Set([conversationId, ...aliases])) {
      const { deleted, days = [] } = await humanActivity.deleteEvents({ source: 'signal', conversationId: id, client });
      result.deleted += deleted;
      for (const day of days) erasedDays.add(day);
      const touchpoints = await deleteAutoTouchpoints({ signalConversationId: id, client });
      result.touchpoints += touchpoints.touchpoints;
      result.auditRows += touchpoints.auditRows;
    }
    return result;
  });
  await eraseCopies(erasedDays);
  return purged;
}

async function purgeInbox(blocklist) {
  const { purgeBridgeCache } = await import('./messageSync.js');
  const isBlocked = createSignalBlockMatcher(blocklist);
  await purgeBridgeCache('signal', row => isBlocked(signalBridgeMessageKeys(row)));
}

async function savePrivacy(blocklist, current) {
  const resolved = await resolveSignalConversationAliases(blocklist.conversationIds);
  const conversationAliases = Object.fromEntries(blocklist.conversationIds
    .filter(id => Object.hasOwn(current.conversationAliases, id) || resolved)
    .map(id => [id, [...new Set([...getSignalAliases(current.conversationAliases, id), ...getSignalAliases(resolved, id)])]]));
  const saved = await writeBlocklist({ ...blocklist, conversationAliases });
  await purgeInbox(saved);
  return saved;
}

export function purgeConversation(conversationId) {
  return withSignalPrivacyLock(async () => {
    const current = await readBlocklist();
    const resolved = await resolveSignalConversationAliases([conversationId]);
    const aliases = [...new Set([...getSignalAliases(current.conversationAliases, conversationId), ...getSignalAliases(resolved, conversationId)])];
    await purgeInbox({ handles: [], conversationIds: [conversationId], conversationAliases: { [conversationId]: aliases } });
    return purge(conversationId, aliases);
  });
}
export function setBlocklist(blocklist) {
  return withSignalPrivacyLock(async () => savePrivacy(blocklist, await readBlocklist()));
}
export function blockConversation(conversationId, { purgeExisting = false } = {}) {
  return withSignalPrivacyLock(async () => {
    const current = await readBlocklist();
    const saved = await savePrivacy({ ...current, conversationIds: [...current.conversationIds, conversationId] }, current);
    return { ...saved, ...(purgeExisting ? await purge(conversationId, saved.conversationAliases[conversationId]) : {}) };
  });
}

async function purgeHandles(keys) {
  const { deleteAutoTouchpoints } = await import('./tribe.js');
  await ensureSchema();
  let erasedDays = new Set();
  const result = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, metadata->>'handle' AS handle, metadata->>'conversationId' AS conversation_id, participants
       FROM human_activity_events WHERE source = $1`,
      ['signal'],
    );
    // Signal stores the raw incoming handle and normalized participants. Outgoing
    // events have no raw handle, but sync still excludes them by participant.
    const matching = rows.filter(({ handle, conversation_id, participants }) => keys.has(handleKey(handle))
      || keys.has(signalChatKey(conversation_id))
      || participants?.some(({ phone, email }) => keys.has(handleKey(phone || email))));
    if (matching.length === 0) return { purged: 0, touchpoints: 0 };

    const ids = matching.map(({ id }) => id);
    const { deleted: purged, days } = await humanActivity.deleteEvents({ source: 'signal', ids, client });
    erasedDays = new Set(days);
    const conversations = new Set(matching.map((row) => row.conversation_id).filter(Boolean));
    if (conversations.size === 0) return { purged, touchpoints: 0 };

    const remaining = await client.query(
      `SELECT DISTINCT metadata->>'conversationId' AS conversation_id
       FROM human_activity_events WHERE source = $1 AND metadata->>'conversationId' = ANY($2::text[])`,
      ['signal', [...conversations]],
    );
    for (const row of remaining.rows) conversations.delete(row.conversation_id);

    let touchpoints = 0;
    for (const conversationId of conversations) {
      touchpoints += (await deleteAutoTouchpoints({ signalConversationId: conversationId, client })).touchpoints;
    }
    return { purged, touchpoints };
  });
  await eraseCopies(erasedDays);
  return result;
}

export function addBlockedHandles(handles, { purgeExisting = false } = {}) {
  const incoming = new Set((Array.isArray(handles) ? handles : [handles]).map(handleKey).filter(Boolean));
  return withSignalPrivacyLock(async () => {
    const current = await readBlocklist();
    const added = [...incoming].filter((key) => !current.handles.includes(key));
    const saved = await savePrivacy({ ...current, handles: [...current.handles, ...added] }, current);
    const purged = purgeExisting && incoming.size > 0
      ? await purgeHandles(incoming)
      : { purged: 0, touchpoints: 0 };
    return { ...saved, added, ...purged };
  });
}
