/**
 * Memory-item persistence: queued JSON file store and CRUD. Every mutator's
 * load → edit → save cycle runs under `queueMemoryWrite`.
 */

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite, PATHS, ensureDir, readJSONFile } from '../../../lib/fileUtils.js';
import { unreadableStoreError } from '../../../lib/jsonIo.js';
import { isPlainObject } from '../../../lib/objects.js';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import { defaultSchedule } from '../../../lib/spacedRepetition.js';
import { alignSheetToCues } from '../../../lib/lyricMarkers.js';
import { memoryLineText, normalizeRecall } from '../../../lib/post/postMemoryText.js';
import { scrubMemoryItemContent } from '../../postRunStore.js';
import { removeMemoryReviewEntries } from '../meatspacePostReview.js';
import { ELEMENTS_SONG } from './elementsSongSeed.js';
import { autoChunk, remapChunksAfterFilter } from './chunking.js';
import {
  computeOverallMastery,
  ensureMastery,
  ensureSchedule,
  isMemoryItemDue,
  scheduleSpotCheckAt,
  setAuditSchedule,
  targetMasteryEntries,
} from './mastery.js';

const MEATSPACE_DIR = PATHS.meatspace;
const MEMORY_ITEMS_FILE = join(MEATSPACE_DIR, 'post-memory-items.json');

// One queue for the whole store: every mutator's load → edit → save cycle runs
// under it so overlapping writes (e.g. the per-chunk submits of a spaced session)
// cannot each rewrite the other's result. Reads stay unqueued.
export const queueMemoryWrite = createFileWriteQueue();

export async function loadMemoryItems() {
  const data = await readJSONFile(MEMORY_ITEMS_FILE, { items: [] }, { allowArray: false, strict: true });
  if (!isPlainObject(data) || !Array.isArray(data.items)) {
    throw unreadableStoreError(MEMORY_ITEMS_FILE);
  }
  const items = data.items;

  // Ensure built-in Elements Song is always present and content stays current
  const existingIdx = items.findIndex(i => i.id === 'elements-song');
  if (existingIdx === -1) {
    items.unshift(structuredClone(ELEMENTS_SONG));
  } else {
    const existing = items[existingIdx];
    const fresh = structuredClone(ELEMENTS_SONG);
    fresh.mastery = existing.mastery || fresh.mastery;
    // Preserve the learned review schedule across content re-seeds (like mastery).
    if (existing.schedule) fresh.schedule = existing.schedule;
    fresh.updatedAt = existing.updatedAt;
    items[existingIdx] = fresh;
  }

  // Backfill a schedule on any item that predates spaced-repetition (built-in
  // or legacy custom items) so every item is schedulable + surfaces as due.
  for (const item of items) {
    ensureSchedule(item);
    ensureMastery(item);
  }

  return items;
}

export async function saveMemoryItems(items) {
  await ensureDir(MEATSPACE_DIR, { mode: 0o700 });
  await atomicWrite(MEMORY_ITEMS_FILE, { items }, { mode: 0o600, dirMode: 0o700 });
}

// =============================================================================
// MEMORY ITEMS CRUD
// =============================================================================

export async function getMemoryItems() {
  return loadMemoryItems();
}

export async function getMemoryItem(id) {
  const items = await loadMemoryItems();
  return items.find(i => i.id === id) || null;
}

export function createMemoryItem(data) {
  return queueMemoryWrite(() => createMemoryItemLocked(data));
}

const lineKeys = (lines) => lines.map(line => normalizeRecall(memoryLineText(line)));

/**
 * The sections of `content` carried over to edited `lines` that hold no break of
 * their own, as when a client sends back the lines it was given. A line stays in
 * the section of the line it was or replaces; an added line joins the one before
 * it. Null when the text is new.
 */
