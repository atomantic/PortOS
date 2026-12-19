/**
 * Drill question generators for POST sessions.
 */

import { shuffle } from '../../../lib/arrayUtils.js';
import { isMemoryItemEnabled } from '../../../lib/post/postTopics.js';
import { loadMemoryItems } from './store.js';
import { findChunkForLine, findElementForWord } from './chunking.js';

// =============================================================================
// DRILL GENERATION (for POST sessions)
// =============================================================================

/**
 * Generate a memory drill for a POST session.
 * Picks the memory item with the lowest mastery (or user-configured item)
 * and creates a fill-in-the-blank or sequence recall exercise.
 * Uses spaced repetition: focuses on lowest-mastery chunks.
 *
 * `postConfig` (the saved POST config) scopes the automatic lowest-mastery
 * candidate pool to items the user hasn't switched off in their Practice Plan
 * (issue #3252). An EXPLICIT `config.memoryItemId` always wins — a disabled item
 * stays practiceable on demand from its own page, it just isn't auto-picked.
 * When every item is disabled the pool falls back to all of them rather than
 * failing the drill: a composed session that asked for a memory drill should
 * still get one.
 */
export async function generateMemoryDrill(config = {}, postConfig = null) {
  const items = await loadMemoryItems();
  if (!items.length) return null;

  // Pick target item — configured or lowest mastery
  let item;
  if (config.memoryItemId) {
    item = items.find(i => i.id === config.memoryItemId);
  }
  if (!item) {
    const enabled = items.filter(i => isMemoryItemEnabled(postConfig, i.id));
    const pool = enabled.length ? enabled : items;
    item = pool.reduce((lowest, i) => i.mastery.overallPct < lowest.mastery.overallPct ? i : lowest, pool[0]);
  }

  const mode = config.mode || 'fill-blank';
  const count = config.count || 5;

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
  const lines = item.content.lines.filter(l => l.text.trim().length > 0);
  if (!lines.length) return null;

  const questions = [];
  const shuffled = shuffle(lines).slice(0, Math.min(count, lines.length));

  for (const line of shuffled) {
    const words = line.text.split(/\s+/);
    if (words.length < 3) continue;

    // Blank out ~30-50% of words, preferring element names if present
    const blankedIndices = new Set();
    const blankCount = Math.max(1, Math.floor(words.length * (0.3 + Math.random() * 0.2)));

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
      blankedIndices.add(Math.floor(Math.random() * words.length));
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

function generateSequenceRecall(item, count) {
  const lines = item.content.lines.filter(l => l.text.trim().length > 0);
  if (lines.length < 2) return null;

  const questions = [];
  const indices = shuffle([...Array(lines.length - 1).keys()]).slice(0, Math.min(count, lines.length - 1));

  for (const idx of indices) {
    questions.push({
      prompt: lines[idx].text,
      promptLabel: 'What comes next?',
      expected: lines[idx + 1].text,
      chunkId: findChunkForLine(item, idx),
    });
  }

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

  const elements = Object.entries(item.content.elementMap);
  const shuffled = shuffle(elements).slice(0, Math.min(count, elements.length));

  const questions = shuffled.map(([symbol, info]) => {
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
    questions,
  };
}
