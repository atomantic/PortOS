/**
 * Drill question generators for POST sessions.
 */

import { shuffle } from '../../../lib/arrayUtils.js';
import { isMemoryItemEnabled, isTopicEnabled } from '../../../lib/post/postTopics.js';
import { fillBlankLines, recallableWords, sequenceStarts } from '../../../lib/post/postMemoryText.js';
import { loadMemoryItems } from './store.js';
import { findChunkForLine, findElementForWord } from './chunking.js';
import { getChunkMasteryOrder, isMemoryItemDue, isStatMastered, windowedAccuracy } from './mastery.js';

// Maintenance share mixed into drills when mastered entries exist so learned
// chunks/elements stay fresh alongside weak/unmastered material.
const MAINTENANCE_SHARE = 0.2;

// Bounded active working set of unmastered elements for Element Flash so
// repeated sessions clear the 3-attempt mastery gate before introducing more.
export const ELEMENT_FLASH_WORKING_SET_SIZE = 8;

/**
 * Scope Element Flash candidates to a deterministic active working set of
 * unmastered elements ordered by atomic number, while keeping all mastered
 * elements available for the 20% maintenance review share.
 */
export function selectElementFlashCandidates(
  elementMap,
  elementMastery = {},
  workingSetSize = ELEMENT_FLASH_WORKING_SET_SIZE,
) {
  const entries = Object.entries(elementMap).sort((a, b) => {
    const numA = a[1]?.atomicNumber ?? Number.MAX_SAFE_INTEGER;
    const numB = b[1]?.atomicNumber ?? Number.MAX_SAFE_INTEGER;
    if (numA !== numB) return numA - numB;
    return a[0].localeCompare(b[0]);
  });

  const unmastered = [];
  const mastered = [];
  for (const entry of entries) {
    const [symbol] = entry;
    if (isStatMastered(elementMastery?.[symbol] || null)) {
      mastered.push(entry);
    } else {
      unmastered.push(entry);
    }
  }

  return [...unmastered.slice(0, workingSetSize), ...mastered];
}

/**
 * Select up to `count` candidates prioritizing unmastered, lowest-accuracy
 * entries while mixing a 20% maintenance share (at least 1 when `targetCount >= 2`)
 * of mastered entries when both pools are non-empty. Ties within each pool are
 * randomized via initial shuffle.
 */
export function selectMasteryWeighted(candidates, count, getStat) {
  const targetCount = Math.min(count, candidates.length);
  if (targetCount <= 0) return [];

  const unmastered = [];
  const mastered = [];
  for (const candidate of candidates) {
    const stat = getStat(candidate);
    if (isStatMastered(stat)) mastered.push({ candidate, stat });
    else unmastered.push({ candidate, stat });
  }

  const desiredMaintenance = mastered.length > 0 && unmastered.length > 0 && targetCount >= 2
    ? Math.min(mastered.length, targetCount - 1, Math.max(1, Math.floor(targetCount * MAINTENANCE_SHARE)))
    : 0;
  const unmasteredTake = Math.min(unmastered.length, targetCount - desiredMaintenance);
  const masteredTake = Math.min(mastered.length, targetCount - unmasteredTake);

  const pickedUnmastered = shuffle(unmastered)
    .sort((a, b) => windowedAccuracy(a.stat).accuracy - windowedAccuracy(b.stat).accuracy)
    .slice(0, unmasteredTake)
    .map(entry => entry.candidate);

  const pickedMastered = shuffle(mastered)
    .sort((a, b) => {
      const timeA = Date.parse(a.stat?.lastPracticed || a.stat?.masteredAt || '') || 0;
      const timeB = Date.parse(b.stat?.lastPracticed || b.stat?.masteredAt || '') || 0;
      if (timeA !== timeB) return timeA - timeB;
      return windowedAccuracy(a.stat).accuracy - windowedAccuracy(b.stat).accuracy;
    })
    .slice(0, masteredTake)
    .map(entry => entry.candidate);

  return [...pickedUnmastered, ...pickedMastered];
}

