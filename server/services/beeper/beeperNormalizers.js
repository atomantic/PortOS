/**
 * Pure Beeper payload normalizers, message deduplication, and change detection.
 *
 * No I/O, no database access, no mutable state. All upstream Beeper API shapes
 * are explicitly picked by field name so credentials (like top-level `loginID`)
 * and temporary URLs (`srcURL`, `posterImg`) cannot reach durable storage.
 */

export function toIsoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function toIntOrNull(value) {
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

export function epochMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * Account roster row. Fields are picked EXPLICITLY rather than spread — the
 * client already strips the top-level `loginID` (the bridge login credential,
 * effectively the user's phone number), and picking by name means a future
 * field added upstream cannot reach the database without someone naming it
 * here.
 */
export function normalizeAccountRow(account) {
  const accountId = typeof account?.accountID === 'string' ? account.accountID : '';
  return {
    accountId,
    network: String(account?.network ?? ''),
    displayName: String(account?.user?.fullName || account?.user?.username || account?.network || accountId || ''),
    status: String(account?.status || account?.bridgeStatus || ''),
    // account.bridgeId is the join result from getJoinedAccounts (see
    // beeperClient.js joinAccountsWithBridges). account?.bridge is the RAW
    // field /v1/accounts itself carries — live, it is an object
    // { id, type, provider }, never a string, so it must be narrowed to
    // `.id` rather than coerced whole.
    bridgeId: String(account?.bridgeId || account?.bridge?.id || ''),
  };
}

/**
 * Conversation row. `type` is stored RAW: the schema deliberately carries no
 * enum constraint on it (`db.ddlParity.test.js` forbids one), so a new
 * Beeper chat type never needs a constraint migration to accept. `is_group` is
 * the derived boolean the UI filters on.
 */
export function normalizeChatRow(chat) {
  const type = String(chat?.type || 'single');
  return {
    accountId: String(chat?.accountID ?? ''),
    sourceChatId: String(chat?.id ?? ''),
    network: String(chat?.network ?? ''),
    title: String(chat?.title ?? ''),
    type,
    isGroup: type === 'group',
    isPinned: chat?.isPinned === true,
    isArchived: chat?.isArchived === true,
    isLowPriority: chat?.isLowPriority === true,
    isMuted: chat?.isMuted === true,
    snoozeUntil: toIsoOrNull(chat?.snooze?.snoozeUntil),
    lastActivity: toIsoOrNull(chat?.lastActivity),
    unreadCount: Number.isFinite(chat?.unreadCount) ? Math.max(0, Math.trunc(chat.unreadCount)) : 0,
  };
}

/**
 * Message row. Two mutation shapes ride in on an ordinarily-shaped message
 * rather than as their own events (#7/#13):
 *   - an EDIT is a populated `editedTimestamp`;
 *   - an UNSEND is `isDeleted: true`, a tombstone that keeps the row and its
 *     body. The API reports no deletion timestamp, so `unsent_at` records when
 *     PortOS first OBSERVED the tombstone (`observedAt`) — the upsert
 *     COALESCEs it, so the first observation is the one that sticks.
 */
export function normalizeMessageRow(message, observedAt) {
  return {
    id: String(message?.id ?? ''),
    senderId: String(message?.senderID ?? ''),
    body: typeof message?.text === 'string' ? message.text : '',
    sentAt: toIsoOrNull(message?.timestamp),
    editedAt: toIsoOrNull(message?.editedTimestamp),
    unsentAt: message?.isDeleted === true ? observedAt : null,
    sortKey: String(message?.sortKey ?? ''),
    // The API's own `isSender`, and the ONLY reliable inbound/outbound signal:
    // `accounts[].user.id` differs from `senderID` on every network (#2), so a
    // comparison against the local user cannot be made. Strict `=== true`, so a
    // bridge that omits the field lands on inbound rather than on `undefined`.
    isSender: message?.isSender === true,
    observedAt,
  };
}

/**
 * Attachment REFERENCES only — metadata, never bytes (#13 puts the lazy byte
 * mirror and its disk budget in its own slice). `srcURL` and `posterImg` are
 * deliberately not persisted: both carry the spec's own "may be temporary or
 * local-only to this device" warning. `sha256` stays NULL until mirrored.
 */
export function normalizeAttachmentRows(message) {
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  return attachments.map((attachment, idx) => ({
    idx,
    mxcId: typeof attachment?.id === 'string' && attachment.id ? attachment.id : null,
    // Lowercased (RFC 2045) so stored values match MIRRORED_MIME_TYPES and client checks.
    mimeType: String(attachment?.mimeType ?? '').toLowerCase(),
    byteLength: toIntOrNull(attachment?.fileSize),
    fileName: String(attachment?.fileName ?? ''),
    width: toIntOrNull(attachment?.size?.width),
    height: toIntOrNull(attachment?.size?.height),
  }));
}

/**
 * Participant roster entries for one chat. `participants` is always an OBJECT
 * (`{ hasMore, items, total }`), never a bare array, and truncates at 20 on
 * the list endpoint — which is why `beeper_participants.observed_via` exists.
 */
export function normalizeParticipants(chat) {
  const items = Array.isArray(chat?.participants?.items) ? chat.participants.items : [];
  return items
    .filter((participant) => typeof participant?.id === 'string' && participant.id)
    .map((participant) => ({
      sourceUserId: participant.id,
      displayName: String(participant.fullName || participant.username || ''),
      handle: String(participant.phoneNumber || participant.username || ''),
    }));
}

/**
 * Merge truncated roster (up to 20) and distinct message senders into one
 * batch per chat, preserving roster handles while letting message-sender
 * observations win `observedVia` and refresh display names.
 */
export function mergeChatParticipants(chat, rows) {
  const merged = new Map();
  for (const participant of normalizeParticipants(chat)) {
    const existing = merged.get(participant.sourceUserId);
    merged.set(participant.sourceUserId, {
      sourceUserId: participant.sourceUserId,
      displayName: participant.displayName || existing?.displayName || '',
      handle: participant.handle || existing?.handle || '',
      observedVia: 'participant-list',
    });
  }
  for (const { message, raw } of rows) {
    if (!message.senderId) continue;
    const existing = merged.get(message.senderId);
    const displayName = String(raw?.senderName ?? '');
    merged.set(message.senderId, {
      sourceUserId: message.senderId,
      displayName: displayName || existing?.displayName || '',
      handle: existing?.handle || '',
      observedVia: 'message-sender',
    });
  }
  return [...merged.values()];
}

/**
 * Whether a chat has moved since its stored watermark. Three distinct states,
 * never collapsed:
 *   - no cursor row at all → never swept, always sweep;
 *   - a row with no watermark → sweep only once the chat reports activity;
 *   - both present → strictly newer wins.
 */
export function chatNeedsSweep(chat, stored) {
  if (!stored) return true;
  if (!stored.lastActivity) return Boolean(chat?.lastActivity);
  if (!chat?.lastActivity) return false;
  return new Date(chat.lastActivity).getTime() > new Date(stored.lastActivity).getTime();
}

export function candidateOutranks(cur, cand) {
  const curObs = epochMs(cur.observedAt);
  const candObs = epochMs(cand.observedAt);
  if (cand.unsentAt) return candObs >= curObs;
  if (cur.unsentAt) return false;
  const curEdited = epochMs(cur.editedAt);
  const candEdited = epochMs(cand.editedAt);
  if (candEdited < curEdited) return false;
  return (Boolean(cand.editedAt) && candEdited > curEdited) || candObs >= curObs;
}

export function mergeAttachmentsByIdx(baseAttachments, nextAttachments) {
  if (!nextAttachments.length) return baseAttachments;
  if (!baseAttachments.length) return nextAttachments;
  const byIdx = new Map(baseAttachments.map((att) => [att.idx, att]));
  for (const att of nextAttachments) {
    const prev = byIdx.get(att.idx);
    if (!prev) {
      byIdx.set(att.idx, att);
      continue;
    }
    const replaced = Boolean(att.mxcId && prev.mxcId && prev.mxcId !== att.mxcId);
    byIdx.set(att.idx, {
      idx: att.idx,
      mxcId: att.mxcId ?? prev.mxcId,
      mimeType: replaced ? att.mimeType : (att.mimeType || prev.mimeType),
      byteLength: replaced ? att.byteLength : (att.byteLength ?? prev.byteLength),
      fileName: replaced ? att.fileName : (att.fileName || prev.fileName),
      width: replaced ? att.width : (att.width ?? prev.width),
      height: replaced ? att.height : (att.height ?? prev.height),
    });
  }
  return [...byIdx.values()];
}

export function mergeMirroredEntry(current, candidate) {
  const cur = current.message;
  const cand = candidate.message;
  if (!candidateOutranks(cur, cand)) return current;
  const isTombstone = Boolean(cur.unsentAt || cand.unsentAt);
  return {
    message: {
      id: cur.id,
      senderId: cand.senderId || cur.senderId,
      body: isTombstone ? cur.body : (cand.body || cur.body),
      sentAt: cand.sentAt ?? cur.sentAt,
      editedAt: maxIso(cur.editedAt, cand.editedAt),
      unsentAt: cur.unsentAt ?? cand.unsentAt,
      sortKey: cand.sortKey || cur.sortKey,
      isSender: cur.isSender || cand.isSender,
      observedAt: maxIso(cur.observedAt, cand.observedAt),
    },
    attachments: cand.unsentAt
      ? []
      : mergeAttachmentsByIdx(current.attachments || [], candidate.attachments || []),
  };
}

export function deduplicateMessageRows(rows) {
  const byId = new Map();
  for (const row of rows) {
    const entry = { message: row.message, attachments: row.attachments || [] };
    const existing = byId.get(entry.message.id);
    byId.set(entry.message.id, existing ? mergeMirroredEntry(existing, entry) : entry);
  }
  return [...byId.values()];
}

// Mirror the non-observed_at merge rules of MESSAGE_UPSERT_CONFLICT_SQL so
// unchanged or stale re-observations skip redundant writes and invalidations.
export function hasMessageRowChange(existingRow, message) {
  const existingMsg = {
    id: existingRow.id,
    senderId: existingRow.sender_id ?? '',
    body: existingRow.body ?? '',
    sentAt: toIsoOrNull(existingRow.sent_at),
    editedAt: toIsoOrNull(existingRow.edited_at),
    unsentAt: toIsoOrNull(existingRow.unsent_at),
    sortKey: existingRow.sort_key ?? '',
    isSender: existingRow.is_sender === true,
    observedAt: toIsoOrNull(existingRow.observed_at),
  };
  if (!candidateOutranks(existingMsg, message)) return { canApply: false, changed: false };
  const changed = (
    (Boolean(message.senderId) && message.senderId !== existingMsg.senderId)
    || (!message.unsentAt && !existingMsg.unsentAt && Boolean(message.body) && message.body !== existingMsg.body)
    || (message.sentAt !== null && message.sentAt !== existingMsg.sentAt)
    || (Boolean(message.editedAt) && (!existingMsg.editedAt || epochMs(message.editedAt) > epochMs(existingMsg.editedAt)))
    || (!existingMsg.unsentAt && Boolean(message.unsentAt))
    || (Boolean(message.sortKey) && message.sortKey !== existingMsg.sortKey)
    || (!existingMsg.isSender && message.isSender === true)
  );
  return { canApply: true, changed };
}

// Mirror ATTACHMENT_UPSERT_CONFLICT_SQL: BIGINT byte_length arrives from pg as
// a string, and downloaded attachments keep their measured local size.
export function hasAttachmentRowsChange(existingRows, attachments) {
  const byIdx = new Map(existingRows.map((row) => [toIntOrNull(row.idx), row]));
  for (const att of attachments) {
    const prev = byIdx.get(att.idx);
    if (!prev) return true;
    const prevMxcId = prev.mxc_id ?? null;
    if (att.mxcId && att.mxcId !== prevMxcId) return true;
    if (att.mimeType && att.mimeType !== (prev.mime_type ?? '')) return true;
    if (att.fileName && att.fileName !== (prev.file_name ?? '')) return true;
    const prevByteLength = prev.byte_length === null || prev.byte_length === undefined
      ? null
      : toIntOrNull(Number(prev.byte_length));
    const preservesLocalBytes = prev.local_path != null && prevByteLength !== null;
    if (!preservesLocalBytes && att.byteLength !== null && att.byteLength !== prevByteLength) return true;
    if (att.width !== null && att.width !== toIntOrNull(prev.width)) return true;
    if (att.height !== null && att.height !== toIntOrNull(prev.height)) return true;
  }
  return false;
}
