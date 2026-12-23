/**
 * Memory-item persistence: queued JSON file store and CRUD. Every mutator's
 * load → edit → save cycle runs under `queueMemoryWrite`.
 */

import { join } from 'path';
import { randomUUID } from 'crypto';
import { atomicWrite, PATHS, ensureDir, readJSONFile } from '../../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import { defaultSchedule } from '../../../lib/spacedRepetition.js';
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
  const items = data?.items && Array.isArray(data.items) ? data.items : [];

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

async function createMemoryItemLocked(data) {
  const items = await loadMemoryItems();
  const now = new Date().toISOString();

  const rawLines = (data.lines || []).map(l => ({
    text: l.text || l,
    ...(l.elements ? { elements: l.elements } : {})
  }));

  // Auto-chunk uses all lines (including blanks for boundary detection)
  const chunks = data.chunks || autoChunk(rawLines);

  // Store only non-empty lines for practice
  const contentLines = rawLines.filter(l => l.text.trim().length > 0);

  // Remap chunk lineRanges to match filtered line indices
  const remappedChunks = remapChunksAfterFilter(rawLines, contentLines, chunks);

  const item = {
    id: randomUUID(),
    title: data.title,
    type: data.type || 'text',
    builtin: false,
    content: {
      lines: contentLines,
      chunks: remappedChunks,
    },
    mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
    // Honor a client-provided schedule (e.g. importing an item with progress),
    // else stamp a fresh "due now" default.
    schedule: data.schedule || defaultSchedule(now),
    createdAt: now,
    updatedAt: now,
  };

  items.push(item);
  await saveMemoryItems(items);
  console.log(`🧠 Memory item created: ${item.id} (${contentLines.length} lines, ${remappedChunks.length} chunks)`);
  return item;
}

// Recall evidence is server-recorded and absent from the update schema, so a
// caller replacing mastery must not erase it.
function replaceMastery(item, mastery) {
  const recallChecks = item.mastery?.recallChecks;
  return recallChecks ? { ...mastery, recallChecks } : mastery;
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
  if (updates.title) item.title = updates.title;
  if (updates.type) item.type = updates.type;
  if (updates.schedule) item.schedule = updates.schedule;
  if (updates.mastery) item.mastery = replaceMastery(item, updates.mastery);
  if (updates.lines) {
    item.content.lines = updates.lines.map(l => ({
      text: l.text || l,
      ...(l.elements ? { elements: l.elements } : {})
    }));
  }
  if (updates.chunks) {
    item.content.chunks = updates.chunks;
  }
  item.updatedAt = new Date().toISOString();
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

export function deleteMemoryItem(id) {
  return queueMemoryWrite(() => deleteMemoryItemLocked(id));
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