function carryChunks({ lines: before = [], chunks = [] }, lines) {
  const { toCue, anchors } = alignSheetToCues(lineKeys(lines), lineKeys(before));
  if (anchors === 0) return null;
  const owners = [];
  for (const at of toCue) {
    // Undefined is a line added at the very start, null a line no section covered.
    owners.push(at < 0 ? owners.at(-1) : chunks.find(({ lineRange: [start, end] }) => at >= start && at <= end) ?? null);
  }
  const first = owners.find(owner => owner !== undefined);
  const carried = chunks.flatMap((chunk) => {
    const own = owners.flatMap((owner, index) => ((owner === undefined ? first : owner) === chunk ? [index] : []));
    return own.length ? [{ ...chunk, lineRange: [own[0], own.at(-1)] }] : [];
  });
  return carried.length ? carried : null;
}

/**
 * Practice lines and their chunks from raw lines, in which a blank line ends a chunk.
 * `previous` is the content being replaced.
 */
function buildContent(lines, chunks, previous) {
  const rawLines = lines.map(line => ({
    text: memoryLineText(line),
    ...(line.elements ? { elements: line.elements } : {})
  }));
  const contentLines = rawLines.filter(line => line.text.trim().length > 0);
  if (!chunks && previous && !/\S\n\n+\S/.test(rawLines.map(line => line.text.trim()).join('\n'))) {
    const carried = carryChunks(previous, contentLines);
    if (carried) return { lines: contentLines, chunks: carried };
  }
  return {
    lines: contentLines,
    chunks: remapChunksAfterFilter(rawLines, contentLines, chunks || autoChunk(rawLines)),
  };
}

async function createMemoryItemLocked(data) {
  const items = await loadMemoryItems();
  // A track has one item: asking again returns it with its progress.
  const forTrack = data.trackId && items.find(i => i.trackId === data.trackId);
  if (forTrack) return forTrack;
  const now = new Date().toISOString();

  const item = {
    id: randomUUID(),
    title: data.title,
    type: data.type || 'text',
    builtin: false,
    ...(data.trackId ? { trackId: data.trackId } : {}),
    content: buildContent(data.lines || [], data.chunks),
    mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
    // Honor a client-provided schedule (e.g. importing an item with progress),
    // else stamp a fresh "due now" default.
    schedule: data.schedule || defaultSchedule(now),
    createdAt: now,
    updatedAt: now,
  };

  items.push(item);
  await saveMemoryItems(items);
  console.log(`🧠 Memory item created: ${item.id} (${item.content.lines.length} lines, ${item.content.chunks.length} chunks)`);
  return item;
}

// Recall evidence is server-recorded and absent from the update schema, so a
// caller replacing mastery must not erase it.
function replaceMastery(item, mastery) {
  const recallChecks = item.mastery?.recallChecks;
  return recallChecks ? { ...mastery, recallChecks } : mastery;
}

const chunkText = ({ lines }, { lineRange: [start, end] }) => normalizeRecall(
  lines.slice(start, end + 1).map(memoryLineText).join(' ')
);

/**
 * Replace an item's text. A chunk whose words did not change keeps its mastery;
 * a new or changed one starts over, which makes the item due and ends an earned
 * mastery that no longer covers the whole text.
 */
function replaceContent(item, content, now) {
  // A repeated chorus is several sections with one text, each with its own progress.
  const earned = new Map();
  for (const chunk of item.content.chunks || []) {
    const text = chunkText(item.content, chunk);
    earned.set(text, [...(earned.get(text) || []), item.mastery.chunks[chunk.id]]);
  }
  item.content = { ...item.content, ...content };
  const texts = content.chunks.map(chunk => chunkText(content, chunk));
  item.mastery.chunks = Object.fromEntries(content.chunks.map((chunk, index) => {
    const stats = earned.get(texts[index]) || [];
    const nth = texts.slice(0, index).filter(text => text === texts[index]).length;
    // One more repeat of a known section starts from what was earned on it.
    return [chunk.id, nth < stats.length ? stats[nth] : structuredClone(stats.find(Boolean))];
  }).filter(([, stat]) => stat));
  item.mastery.overallPct = computeOverallMastery(item);
  if (texts.every(text => earned.has(text))) return;
  item.mastery.retention = { status: 'learning' };
  item.schedule = defaultSchedule(now);
}

export function updateMemoryItem(id, updates) {
  return queueMemoryWrite(() => updateMemoryItemLocked(id, updates));
}

