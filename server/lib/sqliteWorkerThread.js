/**
 * Worker thread for synchronous `node:sqlite` queries and binary blob decoding.
 *
 * Apple Messages (`chat.db`) and AddressBook (`AddressBook-v22.abcddb`) are
 * always opened `{ readOnly: true }`. Antigravity conversation DBs are read
 * only from the caller's private scratch copy.
 */
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import { appleDateToDate, resolveMessageText } from './messages/imessageText.js';
import { decodeMessage } from './protobufWire.js';

// Antigravity CLI conversation DB `steps.metadata`: 1 = created (Timestamp),
// 9 = usage. Usage input excludes the cache read; output includes thinking.
const AGY_STEP_METADATA = {
  created: { no: 1, type: 'message', schema: { seconds: { no: 1, type: 'varint' } } },
  usage: {
    no: 9,
    type: 'message',
    schema: {
      input: { no: 2, type: 'varint' },
      output: { no: 3, type: 'varint' },
      cacheWrite: { no: 4, type: 'varint' },
      cacheRead: { no: 5, type: 'varint' },
    },
  },
};

function serializeError(err) {
  return {
    message: err?.message || String(err),
    ...(err?.code !== undefined ? { code: err.code } : {}),
    ...(err?.errcode !== undefined ? { errcode: err.errcode } : {}),
    ...(err?.errstr !== undefined ? { errstr: err.errstr } : {}),
  };
}

function isContactsPermissionError(err) {
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return true;
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('unable to open')
    || msg.includes('not authorized')
    || msg.includes('operation not permitted');
}

function imessageCheckSetup({ dbPath }) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT COUNT(*) AS n FROM message').get();
    return { messageCount: Number(row?.n || 0) };
  } finally {
    try { db?.close(); } catch { /* already closed / never opened */ }
  }
}

