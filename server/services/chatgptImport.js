/**
 * ChatGPT Import Service
 *
 * Parses ChatGPT data exports and imports them as Brain Memory entries. Full
 * conversation transcripts are also archived to
 * `data/brain/imports/chatgpt/<conversation-id>.json` so the original structure
 * (mapping tree, model, citations) and a rich markdown transcript are preserved
 * for the in-app conversation viewer.
 *
 * Two upload shapes are supported:
 *   - The legacy single `conversations.json` (parsed in the browser, POSTed as
 *     JSON). It holds no assets, so an image/audio part links the file an earlier
 *     ZIP import stored, or renders as `[image]` / `[audio]`.
 *   - The modern multi-file ZIP export (streamed up whole, extracted server-
 *     side by `chatgptZipImport.js`). That path passes an `assetResolver` so
 *     image/audio/file parts render as inline markdown (`![name](url)`,
 *     `[🔊 audio](url)`, `[📎 file](url)`) pointing at the extracted assets.
 *
 * `parseExport` / `summarizeConversation` / `extractMessages` all accept an
 * optional `{ assetResolver }`; when omitted they behave exactly as before.
 */

import { join } from 'node:path';
import { CHATGPT_ROLE_LABELS, OWN_WRITING_MIN_WORDS, stripChatgptCitations } from '../lib/chatgptText.js';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { atomicWrite, ensureDir, PATHS, tryReadFile, safeJSONParse, safeDate } from '../lib/fileUtils.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { countWords } from '../lib/textUtils.js';
import { BRAIN_ENTITY_TYPES } from './brain/brainEvents.js';
import { createMemoryEntry, updateWith, query as queryBrain } from './brain/brainStorage.js';
import { updateConversationText } from './brain/conversationText.js';
import { chatgptArchiveRoot, isArchiveName } from './chatgptArchive.js';

const MAX_MEMORY_CONTENT = 9800;
const CUT_NOTE = '…(transcript truncated — open the full conversation to see everything)';
const MAX_TITLE_LEN = 200;
const MAX_TAG_LEN = 50;
const sanitizeTag = (s) => String(s || '')
  .toLowerCase()
  .replace(/[^a-z0-9-_]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, MAX_TAG_LEN);

const cleanTitle = (s, fallback = 'Untitled conversation') => {
  const trimmed = String(s || '').trim();
  if (!trimmed) return fallback;
  return trimmed.length > MAX_TITLE_LEN ? `${trimmed.slice(0, MAX_TITLE_LEN - 1)}…` : trimmed;
};

/**
 * Normalize a ChatGPT asset pointer to its bare file id. Pointers appear as
 * `file-service://file-XXX`, `sediment://file_HASH`, or (in `attachments`) a
 * bare `file-XXX` id. The matching on-disk asset is `<id>.dat`.
 */