function weakestElementStat(item, symbols) {
  if (!Array.isArray(symbols) || !symbols.length) return null;
  let weakest = null;
  let weakestMastered = true;
  let weakestAccuracy = Infinity;
  for (const sym of symbols) {
    const stat = item.mastery?.elements?.[sym] || null;
    const mastered = isStatMastered(stat);
    const { accuracy } = windowedAccuracy(stat);
    if (
      weakest === null
      || (!mastered && weakestMastered)
      || (mastered === weakestMastered && accuracy < weakestAccuracy)
    ) {
      weakest = stat;
      weakestMastered = mastered;
      weakestAccuracy = accuracy;
    }
  }
  return weakest;
}

function lineMasteryStat(item, lineIndex) {
  const line = item.content?.lines?.[lineIndex];
  const chunkId = findChunkForLine(item, lineIndex);
  const chunkStat = chunkId ? item.mastery?.chunks?.[chunkId] : null;
  if (item.id === 'elements-song' && line?.elements?.length) {
    const hasElementStats = line.elements.some(sym => item.mastery?.elements?.[sym]);
    if (hasElementStats || !chunkStat) {
      return weakestElementStat(item, line.elements);
    }
  }
  return chunkStat || null;
}

// =============================================================================
// DRILL GENERATION (for POST sessions)
// =============================================================================

function memoryItemSupportsMode(item, mode) {
  if (!item?.content) return false;
  if (mode === 'element-flash') return item.id === 'elements-song' && Boolean(item.content.elementMap);
  if (mode === 'sequence') return sequenceStarts(item.content.lines || []).length > 0;
  return fillBlankLines(item.content.lines || []).length > 0;
}

/**
 * Generate a memory drill for a POST session.
 * Picks the memory item with the lowest mastery (or user-configured item)
 * and creates a fill-in-the-blank or sequence recall exercise.
 * Uses spaced repetition: focuses on lowest-mastery chunks with a 20%
 * maintenance share of mastered entries when available.
 *
 * `postConfig` (the saved POST config) scopes the automatic lowest-mastery
 * candidate pool to items the user hasn't switched off in their Practice Plan
 * (issue #3252). Outside composed sessions (`!config.dueOnly`), an explicit
 * `config.memoryItemId` always wins so a disabled or non-due item stays
 * practiceable on demand.
 * When `config.dueOnly` is true (composed sessions), module/item/due/mode
 * eligibility is enforced even for an explicit `memoryItemId`; if that item is
 * stale (reviewed, disabled, deleted, or incompatible), another eligible due
 * item replaces it or `null` is returned so the session can skip it gracefully.
 */
export async function generateMemoryDrill(config = {}, postConfig = null, now = new Date()) {
  const items = await loadMemoryItems();
  if (!items.length) return null;

  const mode = config.mode || 'fill-blank';
  const count = config.count || 5;

  // Pick target item — configured or lowest mastery
  let item;
  if (config.dueOnly) {
    if (
      postConfig?.memory?.enabled === false
      || !isTopicEnabled(postConfig, 'memory')
      || (Array.isArray(postConfig?.sessionModules) && !postConfig.sessionModules.includes('memory'))
    ) {
      return null;
    }
    const isEligibleDue = (candidate) => (
      Boolean(candidate)
      && isMemoryItemEnabled(postConfig, candidate.id)
      && isMemoryItemDue(candidate, now)
      && memoryItemSupportsMode(candidate, mode)
    );
    if (config.memoryItemId) {
      const requested = items.find(i => i.id === config.memoryItemId);
      if (isEligibleDue(requested)) item = requested;
    }
    if (!item) {
      const dueEnabled = items.filter(isEligibleDue);
      if (!dueEnabled.length) return null;
      item = dueEnabled.reduce((lowest, i) => i.mastery.overallPct < lowest.mastery.overallPct ? i : lowest, dueEnabled[0]);
    }
  } else {
    if (config.memoryItemId) {
      item = items.find(i => i.id === config.memoryItemId);
    }
    if (!item) {
      const enabled = items.filter(i => isMemoryItemEnabled(postConfig, i.id));
      const pool = enabled.length ? enabled : items;
      item = pool.reduce((lowest, i) => i.mastery.overallPct < lowest.mastery.overallPct ? i : lowest, pool[0]);
    }
  }

  switch (mode) {
    case 'fill-blank':
      return generateFillBlank(item, count);
    case 'sequence':
      return generateSequenceRecall(item, count);
    case 'element-flash':
      return generateElementFlash(item, count);
    default:
      return generateFillBlank(item, count);
  }
}

