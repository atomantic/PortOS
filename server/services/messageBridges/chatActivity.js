// Builds chat timeline candidates while preserving provider-owned source and dedupe keys.
import { getLocalParts } from '../../lib/timezone.js';
import { identityFromHandle } from '../../lib/tribeMatch.js';

export function chatActivityCandidate({ source, accountId = null, dedupeKey, outgoing, happenedAt, title, summary, participants, metadata, handle }) {
  return {
    source,
    accountId,
    kind: outgoing ? 'message.sent' : 'message.received',
    happenedAt,
    title,
    summary,
    participants,
    dedupeKey,
    metadata: { ...metadata, handle: outgoing ? null : handle || null },
  };
}

// The desktop readers share calendar-day grouping, but supply their own durable keys.
export function chatTouchpointsByDay(messages, timezone, { conversationId, title, handles, candidate }) {
  const groups = new Map();
  for (const message of messages || []) {
    const at = message?.at;
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) continue;
    const id = conversationId(message);
    if (!id) continue;
    const parts = getLocalParts(at, timezone);
    const day = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
    const key = `${id}\u0000${day}`;
    let group = groups.get(key);
    if (!group) {
      group = { id, day, at, title: title(message), handles: new Set() };
      groups.set(key, group);
    }
    for (const handle of handles(message) || []) if (handle) group.handles.add(handle);
    if (at > group.at) group.at = at;
  }
  const candidates = [];
  for (const group of groups.values()) {
    const identities = [...group.handles].map(identityFromHandle).filter(identity => identity.email || identity.phone);
    if (identities.length) candidates.push(candidate({ ...group, identities }));
  }
  return candidates;
}