export const assetPointerId = (pointer) => String(pointer || '')
  .replace(/^file-service:\/\//, '')
  .replace(/^sediment:\/\//, '')
  .trim();

const escapeMd = (s) => String(s || '').replace(/([\\`*_[\]()])/g, '\\$1');

/**
 * Render one message part to markdown text. `assetResolver(pointer)` returns
 * `{ url, name, mime } | null` for an extracted asset (ZIP path), or is null
 * (legacy JSON path) — in which case asset parts degrade to `[image]` etc.
 * `renderedIds` collects the asset ids we inlined so `extractMessages` can
 * avoid double-listing them in the message's attachment footer.
 */
const partToText = (part, assetResolver, renderedIds) => {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object') return '';

  const ct = part.content_type;

  // Spoken-turn transcript text — render the words, not a placeholder.
  if (ct === 'audio_transcription' && typeof part.text === 'string') return part.text;

  if (ct === 'image_asset_pointer') {
    const resolved = assetResolver?.(part.asset_pointer);
    if (resolved?.url) {
      if (renderedIds) renderedIds.add(assetPointerId(part.asset_pointer));
      return `\n\n![${escapeMd(resolved.name || 'image')}](${resolved.url})\n`;
    }
    return '[image]';
  }

  if (ct === 'audio_asset_pointer') {
    const resolved = assetResolver?.(part.asset_pointer);
    if (resolved?.url) {
      if (renderedIds) renderedIds.add(assetPointerId(part.asset_pointer));
      return `[🔊 ${escapeMd(resolved.name || 'audio')}](${resolved.url})`;
    }
    return '[audio]';
  }

  if (ct === 'real_time_user_audio_video_asset_pointer') {
    const resolved = assetResolver?.(part.asset_pointer);
    if (resolved?.url) {
      if (renderedIds) renderedIds.add(assetPointerId(part.asset_pointer));
      return `[🎙️ ${escapeMd(resolved.name || 'voice message')}](${resolved.url})`;
    }
    return '[voice message]';
  }

  if (typeof part.text === 'string') return part.text;
  if (ct) return `[${ct}]`;
  return '';
};

/**
 * Reduce a single message's `content.parts` array into a plain text / markdown
 * string. Returns `{ text, renderedIds }` so the caller can dedupe attachments.
 */
const renderParts = (parts, assetResolver) => {
  const renderedIds = new Set();
  if (!Array.isArray(parts)) return { text: '', renderedIds };
  const text = parts
    .map((part) => partToText(part, assetResolver, renderedIds))
    .filter(Boolean)
    .join('\n');
  return { text, renderedIds };
};

// Kept for back-compat with the existing unit tests (`__test.partsToText`).
const partsToText = (parts) => renderParts(parts, null).text;

/**
 * Render a message's `metadata.attachments` (files the user attached) as a
 * markdown footer of links — skipping any already inlined as image parts.
 * Non-image attachments (PDFs, docs, spreadsheets) only appear here, never as
 * parts, so this is the only place they surface.
 */
const renderAttachments = (msg, assetResolver, renderedIds) => {
  const attachments = msg?.metadata?.attachments;
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const links = [];
  for (const att of attachments) {
    const id = att?.id;
    if (!id || renderedIds.has(id)) continue;
    const resolved = assetResolver?.(id);
    if (resolved?.url) {
      const icon = (resolved.mime || att.mime_type || '').startsWith('image/') ? '🖼️' : '📎';
      links.push(`[${icon} ${escapeMd(att.name || resolved.name || 'file')}](${resolved.url})`);
    }
  }
  return links.length ? `\n\n${links.join('\n')}` : '';
};

/**
 * Walk the `mapping` tree of a conversation from `current_node` back to the
 * root, then reverse — that path is the visible conversation thread (ChatGPT
 * mappings can include alternate branches from edits/regenerations).
 */
export function extractMessages(conversation, { assetResolver = null } = {}) {
  if (!conversation || typeof conversation !== 'object') return [];
  const mapping = conversation.mapping || {};
  const seen = new Set();
  const path = [];
  let nodeId = conversation.current_node;
  while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
    seen.add(nodeId);
    path.push(mapping[nodeId]);
    nodeId = mapping[nodeId].parent;
  }
  path.reverse();

  const messages = [];
  for (const node of path) {
    const msg = node.message;
    if (!msg) continue;
    const role = msg.author?.role;
    if (!role || role === 'system') continue;
    const { text: partsText, renderedIds } = renderParts(msg.content?.parts, assetResolver);
    const attachmentText = renderAttachments(msg, assetResolver, renderedIds);
    const text = stripChatgptCitations(`${partsText}${attachmentText}`);
    if (!text.trim()) continue;
    messages.push({
      id: msg.id || node.id,
      role,
      text,
      createTime: typeof msg.create_time === 'number' ? msg.create_time : null
    });
  }
  return messages;
}

/**
 * Render an array of {role,text} messages as a markdown-ish transcript.
 */
export function formatTranscript(messages) {
  return messages
    .map((m) => `**${CHATGPT_ROLE_LABELS[m.role] || m.role}**:\n${m.text}`)
    .join('\n\n---\n\n');
}

const epochToISO = (epoch) => {
  if (typeof epoch !== 'number' || !isFinite(epoch) || epoch <= 0) return null;
  return new Date(epoch * 1000).toISOString();
};

/**
 * Build a lightweight summary record for a parsed conversation.
 */
export function summarizeConversation(conversation, { assetResolver = null } = {}) {
  const messages = extractMessages(conversation, { assetResolver });
  const userMessages = messages.filter((m) => m.role === 'user').length;
  const assistantMessages = messages.filter((m) => m.role === 'assistant').length;
  const transcript = formatTranscript(messages);
  // Count inlined assets (markdown image embeds + asset link icons) for the
  // preview/summary so the wizard can report "N conversations, M assets".
  const assetCount = (transcript.match(/!\[[^\]]*\]\([^)]+\)|\[(?:🔊|🎙️|🖼️|📎)[^\]]*\]\([^)]+\)/g) || []).length;
  return {
    id: conversation.id || conversation.conversation_id || null,
    title: cleanTitle(conversation.title),
    createTime: epochToISO(conversation.create_time),
    updateTime: epochToISO(conversation.update_time),
    messageCount: messages.length,
    userMessages,
    assistantMessages,
    charCount: transcript.length,
    assetCount,
    gizmoId: conversation.gizmo_id || null,
    messages,
    transcript
  };
}

/**
 * Parse a raw conversations payload into analysis + per-conversation summaries.
 * Accepts: a top-level array of conversations, an object with a `conversations`
 * array (legacy single-file `conversations.json`), OR an object with a
 * `conversationFiles` array of already-parsed JSON payloads (the multi-file ZIP
 * path, where each `conversations-NNN.json` is its own array/object).
 */
export function parseExport(raw, { assetResolver = null } = {}) {
  let conversations;
  if (Array.isArray(raw)) {
    conversations = raw;
  } else if (raw && Array.isArray(raw.conversations)) {
    conversations = raw.conversations;
  } else if (raw && Array.isArray(raw.conversationFiles)) {
    // Multi-file export: flatten every shard into one conversation list.
    conversations = raw.conversationFiles.flatMap((shard) =>
      Array.isArray(shard) ? shard : (Array.isArray(shard?.conversations) ? shard.conversations : []));
  } else {
    return { ok: false, error: 'Expected an array of conversations or an object with a "conversations" array.' };
  }

  if (conversations.length === 0) {
    return { ok: false, error: 'No conversations found in the upload.' };
  }

  const summaries = [];
  let totalMessages = 0;
  let totalChars = 0;
  let totalAssets = 0;
  let earliest = null;
  let latest = null;
  const gizmos = new Set();

  for (const c of conversations) {
    const s = summarizeConversation(c, { assetResolver });
    summaries.push(s);
    totalMessages += s.messageCount;
    totalChars += s.charCount;
    totalAssets += s.assetCount;
    if (s.gizmoId) gizmos.add(s.gizmoId);
    if (s.createTime && (!earliest || s.createTime < earliest)) earliest = s.createTime;
    if (s.updateTime && (!latest || s.updateTime > latest)) latest = s.updateTime;
  }

  return {
    ok: true,
    summary: {
      totalConversations: summaries.length,
      totalMessages,
      totalChars,
      totalAssets,
      earliest,
      latest,
      gizmoCount: gizmos.size
    },
    conversations: summaries
  };
}

/**
 * Strip the heavy transcript/messages fields so the preview payload sent to
 * the client stays small for large exports.
 */
export function stripPreview(parsed) {
  if (!parsed?.ok) return parsed;
  return {
    ok: true,
    summary: parsed.summary,
    conversations: parsed.conversations.map(({ messages, transcript, ...rest }) => rest)
  };
}

const safeFilename = (s) => String(s || 'conversation')
  .replace(/[^a-zA-Z0-9-_]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 80) || 'conversation';

/**
 * Read one archived conversation transcript by its archive filename (the
 * `sourceRef` stored on a chatgpt-import Memory entry). Returns null if the
 * name escapes the archive dir or the file is missing — the conversation
 * viewer falls back to the truncated Memory `content` in that case.
 */
export async function readArchivedConversation(archiveName) {
  const name = String(archiveName || '');
  if (!isArchiveName(name)) return null;
  const raw = await tryReadFile(join(chatgptArchiveRoot(), name));
  if (!raw) return null;
  return safeJSONParse(raw, null, { allowArray: false });
}

/**
 * The names of imported files that a text links (`/data/brain-imports/<assetId><ext>`, see
 * chatgptZipImport.js). A link can end in any other character, or in a full stop.
 */
const linkedAssetNames = (text) => [...text.matchAll(/\/data\/brain-imports\/([\w.-]+)/g)].map(([, name]) => name.replace(/\.+$/, ''));

const ignoreMissing = (fallback) => (err) => {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return fallback;
  throw err;
};
const listPaths = async (dir) => (await readdir(dir).catch(ignoreMissing([]))).map((name) => join(dir, name));
const listRecordPaths = async (type) => (await listPaths(join(PATHS.brain, type))).map((dir) => join(dir, 'index.json'));

/**
 * Delete the archived transcript and the images, audio and files of a conversation that was
 * deleted on this machine or on another one, and nothing that is still in use:
 *   - The archive stays while another memory names it. Installs that imported the same export
 *     twice before imports were matched by conversation id can hold such a pair.
 *   - An asset stays while any other Brain record, archive or Writers Room draft links it.
 *     ChatGPT reuses an asset id across conversations, and the user can paste a link anywhere.
 *     An archive counts without its memory: it can be the only full copy of a conversation.
 *
 * The files are read as text: a damaged record still counts, and a file that cannot be read stops
 * the removal, because it could link anything. `keepAssets` leaves every asset in place, for a
 * conversation whose text lives on in a Writers Room draft.
 *
 * The archive goes last, because it names the assets: after a failure or a stop, the same call
 * finishes the work.
 */
export async function deleteMemoryAssets({ id, sourceRef, content }, { keepAssets = false } = {}) {
  const ref = String(sourceRef || '');
  const archivePath = isArchiveName(ref) ? join(chatgptArchiveRoot(), ref) : null;
  const archive = archivePath && await readFile(archivePath, 'utf8').catch(ignoreMissing(null));
  const stored = new Set(keepAssets ? [] : await readdir(PATHS.brainImportAssets).catch(ignoreMissing([])));
  const linked = new Set(linkedAssetNames(`${content ?? ''}\n${archive ?? ''}`).filter((name) => stored.has(name)));
  // A machine that did not import the conversation has neither, and need not read anything else.
  if (archive === null && !linked.size) return;

  const readEach = (paths, visit) => mapWithConcurrency(paths, 16, async (path) => {
    visit(await readFile(path, 'utf8').catch(ignoreMissing('')));
  });
  const keepLinked = (text) => {
    for (const name of linked) if (text.includes(`/${name}`)) linked.delete(name);
  };
  let archiveInUse = false;
  const ownRecord = join(PATHS.brain, 'memories', id, 'index.json');
  await readEach((await listRecordPaths('memories')).filter((path) => path !== ownRecord), (text) => {
    archiveInUse ||= text.includes(`"${ref}"`);
    keepLinked(text);
  });
  if (linked.size) {
    const works = await listPaths(join(PATHS.data, 'writers-room', 'works'));
    const users = await Promise.all([
      ...BRAIN_ENTITY_TYPES.filter((type) => type !== 'memories').map(listRecordPaths),
      listPaths(chatgptArchiveRoot()),
      ...works.map((work) => listPaths(join(work, 'drafts'))),
    ]);
    await readEach(users.flat().filter((path) => archiveInUse || path !== archivePath), keepLinked);
  }

  const removed = await Promise.allSettled([...linked].map((name) => unlink(join(PATHS.brainImportAssets, name)).catch(ignoreMissing())));
  const failure = removed.find(({ status }) => status === 'rejected');
  if (failure) throw failure.reason;
  if (linked.size) console.log(`🧠 Removed ${linked.size} orphaned import asset(s) for memory ${id}`);
  if (archive !== null && !archiveInUse) {
    await unlink(archivePath).catch(ignoreMissing());
    // Never rejects. Rows left by a failure or a stop here go with the next fill.
    await updateConversationText([ref]);
  }
}

/**
 * The archive filename (and therefore the `sourceRef` a Memory entry carries)
 * for one conversation summary. Deterministic when `summary.id` is present —
 * that's the ChatGPT-assigned conversation id, so re-importing the same
 * export (or a newer export that overlaps it) resolves to the same name and
 * `importConversations` can upsert instead of duplicating. A summary with no
 * id (malformed export row) falls back to a timestamp, which is NOT stable
 * across calls — such a conversation always imports as new.
 */
const conversationArchiveName = (summary) => `${safeFilename(summary.id || `conv-${Date.now()}`)}.json`;

/**
 * Persist one conversation's full transcript + structured messages to the
 * import archive directory.
 */
async function archiveConversation(summary, fname = conversationArchiveName(summary)) {
  await ensureDir(chatgptArchiveRoot());
  const filePath = join(chatgptArchiveRoot(), fname);
  const payload = {
    id: summary.id || `conv-${Date.now()}`,
    title: summary.title,
    createTime: summary.createTime,
    updateTime: summary.updateTime,
    messageCount: summary.messageCount,
    assetCount: summary.assetCount,
    gizmoId: summary.gizmoId,
    messages: summary.messages,
    transcript: summary.transcript,
    importedAt: new Date().toISOString()
  };
  await atomicWrite(filePath, payload);
  return fname;
}

const fullContent = (summary) => {
  const header = [
    `Source: ChatGPT export`,
    summary.createTime ? `Started: ${summary.createTime}` : null,
    summary.updateTime ? `Updated: ${summary.updateTime}` : null,
    `Messages: ${summary.messageCount}`,
    summary.assetCount ? `Assets: ${summary.assetCount}` : null
  ].filter(Boolean).join('\n');
  return `${header}\n\n${summary.transcript}`;
};

const buildContent = (summary) => {
  const combined = fullContent(summary);
  if (combined.length <= MAX_MEMORY_CONTENT) return combined;
  return `${combined.slice(0, MAX_MEMORY_CONTENT - 80).trimEnd()}\n\n${CUT_NOTE}`;
};

// The revision an entry was imported from. Imports before `sourceUpdatedAt` existed name it only in their text.
// Without it, importing the same export again would replace the user's edits to every such entry.
const importedRevision = (memory) => safeDate(memory.sourceUpdatedAt
  ?? memory.content?.match(/^Updated: (\d{4}-\d\d-\d\dT[\d:.]+Z)$/m)?.[1]);

// The header `fullContent` writes before the transcript.
const CONTENT_HEADER = /^Source: ChatGPT export\n(?:Started: \S+\n)?(?:Updated: \S+\n)?Messages: \d+\n(?:Assets: \d+\n)?\n/;

// A textarea saves CRLF as LF, also in a field the user did not change.
const toLF = (text) => String(text ?? '').replace(/\r\n?/g, '\n');

// True when `content` is an import's own text, cut or not, of a conversation that has since only grown.
const isEarlierImport = (content, transcript) => {
  const text = toLF(content);
  const header = text.match(CONTENT_HEADER)?.[0];
  if (!header) return false;
  const body = text.slice(header.length);
  const kept = (body.endsWith(CUT_NOTE) ? body.slice(0, -CUT_NOTE.length) : body).trimEnd();
  return kept !== '' && toLF(transcript).startsWith(kept);
};

/**
 * What a newer revision writes over an imported memory: a title or text the user changed stays.
 * `previous` is the archive from before this import. It tells what the earlier import stored only
 * when it is of the revision the memory names (archives do not sync to peers).
 */
const keepUserEdits = (memory, previous, summary, next) => {
  const archive = previous && safeDate(previous.updateTime) === importedRevision(memory) ? previous : null;
  const untouchedTitle = archive && memory.title === archive.title;
  const untouchedText = archive
    ? toLF(memory.content) === toLF(buildContent(archive))
    : isEarlierImport(memory.content, summary.transcript);
  return {
    ...next,
    title: untouchedTitle ? next.title : memory.title,
    content: untouchedText ? next.content : memory.content,
    tags: [...new Set([...(memory.tags || []), ...next.tags])]
  };
};

/**
 * The complete text of an imported conversation, for a caller that keeps or sends it.
 * A long conversation's memory holds only a shortened preview; the whole is in the archive.
 * A preview the user edited is their own text, so it comes first and the whole follows.
 * `cut` is true when this machine has no archive, or only one of an older revision
 * (archives do not sync to peers), so a part of the conversation is missing.
 */
export async function importedConversationText(memory) {
  const text = memory.content || '';
  if (!text.includes(CUT_NOTE)) return { text, cut: false };
  const archive = await readArchivedConversation(memory.sourceRef);
  if (!archive?.transcript) return { text, cut: true };
  const whole = fullContent(archive);
  const preview = toLF(text);
  const untouched = preview.endsWith(CUT_NOTE) && toLF(whole).startsWith(preview.slice(0, -CUT_NOTE.length).trimEnd());
  return { text: untouched ? whole : `${text}\n\n${whole}`, cut: safeDate(archive.updateTime) < importedRevision(memory) };
}

// Archive name → the word count of the user's longest message, valid while the file keeps its stamp.
const longestOwnMessage = new Map();

/**
 * Archive names of the conversations that hold the user's own writing, each with the word
 * count of their longest message. Read from the archives, not stored on the memory: a peer
 * without the archives could not fill the field, and the Brain checksums would never match.
 */
export async function listOwnWriting() {
  const names = await readdir(chatgptArchiveRoot()).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const counts = await mapWithConcurrency(names, 16, async (name) => {
    const info = await stat(join(chatgptArchiveRoot(), name)).catch(() => null);
    if (!info) return [name, 0];
    const stamp = `${info.mtimeMs}:${info.size}`;
    if (longestOwnMessage.get(name)?.stamp !== stamp) {
      const messages = (await readArchivedConversation(name))?.messages;
      const words = (Array.isArray(messages) ? messages : [])
        .reduce((most, m) => (m.role === 'user' ? Math.max(most, countWords(m.text)) : most), 0);
      longestOwnMessage.set(name, { stamp, words });
    }
    return [name, longestOwnMessage.get(name).words];
  });
  return new Map(counts.filter(([, words]) => words > OWN_WRITING_MIN_WORDS));
}

/**
 * Create a Brain Memory entry for each summarised conversation. Conversations
 * with zero messages are skipped (they appear in ChatGPT exports as empty
 * shells when the user starts a chat but never sends a message).
 *
 * Returns counts and per-conversation result records so the wizard can show
 * which entries were skipped/imported.
 */
export async function importConversations(parsed, options = {}) {
  if (!parsed?.ok) return { ok: false, error: parsed?.error || 'Invalid parsed payload' };

  const baseTags = (options.tags || ['chatgpt-import'])
    .map(sanitizeTag)
    .filter(Boolean);
  const skipEmpty = options.skipEmpty !== false;

  await ensureDir(chatgptArchiveRoot());

  // Upsert by conversation id (sourceRef == archive filename), keyed BEFORE the
  // loop so a re-import of the same export — or a newer export overlapping
  // it — updates the existing memory instead of creating a duplicate. See
  // `conversationArchiveName` for why a summary with no id can't be matched.
  const existingBySourceRef = new Map();
  for (const memory of await queryBrain('memories', { source: 'chatgpt-import' })) {
    if (memory.sourceRef) existingBySourceRef.set(memory.sourceRef, memory);
  }

  const results = [];
  const written = new Set();
  let imported = 0;
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  let archived = 0;

  for (const summary of parsed.conversations) {
    if (skipEmpty && summary.messageCount === 0) {
      results.push({ id: summary.id, title: summary.title, status: 'skipped', reason: 'empty' });
      skipped += 1;
      continue;
    }

    const archiveName = conversationArchiveName(summary);
    const existingMemory = existingBySourceRef.get(archiveName);
    const isNewer = existingMemory
      && safeDate(summary.updateTime) > importedRevision(existingMemory);

    if (existingMemory && !isNewer) {
      // The memory can be here with no archive, or an older one (it synced from another machine). The
      // same revision brings the full text back; an older export must not stand in for it.
      const sameRevision = safeDate(summary.updateTime) === importedRevision(existingMemory);
      const archive = sameRevision && await readArchivedConversation(archiveName);
      const isCurrent = archive && safeDate(archive.updateTime) >= safeDate(summary.updateTime);
      // The first import of this revision can have lacked files that are here now.
      const addsAssets = isCurrent && summary.assetCount > (archive.assetCount ?? 0);
      if (sameRevision && (!isCurrent || addsAssets)) {
        await withBackupAssetPublication(async () => {
          await archiveConversation(summary, archiveName);
          // Text that is not what the import wrote is the user's own edit, and stays.
          if (addsAssets) {
            await updateWith('memories', existingMemory.id, (fresh) => (
              toLF(fresh.content) === toLF(buildContent(archive)) ? { content: buildContent(summary) } : null
            ));
          }
        });
        written.add(archiveName);
        archived += 1;
      }
      results.push({
        id: summary.id,
        memoryId: existingMemory.id,
        title: summary.title,
        messageCount: summary.messageCount,
        assetCount: summary.assetCount,
        archiveName,
        status: addsAssets ? 'updated' : 'unchanged'
      });
      if (addsAssets) updated += 1;
      else unchanged += 1;
      continue;
    }

    archived += 1;
    written.add(archiveName);

    const tags = [
      ...baseTags,
      summary.gizmoId ? sanitizeTag(`gizmo-${summary.gizmoId}`) : null
    ].filter(Boolean);

    const memoryData = {
      title: summary.title,
      content: buildContent(summary),
      tags,
      source: 'chatgpt-import',
      sourceRef: archiveName,
      // Both source clocks are persisted so the memory list can order imports by
      // the original conversation recency (updateTime preferred) rather than the
      // shared bulk-import timestamp. See `memoryRecencyMs` in brainStorage.js.
      sourceCreatedAt: summary.createTime || null,
      sourceUpdatedAt: summary.updateTime || null
    };

    if (existingMemory) {
      // The archived transcript and the memory row that names it are one backup workflow. Both happen
      // inside the record's write queue, so the edits kept are those there at the time of the write.
      const entry = await withBackupAssetPublication(() => updateWith('memories', existingMemory.id, async (fresh) => {
        const previous = await readArchivedConversation(archiveName);
        await archiveConversation(summary, archiveName);
        return keepUserEdits(fresh, previous, summary, memoryData);
      }));
      if (!entry) {
        results.push({ id: summary.id, title: summary.title, status: 'skipped', reason: 'deleted' });
        skipped += 1;
        archived -= 1;
        continue;
      }
      results.push({
        id: summary.id,
        memoryId: entry.id,
        title: summary.title,
        messageCount: summary.messageCount,
        assetCount: summary.assetCount,
        archiveName,
        status: 'updated'
      });
      updated += 1;
      continue;
    }

    // The assets were extracted earlier and are named only by this row.
    const entry = await withBackupAssetPublication(async () => {
      await archiveConversation(summary, archiveName);
      return createMemoryEntry(memoryData);
    });

    results.push({
      id: summary.id,
      memoryId: entry.id,
      title: summary.title,
      messageCount: summary.messageCount,
      assetCount: summary.assetCount,
      archiveName,
      status: 'imported'
    });
    imported += 1;
  }

  await updateConversationText(written);

  return {
    ok: true,
    imported,
    updated,
    unchanged,
    skipped,
    archived,
    archiveDir: chatgptArchiveRoot(),
    results
  };
}

export const __test = { sanitizeTag, cleanTitle, partsToText, buildContent, assetPointerId };