function imessageReadMessages({ dbPath, cursorRowid, limit, recentInbox = false }) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const selection = recentInbox
      ? "m.is_from_me = 0 AND m.service = 'iMessage' AND COALESCE(m.associated_message_type, 0) = 0 AND m.ROWID > ? ORDER BY m.ROWID DESC"
      : 'm.ROWID > ? ORDER BY m.ROWID ASC';
    const partRows = recentInbox ? [] : db.prepare(
      `SELECT c.guid AS chat_guid, h.id AS handle
         FROM chat c
         JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
         JOIN handle h ON h.ROWID = chj.handle_id`,
    ).all();
    const participantsByChat = new Map();
    for (const r of partRows) {
      if (!r.chat_guid || !r.handle) continue;
      const list = participantsByChat.get(r.chat_guid) || [];
      list.push(r.handle);
      participantsByChat.set(r.chat_guid, list);
    }

    // `m.date` is nanoseconds since 2001 on modern macOS — CAST to TEXT so
    // node:sqlite returns a decimal string without ERR_OUT_OF_RANGE.
    const rows = db.prepare(
      `SELECT m.ROWID AS rowid, m.guid, CAST(m.date AS TEXT) AS date, m.text, m.attributedBody,
              m.is_from_me AS is_from_me, m.service, m.associated_message_type AS assoc_type,
              h.id AS handle,
              c.guid AS chat_guid, c.display_name AS chat_name, c.chat_identifier
         FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
         LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE ${selection}
        LIMIT ?`,
    ).all(cursorRowid, limit);

    let maxRowid = cursorRowid;
    let decodeFailures = 0;
    const messages = [];
    for (const row of rows) {
      const rowid = Number(row.rowid);
      if (rowid > maxRowid) maxRowid = rowid;
      const at = appleDateToDate(row.date);
      if (!at) continue;
      const { text, decodeFailed } = resolveMessageText(row);
      if (decodeFailed) decodeFailures += 1;
      const chatGuid = row.chat_guid || null;
      const participants = chatGuid ? (participantsByChat.get(chatGuid) || []) : [];
      if (participants.length === 0 && row.handle) participants.push(row.handle);
      messages.push({
        guid: row.guid,
        rowid,
        at,
        text,
        isFromMe: Number(row.is_from_me) === 1,
        handle: row.handle || '',
        chatGuid,
        chatName: row.chat_name || row.chat_identifier || '',
        service: row.service || null,
        associatedType: Number(row.assoc_type) || 0,
        participants,
      });
    }
    return { messages, maxRowid, scanned: rows.length, decodeFailures };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function imessageVerifyReplyTarget({ dbPath, chatId, messageGuid }) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const reply = db.prepare(`
      SELECT h.id AS handle FROM chat c
      JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
      JOIN message m ON m.ROWID = cmj.message_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE c.guid = ? AND m.guid = ? AND m.service = 'iMessage' AND m.is_from_me = 0
    `).get(chatId, messageGuid);
    if (!reply) return { reply: null, lastRow: 0 };
    const lastRow = db.prepare('SELECT COALESCE(MAX(ROWID), 0) AS rowid FROM message').get().rowid;
    return { reply: { handle: reply.handle }, lastRow };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function imessageFindSentMatches({ dbPath, lastRow, chatId, body }) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT m.guid, m.text, m.attributedBody FROM message m
      JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
      JOIN chat c ON c.ROWID = cmj.chat_id
      WHERE m.ROWID > ? AND c.guid = ? AND m.is_from_me = 1
        AND m.service = 'iMessage' AND m.is_sent = 1 AND COALESCE(m.error, 0) = 0
        AND COALESCE(m.associated_message_type, 0) = 0
    `).all(lastRow, chatId);
    const guids = rows
      .filter((row) => row.guid && resolveMessageText(row, { trim: false }).text === body)
      .map((row) => row.guid);
    return { guids };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

const RESPONSE_CHUNK_SIZE = 500;
const yieldChunk = () => delay(1);

async function postChunkedArray(id, items, { chunkKey = null, meta = null } = {}) {
  if (items.length <= RESPONSE_CHUNK_SIZE) {
    const result = chunkKey ? { ...meta, [chunkKey]: items } : items;
    parentPort.postMessage({ id, result });
    return;
  }
  for (let i = 0; i < items.length; i += RESPONSE_CHUNK_SIZE) {
    parentPort.postMessage({ id, chunk: items.slice(i, i + RESPONSE_CHUNK_SIZE) });
    if (i + RESPONSE_CHUNK_SIZE < items.length) await yieldChunk();
  }
  parentPort.postMessage({ id, result: meta, chunkKey });
}

function contactsReadAddressBookDb({ dbPath, scrubbedPath, countOnly = false }) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    return { ok: false, path: dbPath, error: err?.message || String(err), permission: isContactsPermissionError(err), contacts: [], rawContactCount: 0 };
  }
  try {
    const tables = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ZABCDRECORD','ZABCDPHONENUMBER','ZABCDEMAILADDRESS')`,
    ).all().map((r) => r.name);
    if (!tables.includes('ZABCDRECORD')) {
      return { ok: true, path: dbPath, contacts: [], rawContactCount: 0, empty: true };
    }

    const records = db.prepare(
      `SELECT Z_PK AS pk, ZUNIQUEID AS unique_id,
              ZFIRSTNAME AS first_name, ZLASTNAME AS last_name,
              ZMIDDLENAME AS middle_name, ZNICKNAME AS nickname,
              ZORGANIZATION AS organization, ZNAME AS name
         FROM ZABCDRECORD`,
    ).all();

    const phonesByOwner = new Map();
    if (tables.includes('ZABCDPHONENUMBER')) {
      const phoneRows = db.prepare(
        `SELECT ZOWNER AS owner, ZFULLNUMBER AS full_number FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL AND ZFULLNUMBER <> ''`,
      ).all();
      for (const r of phoneRows) {
        const list = phonesByOwner.get(r.owner) || [];
        list.push(String(r.full_number));
        phonesByOwner.set(r.owner, list);
      }
    }

    const emailsByOwner = new Map();
    if (tables.includes('ZABCDEMAILADDRESS')) {
      const emailRows = db.prepare(
        `SELECT ZOWNER AS owner, ZADDRESS AS address FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL AND ZADDRESS <> ''`,
      ).all();
      for (const r of emailRows) {
        const list = emailsByOwner.get(r.owner) || [];
        list.push(String(r.address));
        emailsByOwner.set(r.owner, list);
      }
    }

    const idPrefix = scrubbedPath ?? dbPath;
    const contacts = [];
    let rawContactCount = 0;
    for (const r of records) {
      const phones = phonesByOwner.get(r.pk) || [];
      const emails = emailsByOwner.get(r.pk) || [];
      if (!r.first_name && !r.last_name && !r.organization && !r.nickname && !r.name
        && phones.length === 0 && emails.length === 0) {
        continue;
      }
      rawContactCount += 1;
      if (countOnly) continue;
      contacts.push({
        id: r.unique_id || `ab:${idPrefix}:${r.pk}`,
        uniqueId: r.unique_id || `ab:${r.pk}`,
        firstName: r.first_name,
        lastName: r.last_name,
        middleName: r.middle_name,
        nickname: r.nickname,
        organization: r.organization,
        name: r.name,
        phones,
        emails,
      });
    }
    return { ok: true, path: dbPath, contacts, rawContactCount };
  } catch (err) {
    return { ok: false, path: dbPath, error: err?.message || String(err), permission: isContactsPermissionError(err), contacts: [], rawContactCount: 0 };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function agyReadSteps({ dbPath, maxMetadataBytes }) {
  const db = new DatabaseSync(dbPath);
  const steps = [];
  try {
    // iterate() keeps one step blob resident at a time instead of all of them.
    for (const { metadata } of db.prepare('SELECT metadata FROM steps WHERE length(metadata) <= ? ORDER BY idx').iterate(maxMetadataBytes)) {
      if (!metadata) continue;
      const { created, usage } = decodeMessage(AGY_STEP_METADATA, metadata);
      const ms = Number(created?.seconds) * 1000;
      if (usage && Number.isFinite(ms)) steps.push({ ms, usage });
    }
  } finally {
    db.close();
  }
  return steps;
}

const OPS = {
  'imessage:checkSetup': imessageCheckSetup,
  'imessage:readMessages': imessageReadMessages,
  'imessage:verifyReplyTarget': imessageVerifyReplyTarget,
  'imessage:findSentMatches': imessageFindSentMatches,
  'contacts:readAddressBookDb': contactsReadAddressBookDb,
  'agy:readSteps': agyReadSteps,
};

parentPort.on('message', async ({ id, op, payload }) => {
  try {
    const handler = OPS[op];
    if (!handler) throw Object.assign(new Error(`Unknown SQLite worker op: ${op}`), { code: 'UNKNOWN_SQLITE_OP' });
    const result = handler(payload);
    if (op === 'imessage:readMessages') {
      const { messages, ...meta } = result;
      await postChunkedArray(id, messages, { chunkKey: 'messages', meta });
    } else if (op === 'contacts:readAddressBookDb' && result.ok && result.contacts.length > RESPONSE_CHUNK_SIZE) {
      const { contacts, ...meta } = result;
      await postChunkedArray(id, contacts, { chunkKey: 'contacts', meta });
    } else if (op === 'agy:readSteps') {
      await postChunkedArray(id, result);
    } else {
      parentPort.postMessage({ id, result });
    }
  } catch (err) {
    parentPort.postMessage({ id, error: serializeError(err) });
  }
});