async function updateMemoryItemLocked(id, updates) {
  const items = await loadMemoryItems();
  const idx = items.findIndex(i => i.id === id);
  if (idx === -1) return null;
  if (items[idx].builtin) {
    // Only allow mastery / schedule updates on built-in items
    if (updates.mastery || updates.schedule) {
      if (updates.mastery) items[idx].mastery = replaceMastery(items[idx], updates.mastery);
      if (updates.schedule) items[idx].schedule = updates.schedule;
      items[idx].updatedAt = new Date().toISOString();
      await saveMemoryItems(items);
      return items[idx];
    }
    return items[idx];
  }

  const item = items[idx];
  const now = new Date().toISOString();
  if (updates.lines) replaceContent(item, buildContent(updates.lines, updates.chunks, item.content), now);
  else if (updates.chunks) item.content.chunks = updates.chunks;
  if (updates.title) item.title = updates.title;
  if (updates.type) item.type = updates.type;
  if (updates.schedule) item.schedule = updates.schedule;
  if (updates.mastery) item.mastery = replaceMastery(item, updates.mastery);
  item.updatedAt = now;
  await saveMemoryItems(items);
  console.log(`🧠 Memory item updated: ${item.id}`);
  return item;
}

/**
 * User attestation is trusted provisionally: remove the item from routine
 * training now, then schedule one randomized future audit. Passing that audit
 * makes the attestation verified; failing it resumes ordinary learning.
 */
export function attestMemoryItemMastery(id, now = new Date(), random = Math.random) {
  return queueMemoryWrite(() => attestMemoryItemMasteryLocked(id, now, random));
}

async function attestMemoryItemMasteryLocked(id, now, random) {
  const items = await loadMemoryItems();
  const item = items.find(i => i.id === id);
  if (!item) return null;

  const targets = targetMasteryEntries(item);
  if (!targets.length) return null;
  const nowIso = now.toISOString();
  for (const [key, bucket, existing] of targets) {
    const stat = existing || { correct: 0, attempts: 0 };
    stat.masteredAt = nowIso;
    stat.masterySource = 'attested';
    bucket[key] = stat;
  }

  const spotCheckAt = scheduleSpotCheckAt(now, random);
  item.mastery.retention = {
    status: 'attested',
    attestedAt: nowIso,
    masteredAt: null,
    spotCheckAt,
    spotCheckCompletedAt: null,
    lapsedAt: null,
  };
  item.mastery.overallPct = computeOverallMastery(item);
  setAuditSchedule(item, spotCheckAt, now);
  item.updatedAt = nowIso;
  await saveMemoryItems(items);
  console.log(`🧠 Memory mastery attested: ${item.id} → one future spot check scheduled`);
  return { mastery: item.mastery, schedule: item.schedule };
}

export async function deleteMemoryItem(id) {
  const removed = await queueMemoryWrite(() => deleteMemoryItemLocked(id));
  if (!removed) return null;
  await scrubMemoryItemContent({ memoryItemId: removed.id });
  await removeMemoryReviewEntries(removed.id);
  return removed;
}

async function deleteMemoryItemLocked(id) {
  const items = await loadMemoryItems();
  const idx = items.findIndex(i => i.id === id);
  if (idx === -1) return null;
  if (items[idx].builtin) return null; // Can't delete built-in items
  const removed = items.splice(idx, 1)[0];
  await saveMemoryItems(items);
  console.log(`🧠 Memory item deleted: ${removed.id}`);
  return removed;
}

/**
 * List memory items currently due for review (`nextReview <= now`), sorted by
 * how overdue they are (most overdue first).
 */
export async function getDueMemoryItems(now = new Date()) {
  const items = await loadMemoryItems();
  return items
    .filter(i => isMemoryItemDue(i, now))
    .sort((a, b) => Date.parse(a.schedule?.nextReview || 0) - Date.parse(b.schedule?.nextReview || 0));
}

export async function getMastery(id) {
  const item = await getMemoryItem(id);
  if (!item) return null;
  return item.mastery;
}