function generateFillBlank(item, count) {
  const { lines } = item.content;
  const usable = fillBlankLines(lines);
  if (!usable.length) return null;

  const questions = [];
  const selected = selectMasteryWeighted(usable, count, line => lineMasteryStat(item, lines.indexOf(line)));

  for (const line of selected) {
    const words = line.text.split(/\s+/);
    const recallable = recallableWords(words);

    // Blank out ~30-50% of words, preferring element names if present
    const blankedIndices = new Set();
    const blankCount = Math.max(1, Math.floor(recallable.length * (0.3 + Math.random() * 0.2)));

    // Prioritize element names for blanking
    if (line.elements?.length) {
      for (const sym of line.elements) {
        const elementName = item.content.elementMap?.[sym]?.name?.toLowerCase();
        if (elementName) {
          const idx = words.findIndex((w, i) => !blankedIndices.has(i) && w.toLowerCase().replace(/[,.]$/, '') === elementName);
          if (idx >= 0 && blankedIndices.size < blankCount) blankedIndices.add(idx);
        }
      }
    }

    // Fill remaining blanks randomly
    while (blankedIndices.size < blankCount) {
      blankedIndices.add(recallable[Math.floor(Math.random() * recallable.length)]);
    }

    const display = words.map((w, i) => blankedIndices.has(i) ? '____' : w).join(' ');
    const answers = [...blankedIndices].sort((a, b) => a - b).map(i => ({
      index: i,
      word: words[i].replace(/[,.]$/, ''),
      element: line.elements?.length ? findElementForWord(words[i], item.content.elementMap) : null,
    }));

    questions.push({
      prompt: display,
      fullText: line.text,
      // Scalar primary answer (the first blanked word) — kept alongside the
      // indexed `answers[]` key for legacy consumers. New POST clients render
      // and submit every entry; a scalar response remains a one-blank legacy
      // attempt rather than a full-prompt pass.
      expected: answers[0]?.word ?? null,
      answers,
      chunkId: findChunkForLine(item, lines.indexOf(line)),
    });
  }

  return {
    type: 'memory-fill-blank',
    memoryItemId: item.id,
    memoryItemTitle: item.title,
    config: { count },
    questions,
  };
}

/**
 * Select a contiguous ascending window of `take` line starts from a chunk,
 * rotating across runs by prior chunk attempts so long or mastered chunks
 * cover all transitions rather than repeating only their opening lines.
 */
function selectChunkStartsWindow(chunkStarts, take, stat) {
  if (take <= 0 || !chunkStarts.length) return [];
  if (take >= chunkStarts.length) return chunkStarts;
  const attempts = Number.isFinite(stat?.attempts) && stat.attempts > 0 ? Math.floor(stat.attempts) : 0;
  const offset = attempts % chunkStarts.length;
  const start = Math.min(offset, chunkStarts.length - take);
  return chunkStarts.slice(start, start + take);
}

function takeStartsFromChunks(chunks, totalTake, fallbackStarts = []) {
  if (totalTake <= 0) return [];
  const picked = [];
  let remaining = totalTake;
  for (const entry of chunks) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, entry.starts.length);
    picked.push(...selectChunkStartsWindow(entry.starts, take, entry.stat));
    remaining -= take;
  }
  if (remaining > 0 && fallbackStarts.length > 0) {
    picked.push(...fallbackStarts.slice(0, remaining));
  }
  return picked;
}

function generateSequenceRecall(item, count) {
  const { lines } = item.content;
  const starts = sequenceStarts(lines);
  if (!starts.length) return null;

  const targetCount = Math.min(count, starts.length);
  const orderedChunks = getChunkMasteryOrder(item);
  const chunkHintLevel = new Map(orderedChunks.map(chunk => [chunk.id, chunk.hintLevel]));

  // Group valid start indices by chunk in ascending line order so questions
  // progress sequentially through each verse/chunk before moving to the next.
  const startsByChunk = new Map();
  const unchunkedStarts = [];
  for (const idx of starts) {
    const chunkId = findChunkForLine(item, idx);
    if (chunkId && chunkHintLevel.has(chunkId)) {
      const bucket = startsByChunk.get(chunkId) || [];
      bucket.push(idx);
      startsByChunk.set(chunkId, bucket);
    } else {
      unchunkedStarts.push(idx);
    }
  }

  const unmasteredChunks = [];
  const masteredChunks = [];
  for (const chunk of orderedChunks) {
    const chunkStarts = startsByChunk.get(chunk.id);
    if (!chunkStarts?.length) continue;
    const stat = item.mastery?.chunks?.[chunk.id] || null;
    if (isStatMastered(stat)) masteredChunks.push({ chunk, stat, starts: chunkStarts });
    else unmasteredChunks.push({ chunk, stat, starts: chunkStarts });
  }

  masteredChunks.sort((a, b) => {
    const timeA = Date.parse(a.stat?.lastPracticed || a.stat?.masteredAt || '') || 0;
    const timeB = Date.parse(b.stat?.lastPracticed || b.stat?.masteredAt || '') || 0;
    if (timeA !== timeB) return timeA - timeB;
    return windowedAccuracy(a.stat).accuracy - windowedAccuracy(b.stat).accuracy;
  });

  const unmasteredCount = unmasteredChunks.reduce((sum, entry) => sum + entry.starts.length, 0) + unchunkedStarts.length;
  const masteredCount = masteredChunks.reduce((sum, entry) => sum + entry.starts.length, 0);

  const desiredMaintenance = masteredCount > 0 && unmasteredCount > 0 && targetCount >= 2
    ? Math.min(masteredCount, targetCount - 1, Math.max(1, Math.floor(targetCount * MAINTENANCE_SHARE)))
    : 0;
  const unmasteredTake = Math.min(unmasteredCount, targetCount - desiredMaintenance);
  const masteredTake = Math.min(masteredCount, targetCount - unmasteredTake);

  const selected = [
    ...takeStartsFromChunks(unmasteredChunks, unmasteredTake, unchunkedStarts),
    ...takeStartsFromChunks(masteredChunks, masteredTake),
  ];

  const questions = selected.map((idx) => {
    const chunkId = findChunkForLine(item, idx);
    const targetElements = Array.isArray(lines[idx + 1]?.elements) && lines[idx + 1].elements.length > 0
      ? [...lines[idx + 1].elements]
      : null;
    const hintLevel = chunkId != null && chunkHintLevel.has(chunkId) ? chunkHintLevel.get(chunkId) : undefined;
    return {
      prompt: lines[idx].text,
      promptLabel: 'What comes next?',
      expected: lines[idx + 1].text,
      chunkId,
      ...(targetElements ? { elements: targetElements } : {}),
      ...(hintLevel !== undefined ? { hintLevel } : {}),
    };
  });

  return {
    type: 'memory-sequence',
    memoryItemId: item.id,
    memoryItemTitle: item.title,
    config: { count },
    questions,
  };
}

function generateElementFlash(item, count) {
  if (item.id !== 'elements-song' || !item.content.elementMap) return null;

  const elements = selectElementFlashCandidates(item.content.elementMap, item.mastery?.elements);
  const selected = selectMasteryWeighted(elements, count, ([symbol]) => item.mastery?.elements?.[symbol] || null);

  const questions = selected.map(([symbol, info]) => {
    // Randomly ask name→symbol or symbol→name
    const askSymbol = Math.random() > 0.5;
    return askSymbol
      ? { prompt: info.name, promptLabel: 'Symbol?', expected: symbol, element: symbol, direction: 'name-to-symbol' }
      : { prompt: `${symbol} (${info.atomicNumber})`, promptLabel: 'Element name?', expected: info.name, element: symbol, direction: 'symbol-to-name' };
  });

  return {
    type: 'memory-element-flash',
    memoryItemId: item.id,
    memoryItemTitle: item.title,
    config: { count },
    selfPaced: true,
    questions,
  };
}
