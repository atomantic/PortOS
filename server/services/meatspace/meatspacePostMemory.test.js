import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock file I/O so tests stay pure
vi.mock('../../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn().mockResolvedValue({ items: [] }),
}));

// submitPractice stamps the training-log entry's day via userLocalToday →
// getSettings (issue #2681). Pin it to UTC so the day-key is deterministic
// regardless of the runner's own system timezone.
const memorySettingsState = vi.hoisted(() => ({ current: { timezone: 'UTC' } }));
vi.mock('../settings.js', () => ({
  getSettings: () => Promise.resolve(memorySettingsState.current),
}));

import { readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import {
  getMemoryItems,
  createMemoryItem,
  updateMemoryItem,
  deleteMemoryItem,
  submitPractice,
  attestMemoryItemMastery,
  advanceScheduleFromSession,
  mergeMasteryFromSession,
  applySessionToMemoryItems,
  getChunkMasteryOrder,
  generateMemoryDrill,
  getDueMemoryItems,
  advanceSchedule,
  mergeScheduleAdvance,
  isMemoryItemDue,
  isMemorySpotCheckDue,
  scheduleSpotCheckAt,
  scheduleNextSpotCheckAt,
  hasMemoryItemPostCutoffMutation,
  partitionCausalMemoryItems,
  summarizeDelayedRecall,
  MAX_RECALL_CHECKS,
  SPOT_CHECK_MAX_INTERVAL_DAYS,
  defaultSchedule,
  DEFAULT_EASE,
  ELEMENTS_SONG,
  windowedAccuracy,
  isStatMastered,
  computeOverallMastery,
  MASTERY_WINDOW,
} from './meatspacePostMemory.js';
import {
  ELEMENT_FLASH_WORKING_SET_SIZE,
  selectElementFlashCandidates,
  selectMasteryWeighted,
} from './meatspacePostMemory/drills.js';
import {
  collectDelayedRecallResults,
  pushRecent,
  resolveElementOutcomes,
  unhintedRecallCredit,
} from './meatspacePostMemory/mastery.js';
import * as postRunStore from '../postRunStore.js';

// =============================================================================
// ELEMENTS SONG BUILT-IN
// =============================================================================

describe('ELEMENTS_SONG', () => {
  it('has correct structure', () => {
    expect(ELEMENTS_SONG.id).toBe('elements-song');
    expect(ELEMENTS_SONG.builtin).toBe(true);
    expect(ELEMENTS_SONG.type).toBe('song');
    expect(ELEMENTS_SONG.content.lines.length).toBeGreaterThan(20);
    expect(ELEMENTS_SONG.content.chunks.length).toBeGreaterThan(0);
    expect(Object.keys(ELEMENTS_SONG.content.elementMap).length).toBeGreaterThan(100);
  });

  it('has all element symbols mapped to names and atomic numbers', () => {
    const map = ELEMENTS_SONG.content.elementMap;
    // Spot check some elements
    expect(map.H).toEqual({ name: 'Hydrogen', atomicNumber: 1 });
    expect(map.He).toEqual({ name: 'Helium', atomicNumber: 2 });
    expect(map.Au).toEqual({ name: 'Gold', atomicNumber: 79 });
    expect(map.Fe).toEqual({ name: 'Iron', atomicNumber: 26 });
    expect(map.No).toEqual({ name: 'Nobelium', atomicNumber: 102 });
  });

  it('every element referenced in lines exists in elementMap', () => {
    const map = ELEMENTS_SONG.content.elementMap;
    for (const line of ELEMENTS_SONG.content.lines) {
      for (const sym of line.elements || []) {
        expect(map).toHaveProperty(sym);
      }
    }
  });

  it('chunks cover all lines', () => {
    const totalLines = ELEMENTS_SONG.content.lines.length;
    const covered = new Set();
    for (const chunk of ELEMENTS_SONG.content.chunks) {
      for (let i = chunk.lineRange[0]; i <= chunk.lineRange[1]; i++) {
        covered.add(i);
      }
    }
    expect(covered.size).toBe(totalLines);
  });
});

// =============================================================================
// MEMORY ITEMS CRUD
// =============================================================================

describe('getMemoryItems', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns items with built-in elements song injected', async () => {
    readJSONFile.mockResolvedValue({ items: [] });
    const items = await getMemoryItems();
    expect(items.length).toBe(1);
    expect(items[0].id).toBe('elements-song');
  });

  it('does not duplicate elements song if already present', async () => {
    readJSONFile.mockResolvedValue({ items: [{ ...ELEMENTS_SONG }] });
    const items = await getMemoryItems();
    const elementsSongs = items.filter(i => i.id === 'elements-song');
    expect(elementsSongs.length).toBe(1);
  });
});

describe('createMemoryItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue({ items: [] });
  });

  it('creates item with auto-generated id and chunks', async () => {
    const item = await createMemoryItem({
      title: 'Test Poem',
      type: 'poem',
      lines: ['Line one', 'Line two', 'Line three', 'Line four', 'Line five'],
    });

    expect(item.id).toBeTruthy();
    expect(item.title).toBe('Test Poem');
    expect(item.type).toBe('poem');
    expect(item.builtin).toBe(false);
    expect(item.content.lines).toHaveLength(5);
    expect(item.content.chunks.length).toBeGreaterThan(0);
    expect(item.mastery.overallPct).toBe(0);
  });

  it('handles structured line objects', async () => {
    const item = await createMemoryItem({
      title: 'Test',
      lines: [{ text: 'Hello world', elements: ['H'] }],
    });
    expect(item.content.lines[0].text).toBe('Hello world');
    expect(item.content.lines[0].elements).toEqual(['H']);
  });
});

describe('deleteMemoryItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('cannot delete built-in items', async () => {
    readJSONFile.mockResolvedValue({ items: [{ ...ELEMENTS_SONG }] });
    const result = await deleteMemoryItem('elements-song');
    expect(result).toBeNull();
  });

  it('deletes custom items', async () => {
    readJSONFile.mockImplementation(async (filePath, fallback) => {
      if (filePath.endsWith('post-memory-items.json')) {
        return {
          items: [{ id: 'custom-1', title: 'Test', builtin: false, content: { lines: [], chunks: [] }, mastery: { overallPct: 0, chunks: {}, elements: {} } }],
        };
      }
      return structuredClone(fallback);
    });
    const result = await deleteMemoryItem('custom-1');
    expect(result).toBeTruthy();
    expect(result.id).toBe('custom-1');
  });
});

// =============================================================================
// UPDATE MEMORY ITEM — built-in "mastery only" restriction (gap #8, issue #2102)
// =============================================================================

describe('updateMemoryItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null for an unknown id', async () => {
    readJSONFile.mockResolvedValue({ items: [] });
    const result = await updateMemoryItem('does-not-exist', { title: 'New Title' });
    expect(result).toBeNull();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('built-in items: applies a mastery update', async () => {
    readJSONFile.mockResolvedValue({ items: [{ ...ELEMENTS_SONG }] });
    const newMastery = { overallPct: 42, chunks: {}, elements: {} };
    const result = await updateMemoryItem('elements-song', { mastery: newMastery });
    expect(result.mastery).toEqual(newMastery);
    expect(atomicWrite).toHaveBeenCalled();
  });

  it('built-in items: applies a schedule update', async () => {
    readJSONFile.mockResolvedValue({ items: [{ ...ELEMENTS_SONG }] });
    const newSchedule = { ease: 2.8, intervalDays: 3, nextReview: '2026-07-10T00:00:00.000Z', lastReviewed: '2026-07-07T00:00:00.000Z' };
    const result = await updateMemoryItem('elements-song', { schedule: newSchedule });
    expect(result.schedule).toEqual(newSchedule);
  });

  it('built-in items: ignores title/lines/chunks updates (mastery/schedule only)', async () => {
    readJSONFile.mockResolvedValue({ items: [{ ...ELEMENTS_SONG }] });
    const originalTitle = ELEMENTS_SONG.title;
    const originalLineCount = ELEMENTS_SONG.content.lines.length;
    const result = await updateMemoryItem('elements-song', {
      title: 'Hacked Title',
      lines: ['only one line now'],
    });
    // Neither mastery nor schedule was in the patch, so the built-in branch's
    // "if (updates.mastery || updates.schedule)" guard is never entered — the
    // item is returned completely untouched (no write at all).
    expect(result.title).toBe(originalTitle);
    expect(result.content.lines.length).toBe(originalLineCount);
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('custom items: applies title/lines/chunks updates freely', async () => {
    readJSONFile.mockResolvedValue({
      items: [{
        id: 'custom-1', title: 'Old Title', builtin: false, type: 'text',
        content: { lines: [{ text: 'old line' }], chunks: [] },
        mastery: { overallPct: 0, chunks: {}, elements: {} },
      }],
    });
    const result = await updateMemoryItem('custom-1', {
      title: 'New Title',
      lines: ['new line one', 'new line two'],
    });
    expect(result.title).toBe('New Title');
    expect(result.content.lines).toEqual([{ text: 'new line one' }, { text: 'new line two' }]);
  });
});

// =============================================================================
// getChunkMasteryOrder — spaced-repetition practice ordering (gap #8, issue #2102)
// =============================================================================

describe('getChunkMasteryOrder', () => {
  it('sorts chunks worst-mastery-first', () => {
    const item = {
      content: {
        chunks: [
          { id: 'verse-1', lineRange: [0, 2], label: 'Verse 1' },
          { id: 'verse-2', lineRange: [3, 5], label: 'Verse 2' },
          { id: 'verse-3', lineRange: [6, 8], label: 'Verse 3' },
        ],
      },
      mastery: {
        chunks: {
          'verse-1': { correct: 9, attempts: 10, lastPracticed: '2026-07-01T00:00:00.000Z' },
          'verse-2': { correct: 1, attempts: 10, lastPracticed: '2026-07-02T00:00:00.000Z' },
          // verse-3 has no recorded stats
        },
      },
    };
    const order = getChunkMasteryOrder(item);
    expect(order.map(c => c.id)).toEqual(['verse-3', 'verse-2', 'verse-1']);
    expect(order.find(c => c.id === 'verse-1').accuracy).toBe(90);
    expect(order.find(c => c.id === 'verse-2').accuracy).toBe(10);
    expect(order.find(c => c.id === 'verse-3').accuracy).toBe(0);
    expect(order.find(c => c.id === 'verse-3').attempts).toBe(0);
    expect(order.find(c => c.id === 'verse-3').lastPracticed).toBeNull();
  });

  it('derives hint levels from accuracy thresholds (0/1/2/3)', () => {
    const item = {
      content: {
        chunks: [
          { id: 'a', lineRange: [0, 0], label: 'A' }, // 95% -> no hints (3)
          { id: 'b', lineRange: [1, 1], label: 'B' }, // 75% -> minimal (2)
          { id: 'c', lineRange: [2, 2], label: 'C' }, // 50% -> partial (1)
          { id: 'd', lineRange: [3, 3], label: 'D' }, // 20% -> full hints (0)
        ],
      },
      mastery: {
        chunks: {
          a: { correct: 19, attempts: 20 },
          b: { correct: 3, attempts: 4 },
          c: { correct: 1, attempts: 2 },
          d: { correct: 1, attempts: 5 },
        },
      },
    };
    const order = getChunkMasteryOrder(item);
    const byId = Object.fromEntries(order.map(c => [c.id, c]));
    expect(byId.a.hintLevel).toBe(3);
    expect(byId.b.hintLevel).toBe(2);
    expect(byId.c.hintLevel).toBe(1);
    expect(byId.d.hintLevel).toBe(0);
  });

  it('uses windowed accuracy so chunks with prior hinted attempts recover hintLevel', () => {
    const item = {
      content: {
        chunks: [
          { id: 'recovered', lineRange: [0, 0], label: 'Recovered' },
          { id: 'recovering', lineRange: [1, 1], label: 'Recovering' },
          { id: 'decayed', lineRange: [2, 2], label: 'Decayed' },
        ],
      },
      mastery: {
        chunks: {
          // 10 prior hinted/missed attempts + 3 unaided correct in the recent window -> 100%, hintLevel 3
          recovered: { correct: 3, attempts: 13, recent: [1, 1, 1] },
          // Prior misses plus 3 unaided correct -> 50% in window, clears hintLevel 0 -> 1
          recovering: { correct: 3, attempts: 13, recent: [0, 0, 0, 1, 1, 1] },
          // High cumulative history but recent misses -> 25%, hintLevel 0
          decayed: { correct: 8, attempts: 10, recent: [0, 0, 0, 1] },
        },
      },
    };
    const order = getChunkMasteryOrder(item);
    expect(order.map(c => c.id)).toEqual(['decayed', 'recovering', 'recovered']);
    const byId = Object.fromEntries(order.map(c => [c.id, c]));
    expect(byId.recovered).toMatchObject({ accuracy: 100, hintLevel: 3 });
    expect(byId.recovering).toMatchObject({ accuracy: 50, hintLevel: 1 });
    expect(byId.decayed).toMatchObject({ accuracy: 25, hintLevel: 0 });
  });

  it('returns an empty array when the item has no chunks', () => {
    expect(getChunkMasteryOrder({ content: {}, mastery: {} })).toEqual([]);
    expect(getChunkMasteryOrder({})).toEqual([]);
  });
});

// =============================================================================
// DRILL GENERATION
// =============================================================================

describe('generateMemoryDrill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Return elements song as the only item
    readJSONFile.mockResolvedValue({ items: [] });
  });

  it('generates fill-blank drill', async () => {
    const drill = await generateMemoryDrill({ mode: 'fill-blank', count: 3 });
    expect(drill).toBeTruthy();
    expect(drill.type).toBe('memory-fill-blank');
    expect(drill.memoryItemId).toBe('elements-song');
    expect(drill.questions.length).toBeGreaterThan(0);
    expect(drill.questions.length).toBeLessThanOrEqual(3);

    for (const q of drill.questions) {
      expect(q.prompt).toContain('____');
      expect(q.fullText).toBeTruthy();
      expect(q.answers.length).toBeGreaterThan(0);
    }
  });

  // Regression (issue #2116): generateFillBlank used to return only an
  // `answers[]` array of { index, word, element } objects with no scalar
  // `expected` — the client's fill-blank scoring path (and any generic
  // consumer expecting `expected`, like DrillQuestionReview) had nothing
  // consistent to read. `expected` must now be the primary (first blanked)
  // word, and it must always be ONE of the acceptable `answers[]` words.
  it('stamps a scalar `expected` on every fill-blank question, matching the primary acceptable answer', async () => {
    const drill = await generateMemoryDrill({ mode: 'fill-blank', count: 5 });
    for (const q of drill.questions) {
      expect(typeof q.expected).toBe('string');
      expect(q.expected).toBe(q.answers[0].word);
      expect(q.answers.map(a => a.word)).toContain(q.expected);
    }
  });

  it('generates sequence drill', async () => {
    const drill = await generateMemoryDrill({ mode: 'sequence', count: 3 });
    expect(drill).toBeTruthy();
    expect(drill.type).toBe('memory-sequence');
    expect(drill.selfPaced).toBe(true);
    expect(drill.config.selfPaced).toBe(true);
    expect(drill.spotCheckDue).toBe(false);
    expect(drill.questions.length).toBeGreaterThan(0);
    expect(drill.questions.length).toBeLessThanOrEqual(3);

    for (const q of drill.questions) {
      expect(q.prompt).toBeTruthy();
      expect(q.expected).toBeTruthy();
      expect(q.promptLabel).toBe('What comes next?');
    }
  });

  it('flags spotCheckDue on sequence drills when a retention audit is due', async () => {
    const now = new Date('2026-12-29T12:00:00.000Z');
    readJSONFile.mockResolvedValue({
      items: [{
        id: 'due-audit-poem',
        title: 'Due Audit Poem',
        type: 'poem',
        content: {
          lines: [
            { text: 'First line of the poem' },
            { text: 'Second line of the poem' },
          ],
          chunks: [{ id: 'verse-1', lineRange: [0, 1] }],
        },
        mastery: {
          overallPct: 100,
          chunks: { 'verse-1': { attempts: 3, correct: 3, recent: [1, 1, 1], masteredAt: '2026-11-01T00:00:00.000Z' } },
          elements: {},
          retention: {
            status: 'mastered',
            masteredAt: '2026-11-01T00:00:00.000Z',
            spotCheckAt: '2026-12-28T00:00:00.000Z',
            spotCheckCompletedAt: null,
            lapsedAt: null,
          },
        },
      }],
    });

    const drill = await generateMemoryDrill({ mode: 'sequence', count: 1, memoryItemId: 'due-audit-poem' }, null, now);
    expect(drill).toBeTruthy();
    expect(drill.type).toBe('memory-sequence');
    expect(drill.selfPaced).toBe(true);
    expect(drill.config.selfPaced).toBe(true);
    expect(drill.spotCheckDue).toBe(true);
  });

  it('sets spotCheckDue consistently across fill-blank, element-flash, and sequence modes based on now', async () => {
    const dueNow = new Date('2026-12-29T12:00:00.000Z');
    const notDueNow = new Date('2026-12-20T12:00:00.000Z');
    readJSONFile.mockResolvedValue({
      items: [{
        ...ELEMENTS_SONG,
        mastery: {
          overallPct: 100,
          chunks: { 'verse-1': { attempts: 3, correct: 3, recent: [1, 1, 1], masteredAt: '2026-11-01T00:00:00.000Z' } },
          elements: { H: { attempts: 3, correct: 3, recent: [1, 1, 1], masteredAt: '2026-11-01T00:00:00.000Z' } },
          retention: {
            status: 'mastered',
            masteredAt: '2026-11-01T00:00:00.000Z',
            spotCheckAt: '2026-12-28T00:00:00.000Z',
            spotCheckCompletedAt: null,
            lapsedAt: null,
          },
        },
      }],
    });

    for (const mode of ['fill-blank', 'element-flash', 'sequence']) {
      const dueDrill = await generateMemoryDrill({ mode, count: 1, memoryItemId: 'elements-song' }, null, dueNow);
      expect(dueDrill.spotCheckDue).toBe(true);

      const futureDrill = await generateMemoryDrill({ mode, count: 1, memoryItemId: 'elements-song' }, null, notDueNow);
      expect(futureDrill.spotCheckDue).toBe(false);
    }
  });

  it('generates element-flash drill for elements song', async () => {
    const drill = await generateMemoryDrill({ mode: 'element-flash', count: 5 });
    expect(drill).toBeTruthy();
    expect(drill.type).toBe('memory-element-flash');
    expect(drill.selfPaced).toBe(true);
    expect(drill.questions.length).toBe(5);

    for (const q of drill.questions) {
      expect(q.element).toBeTruthy();
      expect(q.expected).toBeTruthy();
      expect(['name-to-symbol', 'symbol-to-name']).toContain(q.direction);
    }
  });

  describe('element-flash active working set', () => {
    it('restricts unmastered candidates to a bounded working set ordered by atomic number', async () => {
      expect(ELEMENT_FLASH_WORKING_SET_SIZE).toBeGreaterThanOrEqual(6);
      expect(ELEMENT_FLASH_WORKING_SET_SIZE).toBeLessThanOrEqual(8);

      const expectedWorkingSet = ['H', 'He', 'Li', 'Be', 'B', 'C', 'N', 'O'].slice(0, ELEMENT_FLASH_WORKING_SET_SIZE);
      const candidates = selectElementFlashCandidates(ELEMENTS_SONG.content.elementMap, {});
      expect(candidates.map(([sym]) => sym)).toEqual(expectedWorkingSet);

      readJSONFile.mockResolvedValue({
        items: [{ ...ELEMENTS_SONG, mastery: { overallPct: 0, chunks: {}, elements: {} } }],
      });

      const allowed = new Set(expectedWorkingSet);
      for (let i = 0; i < 10; i++) {
        const drill = await generateMemoryDrill({ mode: 'element-flash', count: 5, memoryItemId: 'elements-song' });
        expect(drill.selfPaced).toBe(true);
        expect(drill.questions).toHaveLength(5);
        for (const q of drill.questions) {
          expect(allowed.has(q.element)).toBe(true);
        }
      }
    });

    it('keeps elements in the working set until mastered and refills open slots by atomic number', () => {
      // H has 2/2 (below MASTERY_MIN_ATTEMPTS=3) and He has 2/3 (below 0.8):
      // neither is mastered yet, so the working set stays H..O.
      const beforeMastery = selectElementFlashCandidates(ELEMENTS_SONG.content.elementMap, {
        H: { correct: 2, attempts: 2, recent: [1, 1] },
        He: { correct: 2, attempts: 3, recent: [1, 1, 0] },
      });
      expect(beforeMastery.map(([sym]) => sym)).toEqual(['H', 'He', 'Li', 'Be', 'B', 'C', 'N', 'O']);

      // Once H (1) and B (5) clear the mastery gate (3/3), they move to the
      // mastered pool and F (9) + Ne (10) refill the two open working-set slots.
      const afterMastery = selectElementFlashCandidates(ELEMENTS_SONG.content.elementMap, {
        H: { correct: 3, attempts: 3, recent: [1, 1, 1] },
        B: { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z' },
      });
      const activeUnmastered = afterMastery.slice(0, ELEMENT_FLASH_WORKING_SET_SIZE).map(([sym]) => sym);
      const masteredPool = afterMastery.slice(ELEMENT_FLASH_WORKING_SET_SIZE).map(([sym]) => sym);
      expect(activeUnmastered).toEqual(['He', 'Li', 'Be', 'C', 'N', 'O', 'F', 'Ne']);
      expect(masteredPool).toEqual(['H', 'B']);
    });

    it('orders working set by atomicNumber even when elementMap keys are out of order (Hg=80)', () => {
      // Master elements 1..24 so the next unmastered elements start at Mn (25), Fe (26)...
      // In elementsSongSeed.js, Hg (80) is stored right between Mn (25) and Fe (26).
      const elements = {};
      for (const [sym, info] of Object.entries(ELEMENTS_SONG.content.elementMap)) {
        if (info.atomicNumber <= 24) {
          elements[sym] = { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z' };
        }
      }
      const candidates = selectElementFlashCandidates(ELEMENTS_SONG.content.elementMap, elements);
      const activeUnmastered = candidates.slice(0, ELEMENT_FLASH_WORKING_SET_SIZE).map(([sym]) => sym);
      expect(activeUnmastered).toEqual(['Mn', 'Fe', 'Co', 'Ni', 'Cu', 'Zn', 'Ga', 'Ge']);
      expect(activeUnmastered).not.toContain('Hg');
    });

    it('preserves the 20% maintenance share of mastered elements alongside the active working set', async () => {
      const elements = {
        H: { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z', lastPracticed: '2026-06-01T00:00:00.000Z' },
        He: { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: '2026-06-02T00:00:00.000Z', lastPracticed: '2026-06-05T00:00:00.000Z' },
      };
      readJSONFile.mockResolvedValue({
        items: [{ ...ELEMENTS_SONG, mastery: { overallPct: 2, chunks: {}, elements } }],
      });

      const activeWorkingSet = new Set(['Li', 'Be', 'B', 'C', 'N', 'O', 'F', 'Ne']);
      const masteredSet = new Set(['H', 'He']);

      const drill = await generateMemoryDrill({ mode: 'element-flash', count: 5, memoryItemId: 'elements-song' });
      expect(drill.selfPaced).toBe(true);
      expect(drill.questions).toHaveLength(5);

      const unmasteredPicked = drill.questions.filter(q => activeWorkingSet.has(q.element));
      const masteredPicked = drill.questions.filter(q => masteredSet.has(q.element));
      expect(unmasteredPicked).toHaveLength(4);
      expect(masteredPicked).toHaveLength(1);
      // Oldest-practiced mastered element (H) is selected for maintenance.
      expect(masteredPicked[0].element).toBe('H');
    });
  });

  it('picks lowest mastery item by default', async () => {
    // Elements song (0% mastery) is auto-injected, plus two custom items
    // Item 'b' at 10% should be picked over 'a' at 90%, but elements song at 0% would win
    // So use memoryItemId config to test the selection with a specific item
    readJSONFile.mockResolvedValue({
      items: [
        { ...ELEMENTS_SONG, mastery: { overallPct: 95, chunks: {}, elements: {} } },
        { id: 'a', title: 'A', type: 'text', builtin: false, mastery: { overallPct: 90, chunks: {}, elements: {} }, content: { lines: [{ text: 'Line 1' }, { text: 'Line 2' }, { text: 'Line 3' }], chunks: [] } },
        { id: 'b', title: 'B', type: 'text', builtin: false, mastery: { overallPct: 10, chunks: {}, elements: {} }, content: { lines: [{ text: 'Line A' }, { text: 'Line B' }, { text: 'Line C' }], chunks: [] } },
      ]
    });
    const drill = await generateMemoryDrill({ mode: 'sequence', count: 1 });
    expect(drill.memoryItemId).toBe('b');
  });

  // Practice Plan per-item participation (issue #3252). A user who doesn't want
  // a memorized text in the daily rotation switches it off instead of deleting
  // it — deletion would throw away its mastery/schedule history.
  describe('enabled-item candidate pool', () => {
    const THREE_ITEMS = {
      items: [
        { ...ELEMENTS_SONG, mastery: { overallPct: 5, chunks: {}, elements: {} } },
        { id: 'a', title: 'A', type: 'text', builtin: false, mastery: { overallPct: 90, chunks: {}, elements: {} }, content: { lines: [{ text: 'Line 1' }, { text: 'Line 2' }, { text: 'Line 3' }], chunks: [] } },
        { id: 'b', title: 'B', type: 'text', builtin: false, mastery: { overallPct: 40, chunks: {}, elements: {} }, content: { lines: [{ text: 'Line A' }, { text: 'Line B' }, { text: 'Line C' }], chunks: [] } },
      ]
    };

    it('skips a disabled item when auto-picking the lowest-mastery target', async () => {
      readJSONFile.mockResolvedValue(THREE_ITEMS);
      // elements-song has the lowest mastery, so it would win — but it's off.
      const drill = await generateMemoryDrill(
        { mode: 'sequence', count: 1 },
        { memory: { items: { 'elements-song': { enabled: false } } } },
      );
      expect(drill.memoryItemId).toBe('b');
    });

    it('still honors an EXPLICIT memoryItemId for a disabled item (its own page)', async () => {
      readJSONFile.mockResolvedValue(THREE_ITEMS);
      const drill = await generateMemoryDrill(
        { mode: 'sequence', count: 1, memoryItemId: 'elements-song' },
        { memory: { items: { 'elements-song': { enabled: false } } } },
      );
      expect(drill.memoryItemId).toBe('elements-song');
    });

    it('falls back to every item when the plan leaves none enabled', async () => {
      readJSONFile.mockResolvedValue(THREE_ITEMS);
      const drill = await generateMemoryDrill(
        { mode: 'sequence', count: 1 },
        { topics: { memory: { enabled: false } } },
      );
      expect(drill.memoryItemId).toBe('elements-song');
    });

    it('behaves exactly as before when no config is passed (legacy callers)', async () => {
      readJSONFile.mockResolvedValue(THREE_ITEMS);
      const drill = await generateMemoryDrill({ mode: 'sequence', count: 1 });
      expect(drill.memoryItemId).toBe('elements-song');
    });

    it('honors dueOnly guard by skipping non-due items and disabled memory configs', async () => {
      const now = new Date('2026-07-01T00:00:00.000Z');
      readJSONFile.mockResolvedValue({
        items: [
          { ...ELEMENTS_SONG, schedule: { ease: 2.5, intervalDays: 5, nextReview: '2026-07-10T00:00:00.000Z', lastReviewed: '2026-06-30T00:00:00.000Z' } },
          {
            id: 'due-item', title: 'Due', type: 'text', builtin: false,
            mastery: { overallPct: 50, chunks: {}, elements: {} },
            schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-06-30T00:00:00.000Z', lastReviewed: '2026-06-29T00:00:00.000Z' },
            content: { lines: [{ text: 'Line A' }, { text: 'Line B' }], chunks: [] },
          },
        ],
      });

      const dueDrill = await generateMemoryDrill(
        { mode: 'sequence', count: 1, dueOnly: true },
        { sessionModules: ['mental-math', 'memory'], memory: { enabled: true } },
        now,
      );
      expect(dueDrill.memoryItemId).toBe('due-item');

      // Disabling the only due item returns null under dueOnly.
      const disabledItem = await generateMemoryDrill(
        { mode: 'sequence', count: 1, dueOnly: true },
        { sessionModules: ['mental-math', 'memory'], memory: { enabled: true, items: { 'due-item': { enabled: false } } } },
        now,
      );
      expect(disabledItem).toBeNull();

      // Removing memory from sessionModules or disabling memory returns null under dueOnly.
      const omittedModule = await generateMemoryDrill(
        { mode: 'sequence', count: 1, dueOnly: true },
        { sessionModules: ['mental-math'], memory: { enabled: true } },
        now,
      );
      expect(omittedModule).toBeNull();

      // Explicit memoryItemId under dueOnly still enforces due/enabled/mode checks:
      // a non-due explicit ID is replaced by an eligible due item for that mode.
      const replacedNonDue = await generateMemoryDrill(
        { mode: 'sequence', count: 1, memoryItemId: 'elements-song', dueOnly: true },
        { sessionModules: ['mental-math', 'memory'], memory: { enabled: true } },
        now,
      );
      expect(replacedNonDue.memoryItemId).toBe('due-item');

      // Mode compatibility: element-flash requires elements-song, which is not due,
      // so dueOnly returns null instead of falling back to due-item or non-due elements-song.
      const incompatibleDue = await generateMemoryDrill(
        { mode: 'element-flash', count: 1, memoryItemId: 'elements-song', dueOnly: true },
        { sessionModules: ['mental-math', 'memory'], memory: { enabled: true } },
        now,
      );
      expect(incompatibleDue).toBeNull();

      // A deleted explicit ID with no other due item returns null (never falls back to non-due).
      const deletedNoReplacement = await generateMemoryDrill(
        { mode: 'sequence', count: 1, memoryItemId: 'deleted-id', dueOnly: true },
        { sessionModules: ['mental-math', 'memory'], memory: { enabled: true, items: { 'due-item': { enabled: false } } } },
        now,
      );
      expect(deletedNoReplacement).toBeNull();

      // Explicit practice outside composition (no dueOnly) keeps its bypass behavior.
      const explicitNonDue = await generateMemoryDrill(
        { mode: 'sequence', count: 1, memoryItemId: 'elements-song' },
        { sessionModules: ['mental-math'], memory: { enabled: false } },
        now,
      );
      expect(explicitNonDue.memoryItemId).toBe('elements-song');
    });
  });

  describe('mastery-weighted selection and 20% maintenance share', () => {
    it('selects low-mastery chunks ahead of mastered chunks in fill-blank and mixes 20% maintenance', async () => {
      const item = {
        id: 'weighted-poem',
        title: 'Weighted Poem',
        type: 'poem',
        builtin: false,
        content: {
          lines: [
            { text: 'Mastered alpha line one' },
            { text: 'Mastered alpha line two' },
            { text: 'Mastered beta line one' },
            { text: 'Mastered beta line two' },
            { text: 'Weak gamma line one' },
            { text: 'Weak gamma line two' },
            { text: 'Unseen delta line one' },
            { text: 'Unseen delta line two' },
          ],
          chunks: [
            { id: 'c-mastered-1', label: 'M1', lineRange: [0, 1] },
            { id: 'c-mastered-2', label: 'M2', lineRange: [2, 3] },
            { id: 'c-weak', label: 'W', lineRange: [4, 5] },
            { id: 'c-unseen', label: 'U', lineRange: [6, 7] },
          ],
        },
        mastery: {
          overallPct: 50,
          chunks: {
            'c-mastered-1': { correct: 5, attempts: 5, recent: [1, 1, 1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z', lastPracticed: '2026-06-01T00:00:00.000Z' },
            'c-mastered-2': { correct: 5, attempts: 5, recent: [1, 1, 1, 1, 1], masteredAt: '2026-06-15T00:00:00.000Z', lastPracticed: '2026-06-15T00:00:00.000Z' },
            'c-weak': { correct: 1, attempts: 4, recent: [0, 0, 1, 0] },
          },
          elements: {},
        },
      };
      readJSONFile.mockResolvedValue({ items: [item] });

      // Count 5: 4 unmastered (80%) + 1 mastered maintenance (20%).
      const drill = await generateMemoryDrill({ mode: 'fill-blank', count: 5, memoryItemId: 'weighted-poem' });
      expect(drill.questions).toHaveLength(5);
      const masteredCount = drill.questions.filter(q => q.chunkId.startsWith('c-mastered')).length;
      const unmasteredCount = drill.questions.filter(q => !q.chunkId.startsWith('c-mastered')).length;
      expect(unmasteredCount).toBe(4);
      expect(masteredCount).toBe(1);

      // Count 2: guarantees 1 lowest-accuracy unmastered (c-unseen at 0%) + 1 oldest mastered (c-mastered-1).
      const small = await generateMemoryDrill({ mode: 'fill-blank', count: 2, memoryItemId: 'weighted-poem' });
      expect(small.questions).toHaveLength(2);
      expect(small.questions.filter(q => q.chunkId === 'c-unseen')).toHaveLength(1);
      expect(small.questions.filter(q => q.chunkId === 'c-mastered-1')).toHaveLength(1);
    });

    it('selects low-mastery chunks ahead of mastered chunks in sequence recall and mixes 20% maintenance', async () => {
      const item = {
        id: 'weighted-seq',
        title: 'Weighted Seq',
        type: 'poem',
        builtin: false,
        content: {
          lines: [
            { text: 'M1 start' },
            { text: 'M1 next' },
            { text: 'M2 start' },
            { text: 'M2 next' },
            { text: 'Weak start' },
            { text: 'Weak next' },
            { text: 'Unseen start' },
            { text: 'Unseen next' },
            { text: 'Unseen end' },
          ],
          chunks: [
            { id: 'c-mastered-1', label: 'M1', lineRange: [0, 1] },
            { id: 'c-mastered-2', label: 'M2', lineRange: [2, 3] },
            { id: 'c-weak', label: 'W', lineRange: [4, 5] },
            { id: 'c-unseen', label: 'U', lineRange: [6, 8] },
          ],
        },
        mastery: {
          overallPct: 50,
          chunks: {
            'c-mastered-1': { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z', lastPracticed: '2026-06-01T00:00:00.000Z' },
            'c-mastered-2': { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-06-10T00:00:00.000Z', lastPracticed: '2026-06-10T00:00:00.000Z' },
            'c-weak': { correct: 1, attempts: 2, recent: [1, 0] },
          },
          elements: {},
        },
      };
      readJSONFile.mockResolvedValue({ items: [item] });

      const drill = await generateMemoryDrill({ mode: 'sequence', count: 5, memoryItemId: 'weighted-seq' });
      expect(drill.questions).toHaveLength(5);
      const masteredCount = drill.questions.filter(q => q.chunkId.startsWith('c-mastered')).length;
      const unmasteredCount = drill.questions.filter(q => !q.chunkId.startsWith('c-mastered')).length;
      expect(unmasteredCount).toBe(4);
      expect(masteredCount).toBe(1);
    });

    it('selects unmastered and lowest-accuracy elements ahead of mastered elements in element-flash with 20% maintenance', async () => {
      const allSymbols = Object.keys(ELEMENTS_SONG.content.elementMap);
      const unmasteredSymbols = new Set(['H', 'He', 'Li', 'Be']);
      const elements = {};
      for (const sym of allSymbols) {
        if (!unmasteredSymbols.has(sym)) {
          elements[sym] = { correct: 5, attempts: 5, recent: [1, 1, 1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z' };
        }
      }
      elements.Li = { correct: 1, attempts: 2, recent: [1, 0] };
      elements.Be = { correct: 1, attempts: 2, recent: [1, 0] };

      readJSONFile.mockResolvedValue({
        items: [{ ...ELEMENTS_SONG, mastery: { overallPct: 96, chunks: {}, elements } }],
      });

      const drill = await generateMemoryDrill({ mode: 'element-flash', count: 5, memoryItemId: 'elements-song' });
      expect(drill.questions).toHaveLength(5);
      const pickedUnmastered = drill.questions.filter(q => unmasteredSymbols.has(q.element));
      const pickedMastered = drill.questions.filter(q => !unmasteredSymbols.has(q.element));
      expect(pickedUnmastered).toHaveLength(4);
      expect(pickedMastered).toHaveLength(1);

      // Count 2 guarantees 1 lowest-accuracy unmastered (H or He) + 1 mastered maintenance element.
      const small = await generateMemoryDrill({ mode: 'element-flash', count: 2, memoryItemId: 'elements-song' });
      expect(small.questions).toHaveLength(2);
      expect(small.questions.filter(q => ['H', 'He'].includes(q.element))).toHaveLength(1);
      expect(small.questions.filter(q => !unmasteredSymbols.has(q.element))).toHaveLength(1);
    });

    it('selectMasteryWeighted with count 3 returns 2 unmastered entries and 1 oldest-practiced mastered entry', () => {
      const stats = {
        u1: { correct: 0, attempts: 2, recent: [0, 0] },
        u2: { correct: 1, attempts: 3, recent: [1, 0, 0] },
        u3: { correct: 1, attempts: 2, recent: [1, 0] },
        mRecent: { correct: 5, attempts: 5, recent: [1, 1, 1, 1, 1], masteredAt: '2026-06-15T00:00:00.000Z', lastPracticed: '2026-06-20T00:00:00.000Z' },
        mOldest: { correct: 5, attempts: 5, recent: [1, 1, 1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z', lastPracticed: '2026-06-01T00:00:00.000Z' },
      };
      const picked = selectMasteryWeighted(['u1', 'u2', 'u3', 'mRecent', 'mOldest'], 3, id => stats[id]);
      expect(picked).toHaveLength(3);
      expect(picked.slice(0, 2)).toEqual(['u1', 'u2']);
      expect(picked[2]).toBe('mOldest');

      // Count 1 still prioritizes unmastered only.
      expect(selectMasteryWeighted(['u1', 'u2', 'mOldest'], 1, id => stats[id])).toEqual(['u1']);
    });

    it('records delayed recall from a 3-question drill on a due partially mastered item after 24 hours', async () => {
      const now = new Date('2026-06-20T12:00:00.000Z');
      const item = {
        id: 'short-run-item',
        title: 'Short Run Poem',
        type: 'poem',
        builtin: false,
        schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-06-19T00:00:00.000Z', lastReviewed: '2026-06-18T00:00:00.000Z' },
        content: {
          lines: [
            { text: 'Mastered alpha line one' },
            { text: 'Mastered alpha line two' },
            { text: 'Weak gamma line one' },
            { text: 'Weak gamma line two' },
            { text: 'Unseen delta line one' },
            { text: 'Unseen delta line two' },
          ],
          chunks: [
            { id: 'c-mastered', label: 'M', lineRange: [0, 1] },
            { id: 'c-weak', label: 'W', lineRange: [2, 3] },
            { id: 'c-unseen', label: 'U', lineRange: [4, 5] },
          ],
        },
        mastery: {
          overallPct: 33,
          chunks: {
            'c-mastered': {
              correct: 5,
              attempts: 5,
              recent: [1, 1, 1, 1, 1],
              masteredAt: '2026-06-10T00:00:00.000Z',
              lastPracticed: '2026-06-18T00:00:00.000Z',
            },
            'c-weak': { correct: 1, attempts: 4, recent: [0, 0, 1, 0] },
          },
          elements: {},
          retention: { status: 'learning' },
        },
      };
      readJSONFile.mockResolvedValue({ items: [item] });

      const drill = await generateMemoryDrill({ mode: 'fill-blank', count: 3, memoryItemId: 'short-run-item' });
      expect(drill.questions).toHaveLength(3);
      expect(drill.questions.filter(q => q.chunkId === 'c-mastered')).toHaveLength(1);

      const results = drill.questions.map(q => ({ chunkId: q.chunkId, correct: true }));
      const delayed = collectDelayedRecallResults(item, results, now);
      expect(delayed).toHaveLength(1);
      expect(delayed[0].chunkId).toBe('c-mastered');
    });
  });
});

// =============================================================================
// PRACTICE & MASTERY
// =============================================================================

describe('submitPractice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile
      .mockResolvedValueOnce({
        items: [{
          ...ELEMENTS_SONG,
          mastery: { overallPct: 0, chunks: {}, elements: {} }
        }]
      })
      .mockResolvedValueOnce({ entries: [] }); // training log
  });

  it('updates element mastery on practice submission', async () => {
    const result = await submitPractice('elements-song', {
      mode: 'element-flash',
      chunkId: null,
      results: [
        { correct: true, element: 'H' },
        { correct: false, element: 'He' },
        { correct: true, element: 'Li' },
      ],
      totalMs: 5000,
    });

    expect(result).toBeTruthy();
    expect(result.mastery.elements.H.correct).toBe(1);
    expect(result.mastery.elements.H.attempts).toBe(1);
    expect(result.mastery.elements.H.lastPracticed).toEqual(expect.any(String));
    expect(result.mastery.elements.He.correct).toBe(0);
    expect(result.mastery.elements.He.attempts).toBe(1);
    expect(result.mastery.elements.He.lastPracticed).toEqual(expect.any(String));
    expect(result.mastery.elements.Li.lastPracticed).toEqual(expect.any(String));
  });

  it('updates chunk mastery when chunkId provided', async () => {
    const result = await submitPractice('elements-song', {
      mode: 'fill-blank',
      chunkId: 'verse-1',
      results: [
        { correct: true },
        { correct: true },
        { correct: false },
      ],
      totalMs: 10000,
    });

    expect(result.mastery.chunks['verse-1'].correct).toBe(2);
    expect(result.mastery.chunks['verse-1'].attempts).toBe(3);
    expect(result.mastery.chunks['verse-1'].lastPracticed).toBeTruthy();
  });

  it('records learn as exposure without changing mastery, schedule, or correctness', async () => {
    const result = await submitPractice('elements-song', {
      mode: 'learn',
      chunkId: 'verse-1',
      // Accept the legacy synthetic success too; passive study must ignore it.
      results: [{ correct: true, element: 'H' }],
      totalMs: 12000,
    });

    expect(result.mastery.overallPct).toBe(0);
    expect(result.mastery.elements).toEqual({});
    expect(result.schedule.lastReviewed).toBeNull();
    expect(atomicWrite.mock.calls.some(([path]) => String(path).includes('post-memory-items'))).toBe(false);

    const trainingWrite = atomicWrite.mock.calls.find(([path]) => String(path).includes('post-training-log'));
    expect(trainingWrite).toBeTruthy();
    expect(trainingWrite[1].entries.at(-1)).toMatchObject({ mode: 'learn', totalMs: 12000 });
    expect(trainingWrite[1].entries.at(-1)).not.toHaveProperty('correct');
    expect(trainingWrite[1].entries.at(-1)).not.toHaveProperty('total');
  });

  it('scores typed speed-run as retrieval, deriving canonical chunks/elements and preserving early-finish prefix outside due audits', async () => {
    const saveRunSpy = vi.spyOn(postRunStore, 'saveStoredTrainingRun');
    try {
      const line0 = ELEMENTS_SONG.content.lines[0].text;
      const line1 = ELEMENTS_SONG.content.lines[1].text;
      const line2 = ELEMENTS_SONG.content.lines[2].text;
      const result = await submitPractice('elements-song', {
        mode: 'speed-run',
        protocol: 'typed-v1',
        chunkId: null,
        results: [
          // Forged client chunkId, elements, and correct flags must be ignored in favor of canonical content + isRecallMatch.
          { lineIndex: 0, chunkId: 'verse-5', correct: false, expected: line0, answered: line0.toLowerCase(), elements: ['Au'] },
          { lineIndex: 1, chunkId: 'coda', correct: false, expected: line1, answered: line1, elements: ['Ag'] },
          { lineIndex: 2, chunkId: 'appendix', correct: true, expected: line2, answered: 'wrong answer', elements: ['Au'] },
        ],
        totalMs: 9500,
      });

      expect(result).toBeTruthy();
      expect(result.mastery.chunks['verse-1']).toMatchObject({
        correct: 2,
        attempts: 3,
        recent: [1, 1, 0],
      });
      expect(result.mastery.chunks['verse-5']).toBeUndefined();
      expect(result.mastery.chunks.coda).toBeUndefined();
      expect(result.mastery.elements.Sb).toMatchObject({ correct: 1, attempts: 1 });
      expect(result.mastery.elements.H).toMatchObject({ correct: 1, attempts: 1 });
      expect(result.mastery.elements.Ni).toMatchObject({ correct: 0, attempts: 1 });
      expect(result.mastery.elements.Au).toBeUndefined();
      expect(result.mastery.elements.Ag).toBeUndefined();
      expect(result.schedule.lastReviewed).toEqual(expect.any(String));

      expect(saveRunSpy).toHaveBeenCalledTimes(1);
      const savedRun = saveRunSpy.mock.calls[0][0];
      expect(savedRun.attempts[0]).toMatchObject({
        module: 'memory',
        drillType: 'speed-run',
        correct: false,
        score: expect.closeTo(66.6667, 2),
        latencyMs: 9500,
        completion: 1,
        hintUsed: false,
      });
      expect(savedRun.attempts[0].data).toMatchObject({
        mode: 'speed-run',
        correct: 2,
        total: 3,
        totalMs: 9500,
      });
      expect(JSON.stringify(savedRun.attempts[0].data)).not.toContain('antimony');
    } finally {
      saveRunSpy.mockRestore();
    }
  });

  it('keeps legacy speed-run submissions without typed protocol as passive exposure even on a due attested item', async () => {
    const saveRunSpy = vi.spyOn(postRunStore, 'saveStoredTrainingRun');
    try {
      const dueAttested = {
        id: 'due-legacy-poem',
        title: 'Due Legacy Poem',
        type: 'poem',
        builtin: false,
        content: {
          lines: [{ text: 'First line' }, { text: 'Second line' }],
          chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 1] }],
        },
        mastery: {
          overallPct: 100,
          chunks: {
            'verse-1': {
              correct: 0,
              attempts: 0,
              masteredAt: '2026-06-01T00:00:00.000Z',
              masterySource: 'attested',
            },
          },
          elements: {},
          retention: {
            status: 'attested',
            attestedAt: '2026-06-01T00:00:00.000Z',
            spotCheckAt: '2026-06-15T00:00:00.000Z',
            spotCheckCompletedAt: null,
            lapsedAt: null,
          },
        },
        schedule: { ease: 2.5, intervalDays: 30, nextReview: '2026-06-15T00:00:00.000Z', lastReviewed: null },
      };

      readJSONFile.mockReset();
      readJSONFile
        .mockResolvedValueOnce({ items: [dueAttested] })
        .mockResolvedValueOnce({ items: [dueAttested] })
        .mockResolvedValueOnce({ entries: [] });

      const result = await submitPractice('due-legacy-poem', {
        mode: 'speed-run',
        chunkId: null,
        results: [
          { correct: true, expected: 'First line', answered: 'First line' },
          { correct: true, expected: 'Second line', answered: 'Second line' },
        ],
        totalMs: 4200,
      });

      expect(result).toBeTruthy();
      expect(result.mastery.retention.status).toBe('attested');
      expect(result.mastery.retention.spotCheckCompletedAt).toBeNull();
      expect(result.mastery.recallChecks).toBeUndefined();
      // Passive exposure while due stamps studiedWhileDueAt on disk.
      const memoryWrite = atomicWrite.mock.calls.find(([p]) => String(p).includes('post-memory-items'));
      expect(memoryWrite).toBeTruthy();
      const persisted = memoryWrite[1].items.find(i => i.id === 'due-legacy-poem');
      expect(persisted.mastery.retention.studiedWhileDueAt).toEqual(expect.any(String));
      expect(persisted.mastery.retention.spotCheckCompletedAt).toBeNull();
      expect(saveRunSpy.mock.calls[0][0].attempts[0]).toMatchObject({
        drillType: 'speed-run',
        correct: null,
        score: null,
        completion: null,
      });
    } finally {
      saveRunSpy.mockRestore();
    }
  });

  it('records a real recall check during a due spot check on typed speed-run without stamping studiedWhileDueAt', async () => {
    const dueItem = {
      id: 'due-speed-poem',
      title: 'Due Speed Poem',
      type: 'poem',
      builtin: false,
      content: {
        lines: [{ text: 'First line' }, { text: '***' }, { text: 'Second line' }],
        chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 2] }],
      },
      mastery: {
        overallPct: 100,
        chunks: {
          'verse-1': {
            correct: 3,
            attempts: 3,
            recent: [1, 1, 1],
            masteredAt: '2026-06-01T00:00:00.000Z',
            lastPracticed: '2026-06-01T00:00:00.000Z',
          },
        },
        elements: {},
        retention: {
          status: 'mastered',
          masteredAt: '2026-06-01T00:00:00.000Z',
          spotCheckAt: '2026-06-15T00:00:00.000Z',
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      },
      schedule: { ease: 2.5, intervalDays: 30, nextReview: '2026-06-15T00:00:00.000Z', lastReviewed: '2026-06-01T00:00:00.000Z' },
    };

    readJSONFile.mockReset();
    readJSONFile
      .mockResolvedValueOnce({ items: [dueItem] })
      .mockResolvedValueOnce({ entries: [] });

    const result = await submitPractice('due-speed-poem', {
      mode: 'speed-run',
      protocol: 'typed-v1',
      chunkId: null,
      results: [
        { lineIndex: 0, correct: true, expected: 'First line', answered: 'first line' },
        { lineIndex: 2, correct: true, expected: 'Second line', answered: 'Second line!' },
      ],
      totalMs: 4200,
    });

    expect(result).toBeTruthy();
    expect(result.mastery.retention.studiedWhileDueAt).toBeUndefined();
    expect(result.mastery.retention.spotCheckCompletedAt).toEqual(expect.any(String));
    expect(result.mastery.recallChecks).toHaveLength(1);
    expect(result.mastery.recallChecks[0]).toMatchObject({ correct: 2, total: 2 });
  });

  it('re-checks typed speed-run answers with isRecallMatch and refuses stale, reordered, or partial due submissions', async () => {
    const makeDuePoem = () => ({
      id: 'due-verify-poem',
      title: 'Due Verify Poem',
      type: 'poem',
      builtin: false,
      content: {
        lines: [{ text: 'First line' }, { text: 'Second line' }],
        chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 1] }],
      },
      mastery: {
        overallPct: 100,
        chunks: {
          'verse-1': {
            correct: 3,
            attempts: 3,
            recent: [1, 1, 1],
            masteredAt: '2026-06-01T00:00:00.000Z',
            lastPracticed: '2026-06-01T00:00:00.000Z',
          },
        },
        elements: {},
        retention: {
          status: 'mastered',
          masteredAt: '2026-06-01T00:00:00.000Z',
          spotCheckAt: '2026-06-15T00:00:00.000Z',
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      },
      schedule: { ease: 2.5, intervalDays: 30, nextReview: '2026-06-15T00:00:00.000Z', lastReviewed: '2026-06-01T00:00:00.000Z' },
    });

    // Forged `correct: true` with wrong typed answers must fail and lapse the spot check.
    readJSONFile.mockReset();
    readJSONFile
      .mockResolvedValueOnce({ items: [makeDuePoem()] })
      .mockResolvedValueOnce({ entries: [] });

    const forgedResult = await submitPractice('due-verify-poem', {
      mode: 'speed-run',
      protocol: 'typed-v1',
      chunkId: null,
      results: [
        { lineIndex: 0, correct: true, expected: 'First line', answered: 'Wrong answer' },
        { lineIndex: 1, correct: true, expected: 'Second line', answered: 'Wrong answer' },
      ],
      totalMs: 3000,
    });
    expect(forgedResult.mastery.retention.status).toBe('lapsed');
    expect(forgedResult.mastery.retention.spotCheckCompletedAt).toBeNull();
    expect(forgedResult.mastery.recallChecks[0]).toMatchObject({ correct: 0, total: 2 });

    // Partial sequence during a due spot check must be refused.
    readJSONFile.mockReset();
    readJSONFile.mockResolvedValueOnce({ items: [makeDuePoem()] });
    await expect(submitPractice('due-verify-poem', {
      mode: 'speed-run',
      protocol: 'typed-v1',
      chunkId: null,
      results: [{ lineIndex: 0, correct: true, expected: 'First line', answered: 'First line' }],
      totalMs: 1500,
    })).rejects.toThrow(/full sequence/i);

    // Invented/stale expected line must be refused.
    readJSONFile.mockReset();
    readJSONFile.mockResolvedValueOnce({ items: [makeDuePoem()] });
    await expect(submitPractice('due-verify-poem', {
      mode: 'speed-run',
      protocol: 'typed-v1',
      chunkId: null,
      results: [
        { lineIndex: 0, correct: true, expected: 'Invented line', answered: 'Invented line' },
        { lineIndex: 1, correct: true, expected: 'Second line', answered: 'Second line' },
      ],
      totalMs: 1500,
    })).rejects.toThrow(/does not match stored line/i);

    // Reordered lineIndex must be refused.
    readJSONFile.mockReset();
    readJSONFile.mockResolvedValueOnce({ items: [makeDuePoem()] });
    await expect(submitPractice('due-verify-poem', {
      mode: 'speed-run',
      protocol: 'typed-v1',
      chunkId: null,
      results: [
        { lineIndex: 1, correct: true, expected: 'Second line', answered: 'Second line' },
        { lineIndex: 0, correct: true, expected: 'First line', answered: 'First line' },
      ],
      totalMs: 1500,
    })).rejects.toThrow(/lineIndex mismatch/i);
  });

  it('honors studiedWhileDueAt on a due typed speed-run so reading the answers first cannot verify mastery', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const studiedDueItem = {
        id: 'studied-due-poem',
        title: 'Studied Due Poem',
        type: 'poem',
        builtin: false,
        content: {
          lines: [{ text: 'First line' }, { text: 'Second line' }, { text: 'Third line' }],
          chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 2] }],
        },
        mastery: {
          overallPct: 100,
          chunks: {
            'verse-1': {
              correct: 3,
              attempts: 3,
              recent: [1, 1, 1],
              masteredAt: '2026-06-01T00:00:00.000Z',
              masterySource: 'attested',
            },
          },
          elements: {},
          retention: {
            status: 'attested',
            attestedAt: '2026-06-01T00:00:00.000Z',
            spotCheckAt: '2026-07-01T00:00:00.000Z',
            spotCheckCompletedAt: null,
            lapsedAt: null,
            studiedWhileDueAt: '2026-07-31T23:55:00.000Z',
          },
        },
        schedule: { ease: 2.5, intervalDays: 30, nextReview: '2026-07-01T00:00:00.000Z', lastReviewed: null },
      };

      readJSONFile.mockReset();
      readJSONFile
        .mockResolvedValueOnce({ items: [studiedDueItem] })
        .mockResolvedValueOnce({ entries: [] });

      const result = await submitPractice('studied-due-poem', {
        mode: 'speed-run',
        protocol: 'typed-v1',
        chunkId: null,
        results: [
          { lineIndex: 0, correct: true, expected: 'First line', answered: 'First line' },
          { lineIndex: 1, correct: true, expected: 'Second line', answered: 'Second line' },
          { lineIndex: 2, correct: true, expected: 'Third line', answered: 'Third line' },
        ],
        totalMs: 4000,
      });

      expect(result.mastery.recallChecks).toHaveLength(1);
      expect(result.mastery.recallChecks[0]).toMatchObject({ correct: 0, total: 3 });
      expect(result.mastery.retention.status).toBe('lapsed');
      expect(result.mastery.retention.spotCheckCompletedAt).toBeNull();
      expect(result.mastery.retention.lapsedAt).toBe(now.toISOString());
      expect(result.mastery.chunks['verse-1'].masteredAt).toBeUndefined();
      expect(result.mastery.chunks['verse-1'].masterySource).toBeUndefined();
      expect(result.mastery.overallPct).toBe(0);
      expect(isMemoryItemDue({ mastery: result.mastery, schedule: result.schedule }, now)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stamps the training-log entry date in the user local timezone (issue #2681)', async () => {
    // 2026-07-16T05:00Z = 2026-07-15 22:00 PDT — UTC day July 16, LA day July 15.
    // The logged practice must key off the local day so it counts toward today's
    // unified streak, with the exact instant preserved in `timestamp`.
    memorySettingsState.current = { timezone: 'America/Los_Angeles' };
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-16T05:00:00.000Z'));
    try {
      await submitPractice('elements-song', {
        mode: 'element-flash', chunkId: null,
        results: [{ correct: true, element: 'H' }], totalMs: 1000,
      });
      const trainingWrite = atomicWrite.mock.calls.find(([p]) => String(p).includes('post-training-log'));
      expect(trainingWrite).toBeTruthy();
      const entry = trainingWrite[1].entries.at(-1);
      expect(entry.date).toBe('2026-07-15');
      expect(entry.timestamp).toBe('2026-07-16T05:00:00.000Z');
    } finally {
      vi.useRealTimers();
      memorySettingsState.current = { timezone: 'UTC' };
    }
  });
});

describe('advanceScheduleFromSession', () => {
  const now = new Date('2026-07-01T00:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('advances the schedule of the referenced item (a POST-session review counts like submitPractice)', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        schedule: { ease: 2.5, intervalDays: 0, nextReview: now.toISOString(), lastReviewed: null },
      }],
    });

    const schedule = await advanceScheduleFromSession('elements-song', 1, now);

    expect(schedule).toBeTruthy();
    expect(schedule.intervalDays).toBeGreaterThan(0);
    expect(schedule.lastReviewed).toBe(now.toISOString());
    expect(atomicWrite).toHaveBeenCalledTimes(1);
    const [, written] = atomicWrite.mock.calls[0];
    expect(written.items.find(i => i.id === 'elements-song').schedule).toEqual(schedule);
  });

  it('returns null and writes nothing when memoryItemId is absent', async () => {
    const schedule = await advanceScheduleFromSession(undefined, 1, now);
    expect(schedule).toBeNull();
    expect(readJSONFile).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('returns null and writes nothing when the item id does not match any item', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [{ ...ELEMENTS_SONG }] });

    const schedule = await advanceScheduleFromSession('does-not-exist', 1, now);

    expect(schedule).toBeNull();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('resets the item to due-now on a miss-heavy review (ratio < 0.6)', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        schedule: { ease: 2.5, intervalDays: 6, nextReview: now.toISOString(), lastReviewed: '2026-06-20T00:00:00.000Z' },
      }],
    });

    const schedule = await advanceScheduleFromSession('elements-song', 0, now);

    expect(schedule.intervalDays).toBe(0);
    expect(schedule.nextReview).toBe(now.toISOString());
  });
});

describe('mergeMasteryFromSession', () => {
  const now = new Date('2026-07-01T00:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null and writes nothing when memoryItemId is absent', async () => {
    const result = await mergeMasteryFromSession(undefined, [{ chunkId: 'verse-1', correct: true }], now);
    expect(result).toBeNull();
    expect(readJSONFile).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('returns null and writes nothing when questions is empty or absent', async () => {
    expect(await mergeMasteryFromSession('elements-song', [], now)).toBeNull();
    expect(await mergeMasteryFromSession('elements-song', undefined, now)).toBeNull();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('returns null and writes nothing when the item id does not match any item', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [{ ...ELEMENTS_SONG }] });
    const result = await mergeMasteryFromSession('does-not-exist', [{ chunkId: 'verse-1', correct: true }], now);
    expect(result).toBeNull();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('buckets per-question chunk attribution (memory-sequence) into chunk mastery', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        mastery: { overallPct: 0, chunks: {}, elements: {} },
      }],
    });

    const result = await mergeMasteryFromSession('elements-song', [
      { chunkId: 'verse-1', correct: true },
      { chunkId: 'verse-1', correct: false },
      { chunkId: 'verse-2', correct: true },
    ], now);

    expect(result.chunks['verse-1']).toEqual({ correct: 1, attempts: 2, lastPracticed: now.toISOString(), recent: [1, 0] });
    expect(result.chunks['verse-2']).toEqual({ correct: 1, attempts: 1, lastPracticed: now.toISOString(), recent: [1] });
    expect(atomicWrite).toHaveBeenCalledTimes(1);
  });

  it('buckets per-question element attribution (memory-element-flash) into element mastery', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        mastery: { overallPct: 0, chunks: {}, elements: {} },
      }],
    });

    const result = await mergeMasteryFromSession('elements-song', [
      { element: 'H', correct: true },
      { element: 'H', correct: true },
      { element: 'He', correct: false },
    ], now);

    expect(result.elements.H).toEqual({ correct: 2, attempts: 2, lastPracticed: now.toISOString(), recent: [1, 1] });
    expect(result.elements.He).toEqual({ correct: 0, attempts: 1, lastPracticed: now.toISOString(), recent: [0] });
  });

  it('accumulates onto existing mastery counts rather than overwriting them', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        mastery: {
          overallPct: 0,
          chunks: { 'verse-1': { correct: 2, attempts: 3, lastPracticed: '2026-06-01T00:00:00.000Z' } },
          elements: {},
        },
      }],
    });

    const result = await mergeMasteryFromSession('elements-song', [
      { chunkId: 'verse-1', correct: true },
    ], now);

    expect(result.chunks['verse-1']).toEqual({ correct: 3, attempts: 4, lastPracticed: now.toISOString(), recent: [1] });
  });

  it('ignores questions with neither chunkId nor element', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        mastery: { overallPct: 0, chunks: {}, elements: {} },
      }],
    });

    const result = await mergeMasteryFromSession('elements-song', [
      { correct: true },
    ], now);

    expect(result.chunks).toEqual({});
    expect(result.elements).toEqual({});
  });

  it('recomputes overallPct after merging', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        mastery: { overallPct: 0, chunks: {}, elements: {} },
      }],
    });

    // 3 correct/3 attempts >= 0.8 accuracy threshold with >=3 attempts marks
    // element mastered per computeOverallMastery's elements-song branch.
    const result = await mergeMasteryFromSession('elements-song', [
      { element: 'H', correct: true },
      { element: 'H', correct: true },
      { element: 'H', correct: true },
    ], now);

    expect(result.overallPct).toBeGreaterThan(0);
  });
});

describe('applySessionToMemoryItems (consolidated one-pass, issue #2098)', () => {
  const now = new Date('2026-07-01T00:00:00.000Z');

  const seedItem = () => ({
    ...ELEMENTS_SONG,
    schedule: { ease: 2.5, intervalDays: 0, nextReview: now.toISOString(), lastReviewed: null },
    mastery: { overallPct: 0, chunks: {}, elements: {} },
  });

  beforeEach(() => vi.clearAllMocks());

  it('reads and writes the memory file exactly once regardless of task count', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [seedItem()] });
    await applySessionToMemoryItems([
      { memoryItemId: 'elements-song', questions: [{ chunkId: 'verse-1', correct: true }] },
      { memoryItemId: 'elements-song', questions: [{ chunkId: 'verse-2', correct: true }] },
    ], now);
    expect(readJSONFile).toHaveBeenCalledTimes(1);
    expect(atomicWrite).toHaveBeenCalledTimes(1);
  });

  it('skips the write entirely for a session with no memory tasks', async () => {
    const result = await applySessionToMemoryItems([{ type: 'doubling-chain' }], now);
    expect(result).toEqual({ updated: 0 });
    expect(readJSONFile).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('produces schedule + mastery IDENTICAL to the legacy two-pass path', async () => {
    const questions = [
      { chunkId: 'verse-1', correct: true },
      { chunkId: 'verse-1', correct: false },
      { chunkId: 'verse-2', correct: true },
    ];
    const ratio = questions.filter(q => q.correct).length / questions.length;

    // Legacy path: advanceScheduleFromSession THEN mergeMasteryFromSession, each
    // its own load+save. Feed a fresh item to each call (mocked reads).
    readJSONFile.mockResolvedValueOnce({ items: [seedItem()] }); // advance schedule read
    const legacySchedule = await advanceScheduleFromSession('elements-song', ratio, now);
    readJSONFile.mockResolvedValueOnce({ items: [seedItem()] }); // mastery merge read
    const legacyMastery = await mergeMasteryFromSession('elements-song', questions, now);

    // Consolidated path: single load+save applying both.
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [seedItem()] });
    await applySessionToMemoryItems([{ memoryItemId: 'elements-song', questions }], now);
    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');

    expect(written.schedule).toEqual(legacySchedule);
    expect(written.mastery.chunks).toEqual(legacyMastery.chunks);
    expect(written.mastery.elements).toEqual(legacyMastery.elements);
    expect(written.mastery.overallPct).toEqual(legacyMastery.overallPct);
  });

  it('counts every indexed fill-blank response as its own mastery attempt', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [seedItem()] });
    await applySessionToMemoryItems([{
      type: 'memory-fill-blank',
      memoryItemId: 'elements-song',
      questions: [{
        prompt: 'The ____ ____',
        expected: 'quick',
        answered: [
          { index: 1, value: 'quick', expected: 'quick', correct: true },
          { index: 2, value: 'slow', expected: 'fox', correct: false },
          { index: 3, value: 'late', expected: 'runner', correct: false },
        ],
        correct: false,
        chunkId: 'verse-1',
      }],
    }], now);

    const written = atomicWrite.mock.calls[0][1].items[0];
    expect(written.mastery.chunks['verse-1']).toEqual({
      correct: 1,
      attempts: 3,
      lastPracticed: now.toISOString(),
      recent: [1, 0, 0],
    });
    expect(written.schedule.intervalDays).toBe(0);
  });

  it('stamps lastPracticed on element stats during POST-session merges and sorts mastered elements by lastPracticed in drills', async () => {
    const day0 = new Date('2026-07-01T00:00:00.000Z');
    const day2 = new Date('2026-07-03T00:00:00.000Z');
    const item = seedItem();
    readJSONFile.mockResolvedValueOnce({ items: [item] });

    await applySessionToMemoryItems([{
      type: 'memory-element-flash',
      memoryItemId: 'elements-song',
      questions: [
        { element: 'H', correct: true },
        { element: 'H', correct: true },
        { element: 'H', correct: true },
      ],
    }], day0);

    const afterDay0 = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    expect(afterDay0.mastery.elements.H.lastPracticed).toBe(day0.toISOString());

    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [afterDay0] });
    await applySessionToMemoryItems([{
      type: 'memory-element-flash',
      memoryItemId: 'elements-song',
      questions: [
        { element: 'He', correct: true },
        { element: 'He', correct: true },
        { element: 'He', correct: true },
      ],
    }], day2);

    const afterDay2 = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    expect(afterDay2.mastery.elements.He.lastPracticed).toBe(day2.toISOString());

    // selectMasteryWeighted picks H (practiced day0) over He (practiced day2) for maintenance.
    const picked = selectMasteryWeighted(
      ['H', 'He', 'Li', 'Be', 'B', 'C'],
      5,
      sym => afterDay2.mastery.elements[sym] || null,
    );
    expect(picked).toHaveLength(5);
    expect(picked[4]).toBe('H');
  });

  it('excludes unseen early-finish questions (including expanded multi-blank rows) from schedule ratio, recall checks, and mastery', async () => {
    const day0 = '2026-06-29T00:00:00.000Z';
    const item = {
      ...seedItem(),
      schedule: { ease: 2.5, intervalDays: 1, nextReview: now.toISOString(), lastReviewed: day0 },
      mastery: {
        overallPct: 50,
        chunks: {
          'verse-1': { correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] },
          'verse-2': { correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] },
        },
        elements: {
          H: { correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] },
          He: { correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] },
          Li: { correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] },
        },
        recallChecks: [],
      },
    };
    readJSONFile.mockResolvedValueOnce({ items: [item] });

    const res = await applySessionToMemoryItems([{
      type: 'memory-fill-blank',
      memoryItemId: 'elements-song',
      questions: [
        {
          prompt: 'Seen ____',
          expected: 'hydrogen',
          answered: [{ index: 0, value: 'hydrogen', expected: 'hydrogen', correct: true, element: 'H' }],
          correct: true,
          chunkId: 'verse-1',
        },
        {
          prompt: 'Unseen ____ ____',
          expected: 'helium',
          answered: [
            { index: 0, value: null, expected: 'helium', correct: false, element: 'He' },
            { index: 1, value: null, expected: 'lithium', correct: false, element: 'Li' },
          ],
          correct: false,
          chunkId: 'verse-2',
          unseen: true,
        },
      ],
    }], now);

    expect(res).toEqual({ updated: 1 });
    const written = atomicWrite.mock.calls[0][1].items[0];
    // Ratio is 1/1 = 1.0 (not 1/3), so interval advances instead of resetting to 0.
    expect(written.schedule.intervalDays).toBeGreaterThan(1);
    // Only seen chunk/element received the new attempt; unseen verse-2 / He / Li stayed untouched.
    expect(written.mastery.chunks['verse-1'].attempts).toBe(4);
    expect(written.mastery.chunks['verse-2']).toEqual({ correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] });
    expect(written.mastery.elements.H.attempts).toBe(4);
    expect(written.mastery.elements.He).toEqual({ correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] });
    expect(written.mastery.elements.Li).toEqual({ correct: 3, attempts: 3, lastPracticed: day0, recent: [1, 1, 1] });
    // Delayed recall check recorded only the 1 seen passed attempt, not the 2 unseen misses.
    expect(written.mastery.recallChecks).toHaveLength(1);
    expect(written.mastery.recallChecks[0]).toMatchObject({ total: 1, correct: 1 });
  });

  it('skips updating a memory item when every question in the task is marked unseen', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [seedItem()] });
    const res = await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      questions: [
        { prompt: 'line one', expected: 'line two', answered: null, correct: false, chunkId: 'verse-1', unseen: true },
        { prompt: 'line two', expected: 'line three', answered: null, correct: false, chunkId: 'verse-2', unseen: true },
      ],
    }], now);

    expect(res).toEqual({ updated: 0 });
    expect(atomicWrite).not.toHaveBeenCalled();

    // Direct mergeMasteryFromSession also returns null without writing when all questions are unseen.
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [seedItem()] });
    const merged = await mergeMasteryFromSession('elements-song', [
      { element: 'H', correct: false, unseen: true },
    ], now);
    expect(merged).toBeNull();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('keeps a due attested four-chunk spot-check due on partial early finish without verifying unseen chunks or advancing schedule', async () => {
    const attestedAt = '2026-07-01T00:00:00.000Z';
    const firstDue = new Date('2026-08-01T00:00:00.000Z');
    const chunkIds = ['verse-1', 'verse-2', 'verse-3', 'verse-4'];
    const makeAttestedItem = () => ({
      id: 'four-chunk-attested',
      type: 'poem',
      title: 'Four Chunk Attested',
      content: {
        text: 'One\nTwo\nThree\nFour',
        lines: chunkIds.map((id, idx) => ({ text: `Line ${idx + 1}`, words: [`Line`, `${idx + 1}`], index: idx })),
        chunks: chunkIds.map((id, idx) => ({ id, label: `Verse ${idx + 1}`, lineRange: [idx, idx] })),
      },
      schedule: { ease: 2.5, intervalDays: 31, nextReview: firstDue.toISOString(), lastReviewed: null },
      mastery: {
        overallPct: 100,
        chunks: Object.fromEntries(chunkIds.map(id => [id, {
          correct: 0, attempts: 0, lastPracticed: null, masteredAt: attestedAt, masterySource: 'attested',
        }])),
        elements: {},
        retention: {
          status: 'attested',
          attestedAt,
          spotCheckAt: firstDue.toISOString(),
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      },
      updatedAt: attestedAt,
    });

    readJSONFile.mockResolvedValueOnce({ items: [makeAttestedItem()] });

    const res = await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'four-chunk-attested',
      questions: [
        { prompt: 'Line 1', expected: 'Line 2', answered: 'Line 2', correct: true, chunkId: 'verse-1' },
        { prompt: 'Line 2', expected: 'Line 3', answered: null, correct: false, chunkId: 'verse-2', unseen: true },
        { prompt: 'Line 3', expected: 'Line 4', answered: null, correct: false, chunkId: 'verse-3', unseen: true },
        { prompt: 'Line 4', expected: 'Line 1', answered: null, correct: false, chunkId: 'verse-4', unseen: true },
      ],
    }], firstDue);

    expect(res).toEqual({ updated: 1 });
    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'four-chunk-attested');
    // Whole-item retention audit stays due and attested (neither completed nor lapsed).
    expect(written.mastery.retention).toEqual({
      status: 'attested',
      attestedAt,
      spotCheckAt: firstDue.toISOString(),
      spotCheckCompletedAt: null,
      lapsedAt: null,
    });
    expect(written.schedule).toEqual({
      ease: 2.5,
      intervalDays: 31,
      nextReview: firstDue.toISOString(),
      lastReviewed: null,
    });
    expect(written.mastery.recallChecks).toBeUndefined();
    expect(isMemorySpotCheckDue(written, firstDue)).toBe(true);
    expect(isMemoryItemDue(written, firstDue)).toBe(true);
    // Seen chunk recorded per-unit evidence; unattempted chunks remain 0 attempts and attested (not verified).
    expect(written.mastery.chunks['verse-1']).toMatchObject({
      attempts: 1,
      correct: 1,
      recent: [1],
      lastPracticed: firstDue.toISOString(),
      masteredAt: attestedAt,
      masterySource: 'attested',
    });
    for (const id of ['verse-2', 'verse-3', 'verse-4']) {
      expect(written.mastery.chunks[id]).toEqual({
        correct: 0,
        attempts: 0,
        lastPracticed: null,
        masteredAt: attestedAt,
        masterySource: 'attested',
      });
    }
  });

  it('does not complete or lapse a due mastered spot-check on partial early finish (both applySession and mergeMastery)', async () => {
    const masteredAt = '2026-07-01T00:00:00.000Z';
    const dueDate = new Date('2026-08-01T00:00:00.000Z');
    const chunkIds = ['verse-1', 'verse-2', 'verse-3', 'verse-4'];
    const makeMasteredItem = () => ({
      id: 'four-chunk-mastered',
      type: 'poem',
      title: 'Four Chunk Mastered',
      content: {
        text: 'One\nTwo\nThree\nFour',
        lines: chunkIds.map((_, idx) => ({ text: `Line ${idx + 1}`, words: ['Line', `${idx + 1}`], index: idx })),
        chunks: chunkIds.map((id, idx) => ({ id, label: `Verse ${idx + 1}`, lineRange: [idx, idx] })),
      },
      schedule: { ease: 2.5, intervalDays: 31, nextReview: dueDate.toISOString(), lastReviewed: masteredAt },
      mastery: {
        overallPct: 100,
        chunks: Object.fromEntries(chunkIds.map(id => [id, {
          correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: masteredAt, masteredAt, masterySource: 'verified',
        }])),
        elements: {},
        retention: {
          status: 'mastered',
          masteredAt,
          spotCheckAt: dueDate.toISOString(),
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      },
      updatedAt: masteredAt,
    });

    // Failing the 1 seen question on a partial early finish must not lapse the mastered item.
    readJSONFile.mockResolvedValueOnce({ items: [makeMasteredItem()] });
    const res = await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'four-chunk-mastered',
      questions: [
        { prompt: 'Line 1', expected: 'Line 2', answered: 'wrong', correct: false, chunkId: 'verse-1' },
        { prompt: 'Line 2', expected: 'Line 3', answered: null, correct: false, chunkId: 'verse-2', unseen: true },
        { prompt: 'Line 3', expected: 'Line 4', answered: null, correct: false, chunkId: 'verse-3', unseen: true },
        { prompt: 'Line 4', expected: 'Line 1', answered: null, correct: false, chunkId: 'verse-4', unseen: true },
      ],
    }], dueDate);

    expect(res).toEqual({ updated: 1 });
    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'four-chunk-mastered');
    expect(written.mastery.retention).toEqual({
      status: 'mastered',
      masteredAt,
      spotCheckAt: dueDate.toISOString(),
      spotCheckCompletedAt: null,
      lapsedAt: null,
    });
    expect(written.schedule).toEqual({
      ease: 2.5,
      intervalDays: 31,
      nextReview: dueDate.toISOString(),
      lastReviewed: masteredAt,
    });
    expect(written.mastery.recallChecks).toBeUndefined();
    expect(isMemorySpotCheckDue(written, dueDate)).toBe(true);
    expect(written.mastery.chunks['verse-1']).toMatchObject({
      attempts: 4,
      correct: 3,
      recent: [1, 1, 1, 0],
      lastPracticed: dueDate.toISOString(),
      masteredAt,
      masterySource: 'verified',
    });
    expect(written.mastery.chunks['verse-2'].attempts).toBe(3);

    // Direct mergeMasteryFromSession with unseen rows also leaves the spot-check due without completing or lapsing.
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [makeMasteredItem()] });
    const merged = await mergeMasteryFromSession('four-chunk-mastered', [
      { prompt: 'Line 1', expected: 'Line 2', answered: 'Line 2', correct: true, chunkId: 'verse-1' },
      { prompt: 'Line 2', expected: 'Line 3', answered: null, correct: false, chunkId: 'verse-2', unseen: true },
    ], dueDate);
    expect(merged.retention).toEqual({
      status: 'mastered',
      masteredAt,
      spotCheckAt: dueDate.toISOString(),
      spotCheckCompletedAt: null,
      lapsedAt: null,
    });
    expect(merged.chunks['verse-1'].attempts).toBe(4);
    expect(merged.chunks['verse-2'].attempts).toBe(3);
    const writtenMerged = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'four-chunk-mastered');
    expect(writtenMerged.schedule.intervalDays).toBe(31);
    expect(isMemorySpotCheckDue(writtenMerged, dueDate)).toBe(true);
  });
});

// =============================================================================
// SPACED-REPETITION SCHEDULER
// =============================================================================

describe('advanceSchedule', () => {
  const now = new Date('2026-07-01T00:00:00.000Z');

  it('a fully-correct session steps a fresh item to a 1-day interval', () => {
    const next = advanceSchedule(defaultSchedule(now.toISOString()), 1, now);
    expect(next.intervalDays).toBe(1);
    expect(next.ease).toBeGreaterThanOrEqual(DEFAULT_EASE);
    expect(next.lastReviewed).toBe(now.toISOString());
    expect(Date.parse(next.nextReview)).toBe(now.getTime() + 24 * 60 * 60 * 1000);
  });

  it('steps 1-day → 6-day → interval*ease on repeated success', () => {
    const one = advanceSchedule({ ease: DEFAULT_EASE, intervalDays: 1, nextReview: now.toISOString() }, 1, now);
    expect(one.intervalDays).toBe(6);
    const two = advanceSchedule({ ease: 2.5, intervalDays: 6, nextReview: now.toISOString() }, 1, now);
    expect(two.intervalDays).toBe(Math.round(6 * two.ease));
    expect(two.intervalDays).toBeGreaterThan(6);
  });

  it('a miss-heavy session resets the interval to 0 (due now) and lowers ease', () => {
    const next = advanceSchedule({ ease: 2.5, intervalDays: 20, nextReview: now.toISOString() }, 0, now);
    expect(next.intervalDays).toBe(0);
    expect(next.ease).toBeLessThan(2.5);
    expect(Date.parse(next.nextReview)).toBe(now.getTime()); // due now
  });

  it('never drops ease below the SM-2 floor of 1.3', () => {
    let schedule = { ease: 1.3, intervalDays: 0, nextReview: now.toISOString() };
    for (let i = 0; i < 10; i++) schedule = advanceSchedule(schedule, 0, now);
    expect(schedule.ease).toBe(1.3);
  });

  it('never lifts ease above the schema ceiling of 5 across many perfect reps', () => {
    let schedule = { ease: 4.9, intervalDays: 6, nextReview: now.toISOString() };
    for (let i = 0; i < 40; i++) schedule = advanceSchedule(schedule, 1, now);
    expect(schedule.ease).toBeLessThanOrEqual(5); // matches memoryScheduleSchema.ease.max(5)
  });

  it('tolerates a missing/garbage prior schedule', () => {
    const next = advanceSchedule(undefined, 1, now);
    expect(next.intervalDays).toBe(1);
    expect(next.ease).toBeGreaterThan(0);
  });
});

describe('mergeScheduleAdvance', () => {
  const now = new Date('2026-07-01T12:00:00.000Z');

  it('applies a first-of-day advance (no prior same-day review)', () => {
    const prev = { ease: 2.5, intervalDays: 0, nextReview: '2026-06-30T00:00:00.000Z', lastReviewed: '2026-06-30T00:00:00.000Z' };
    const advanced = advanceSchedule(prev, 1, now);
    const merged = mergeScheduleAdvance(prev, advanced, now);
    expect(merged.intervalDays).toBe(1); // yesterday's review → today advances once
  });

  it('does not compound the interval on a same-day continuation (per-chunk submits)', () => {
    // Chunk 1 already advanced the item today: interval 1, reviewed today.
    const afterChunk1 = { ease: 2.6, intervalDays: 1, nextReview: '2026-07-02T12:00:00.000Z', lastReviewed: '2026-07-01T09:00:00.000Z' };
    const advanced = advanceSchedule(afterChunk1, 1, now); // would step 1 → 6
    const merged = mergeScheduleAdvance(afterChunk1, advanced, now);
    expect(merged.intervalDays).toBe(1); // interval held, not compounded to 6
    expect(merged.nextReview).toBe(afterChunk1.nextReview); // still tomorrow
    expect(merged.lastReviewed).toBe(advanced.lastReviewed); // ease/lastReviewed refreshed
  });

  it('still resets to due-now on a same-day miss after earlier success', () => {
    const afterChunk1 = { ease: 2.6, intervalDays: 1, nextReview: '2026-07-02T12:00:00.000Z', lastReviewed: '2026-07-01T09:00:00.000Z' };
    const advanced = advanceSchedule(afterChunk1, 0, now); // miss → interval 0
    const merged = mergeScheduleAdvance(afterChunk1, advanced, now);
    expect(merged.intervalDays).toBe(0); // shrink always applies
    expect(Date.parse(merged.nextReview)).toBe(now.getTime()); // due now again
  });
});

describe('isMemoryItemDue', () => {
  const now = new Date('2026-07-01T00:00:00.000Z');

  it('treats a missing schedule as due', () => {
    expect(isMemoryItemDue({}, now)).toBe(true);
    expect(isMemoryItemDue({ schedule: {} }, now)).toBe(true);
  });

  it('is due when nextReview is in the past', () => {
    expect(isMemoryItemDue({ schedule: { nextReview: '2026-06-01T00:00:00.000Z' } }, now)).toBe(true);
  });

  it('is not due when nextReview is in the future', () => {
    expect(isMemoryItemDue({ schedule: { nextReview: '2026-08-01T00:00:00.000Z' } }, now)).toBe(false);
  });
});

describe('getDueMemoryItems', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns only items whose schedule is due, most-overdue first', async () => {
    readJSONFile.mockResolvedValue({
      items: [
        { id: 'future', title: 'F', schedule: { nextReview: '2999-01-01T00:00:00.000Z' } },
        { id: 'due-recent', title: 'R', schedule: { nextReview: '2026-06-30T00:00:00.000Z' } },
        { id: 'due-old', title: 'O', schedule: { nextReview: '2020-01-01T00:00:00.000Z' } },
      ],
    });
    const now = new Date('2026-07-01T00:00:00.000Z');
    const due = await getDueMemoryItems(now);
    const ids = due.map(i => i.id);
    // elements-song is re-seeded on load and has no persisted schedule → due now.
    expect(ids).toContain('due-old');
    expect(ids).toContain('due-recent');
    expect(ids).not.toContain('future');
    // Most overdue (oldest nextReview) sorts before the recent one.
    expect(ids.indexOf('due-old')).toBeLessThan(ids.indexOf('due-recent'));
  });
});

describe('submitPractice — schedule advancement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile
      .mockResolvedValueOnce({ items: [{ ...structuredClone(ELEMENTS_SONG) }] })
      .mockResolvedValueOnce({ entries: [] }); // training log
  });

  it('advances and returns the schedule after a correct session', async () => {
    const result = await submitPractice('elements-song', {
      mode: 'fill-blank',
      results: [{ correct: true }, { correct: true }, { correct: true }],
      totalMs: 5000,
    });
    expect(result.schedule).toBeTruthy();
    expect(result.schedule.intervalDays).toBeGreaterThanOrEqual(1);
    expect(result.schedule.lastReviewed).toBeTruthy();
    expect(Date.parse(result.schedule.nextReview)).toBeGreaterThan(Date.now());
  });

  it('keeps a miss-heavy session due now (interval 0)', async () => {
    const result = await submitPractice('elements-song', {
      mode: 'fill-blank',
      results: [{ correct: false }, { correct: false }, { correct: true }],
      totalMs: 5000,
    });
    expect(result.schedule.intervalDays).toBe(0);
  });
});

// =============================================================================
// DECAY-AWARE WINDOWED MASTERY (issue #2096)
// =============================================================================

describe('windowedAccuracy / isStatMastered', () => {
  it('uses the recent window when present (decay-aware)', () => {
    // Cumulative would read 8/10=80%, but the recent window is a run of misses.
    const stat = { correct: 8, attempts: 10, recent: [0, 0, 0, 1] };
    expect(windowedAccuracy(stat)).toEqual({ attempts: 4, accuracy: 0.25 });
    expect(isStatMastered(stat)).toBe(false);
  });

  it('falls back to cumulative counts for legacy stats with no recent window', () => {
    const stat = { correct: 9, attempts: 10 }; // no `recent`
    expect(windowedAccuracy(stat)).toEqual({ attempts: 10, accuracy: 0.9 });
    expect(isStatMastered(stat)).toBe(true);
  });

  it('enforces the >=3-attempt gate on the window', () => {
    expect(isStatMastered({ recent: [1, 1] })).toBe(false);       // 2 attempts — gated
    expect(isStatMastered({ recent: [1, 1, 1] })).toBe(true);     // 3 attempts, 100%
    expect(isStatMastered({ recent: [1, 1, 0] })).toBe(false);    // 3 attempts, 67% < 0.8
  });

  it('masters at exactly the 0.8 window accuracy', () => {
    expect(isStatMastered({ recent: [1, 1, 1, 1, 0] })).toBe(true); // 4/5 = 0.8
  });
});

describe('computeOverallMastery — ratchet removed, decay-aware (issue #2096)', () => {
  const songWith = (elements) => ({
    id: 'elements-song',
    content: { elementMap: { H: {}, He: {} } },
    mastery: { chunks: {}, elements },
  });

  it('a recent run of misses LOWERS element mastery (no permanent ratchet)', () => {
    // Both elements were mastered all-time (high cumulative), but H just had a
    // window full of recent misses — mastery must drop, not ratchet.
    const before = songWith({
      H: { correct: 20, attempts: 20, recent: [1, 1, 1, 1, 1] },
      He: { correct: 20, attempts: 20, recent: [1, 1, 1, 1, 1] },
    });
    expect(computeOverallMastery(before)).toBe(100);

    const after = songWith({
      H: { correct: 20, attempts: 25, recent: [0, 0, 0, 0, 0] }, // recent decay
      He: { correct: 20, attempts: 20, recent: [1, 1, 1, 1, 1] },
    });
    expect(computeOverallMastery(after)).toBe(50); // H no longer mastered
  });

  it('early misses recover — an element answered wrong early is not permanently diluted', () => {
    // Cumulative 6/10 = 60% (would fail the old all-time >=0.8 gate forever), but
    // the recent window is clean, so it now reads as mastered.
    const item = songWith({
      H: { correct: 6, attempts: 10, recent: [1, 1, 1, 1, 1] },
      He: { correct: 10, attempts: 10, recent: [1, 1, 1, 1, 1] },
    });
    expect(computeOverallMastery(item)).toBe(100);
  });

  it('keeps the >=3-attempt gate (a barely-practiced element is not mastered)', () => {
    const item = songWith({
      H: { correct: 2, attempts: 2, recent: [1, 1] },  // only 2 attempts
      He: { correct: 10, attempts: 10, recent: [1, 1, 1] },
    });
    expect(computeOverallMastery(item)).toBe(50); // only He counts
  });

  it('legacy items with no recent window still report via cumulative counts', () => {
    const item = songWith({
      H: { correct: 9, attempts: 10 },   // legacy shape, 90% >= 0.8
      He: { correct: 5, attempts: 10 },  // 50% < 0.8
    });
    expect(computeOverallMastery(item)).toBe(50);
  });

  it('windows generic-item chunk mastery too', () => {
    const item = {
      id: 'custom',
      content: { chunks: [{ id: 'a' }, { id: 'b' }] },
      mastery: {
        elements: {},
        chunks: {
          a: { correct: 10, attempts: 10, recent: [0, 0, 0, 0] }, // recent decay → 0%
          b: { correct: 10, attempts: 10, recent: [1, 1, 1, 1] }, // 100%
        },
      },
    };
    expect(computeOverallMastery(item)).toBe(50); // (0 + 100) / 2

    // Sections not practiced yet belong to the text too.
    item.content.chunks.push({ id: 'c' }, { id: 'd' });
    expect(computeOverallMastery(item)).toBe(25);
  });
});

describe('mastery window is bounded', () => {
  it('caps the recent array at MASTERY_WINDOW entries', async () => {
    readJSONFile.mockResolvedValueOnce({
      items: [{
        ...ELEMENTS_SONG,
        mastery: { overallPct: 0, chunks: {}, elements: {} },
      }],
    });
    const answers = Array.from({ length: MASTERY_WINDOW + 5 }, () => ({ element: 'H', correct: true }));
    const result = await mergeMasteryFromSession('elements-song', answers, new Date());
    expect(result.elements.H.recent.length).toBe(MASTERY_WINDOW);
    expect(result.elements.H.attempts).toBe(MASTERY_WINDOW + 5); // cumulative unbounded
  });
});

describe('durable memory mastery', () => {
  const masteredCustomItem = (retention = { status: 'learning' }) => ({
    id: 'custom-durable',
    title: 'Example Poem',
    type: 'poem',
    builtin: false,
    content: {
      lines: [{ text: 'Example line' }],
      chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 0] }],
    },
    mastery: { overallPct: 0, chunks: {}, elements: {}, retention },
    schedule: defaultSchedule('2026-07-01T00:00:00.000Z'),
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
  });

  beforeEach(() => vi.clearAllMocks());

  it('keeps a fact mastered after it clears three checks, even after a later ordinary miss', () => {
    const stat = { attempts: 4, correct: 3, recent: [1, 1, 1, 0], masteredAt: '2026-07-01T00:00:00.000Z' };
    expect(isStatMastered(stat)).toBe(true);
    expect(windowedAccuracy(stat).accuracy).toBe(0.75);
  });

  it('schedules the one-time spot check 30 to 90 days in the future', () => {
    const now = new Date('2026-07-01T00:00:00.000Z');
    expect(scheduleSpotCheckAt(now, () => 0)).toBe('2026-07-31T00:00:00.000Z');
    expect(scheduleSpotCheckAt(now, () => 0.999999)).toBe('2026-09-29T00:00:00.000Z');
  });

  it('attests every target and removes the item from routine practice until its audit', async () => {
    const now = new Date('2026-07-01T00:00:00.000Z');
    readJSONFile.mockResolvedValueOnce({ items: [masteredCustomItem()] });
    const result = await attestMemoryItemMastery('custom-durable', now, () => 0);
    expect(result.mastery.retention).toMatchObject({
      status: 'attested',
      attestedAt: now.toISOString(),
      spotCheckAt: '2026-07-31T00:00:00.000Z',
    });
    expect(result.mastery.chunks['verse-1']).toMatchObject({ masterySource: 'attested', masteredAt: now.toISOString() });
    expect(result.mastery.overallPct).toBe(100);
    expect(isMemoryItemDue({ mastery: result.mastery, schedule: result.schedule }, now)).toBe(false);
  });

  it('schedules a recurring future spot check expanding up to 180 days on each pass', async () => {
    const firstDue = new Date('2026-08-01T00:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(firstDue);
    try {
      const item = masteredCustomItem({
        status: 'attested',
        attestedAt: '2026-07-01T00:00:00.000Z',
        spotCheckAt: firstDue.toISOString(),
        spotCheckCompletedAt: null,
      });
      item.schedule = { ease: 2.5, intervalDays: 31, nextReview: firstDue.toISOString(), lastReviewed: null };
      item.mastery.chunks['verse-1'] = { correct: 0, attempts: 0, masteredAt: '2026-07-01T00:00:00.000Z', masterySource: 'attested' };
      readJSONFile.mockResolvedValueOnce({ items: [item] }).mockResolvedValueOnce({ entries: [] });

      const result = await submitPractice('custom-durable', {
        mode: 'sequence', chunkId: 'verse-1', results: [{ correct: true }], totalMs: 100,
      });
      expect(result.mastery.retention.status).toBe('mastered');
      expect(result.mastery.retention.spotCheckCompletedAt).toBe(firstDue.toISOString());
      expect(Date.parse(result.mastery.retention.spotCheckAt)).toBeGreaterThan(firstDue.getTime());
      expect(result.schedule.intervalDays).toBe(62);
      // Not due right after passing, but becomes due again when the next audit date arrives.
      expect(isMemorySpotCheckDue({ mastery: result.mastery, schedule: result.schedule }, firstDue)).toBe(false);
      expect(isMemoryItemDue({ mastery: result.mastery, schedule: result.schedule }, new Date(result.mastery.retention.spotCheckAt))).toBe(true);
      expect(isMemorySpotCheckDue({ mastery: result.mastery, schedule: result.schedule }, new Date(result.mastery.retention.spotCheckAt))).toBe(true);

      // Subsequent passes expand interval up to the 180-day cap.
      const secondDue = new Date(result.mastery.retention.spotCheckAt);
      const thirdAt = scheduleNextSpotCheckAt({ mastery: result.mastery, schedule: result.schedule }, secondDue);
      expect(Math.round((Date.parse(thirdAt) - secondDue.getTime()) / (24 * 60 * 60 * 1000))).toBe(124);

      const fourthAt = scheduleNextSpotCheckAt(
        { mastery: result.mastery, schedule: { ...result.schedule, intervalDays: 124 } },
        new Date(thirdAt),
      );
      expect(Math.round((Date.parse(fourthAt) - Date.parse(thirdAt)) / (24 * 60 * 60 * 1000))).toBe(SPOT_CHECK_MAX_INTERVAL_DAYS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('brings previously verified legacy items (spotCheckAt <= spotCheckCompletedAt) into the recurring spot-check cycle while preserving completed evidence', async () => {
    const completedAt = new Date('2026-06-01T00:00:00.000Z');
    const legacyVerified = masteredCustomItem({
      status: 'mastered',
      masteredAt: '2026-05-01T00:00:00.000Z',
      spotCheckAt: '2026-06-01T00:00:00.000Z',
      spotCheckCompletedAt: completedAt.toISOString(),
    });
    legacyVerified.schedule = { ease: 2.5, intervalDays: 31, nextReview: '2026-06-01T00:00:00.000Z', lastReviewed: completedAt.toISOString() };

    // Not due immediately after completion, nor before the derived 62-day audit date.
    expect(isMemorySpotCheckDue(legacyVerified, completedAt)).toBe(false);
    expect(isMemorySpotCheckDue(legacyVerified, new Date('2026-08-01T00:00:00.000Z'))).toBe(false);
    // Completed evidence stays untouched.
    expect(legacyVerified.mastery.retention.spotCheckCompletedAt).toBe(completedAt.toISOString());

    // Becomes due 62 days after spotCheckCompletedAt (2x the prior 31-day interval).
    const derivedDueDate = new Date('2026-08-02T00:00:00.000Z');
    expect(isMemorySpotCheckDue(legacyVerified, derivedDueDate)).toBe(true);
    expect(isMemoryItemDue(legacyVerified, derivedDueDate)).toBe(true);

    // Passing the derived recurring audit advances spotCheckAt by 124 days and updates spotCheckCompletedAt.
    vi.useFakeTimers();
    vi.setSystemTime(derivedDueDate);
    try {
      readJSONFile.mockResolvedValueOnce({ items: [legacyVerified] }).mockResolvedValueOnce({ entries: [] });
      const result = await submitPractice('custom-durable', {
        mode: 'sequence', chunkId: 'verse-1', results: [{ correct: true }], totalMs: 100,
      });
      expect(result.mastery.retention.spotCheckCompletedAt).toBe(derivedDueDate.toISOString());
      expect(result.schedule.intervalDays).toBe(124);
      expect(isMemorySpotCheckDue({ mastery: result.mastery, schedule: result.schedule }, derivedDueDate)).toBe(false);
      expect(isMemorySpotCheckDue({ mastery: result.mastery, schedule: result.schedule }, new Date(result.mastery.retention.spotCheckAt))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records delayed-recall checks on due mastered chunks/elements after 24 hours during active learning', async () => {
    const day0 = '2026-07-01T00:00:00.000Z';
    const day2 = new Date('2026-07-03T00:00:00.000Z');
    const learningItem = {
      ...ELEMENTS_SONG,
      schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-07-02T00:00:00.000Z', lastReviewed: day0 },
      mastery: {
        overallPct: 2,
        chunks: {},
        elements: {
          H: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: day0, masterySource: 'verified' },
          He: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: day0, masterySource: 'verified' },
          Li: { correct: 1, attempts: 2, recent: [1, 0] },
        },
        retention: { status: 'learning' },
      },
    };
    readJSONFile.mockResolvedValueOnce({ items: [learningItem] });

    await applySessionToMemoryItems([{
      type: 'memory-element-flash',
      memoryItemId: 'elements-song',
      questions: [
        { element: 'H', correct: true },
        { element: 'He', correct: false },
        { element: 'Li', correct: true }, // unmastered — excluded from delayed recall
        { element: 'H', correct: true, retry: true }, // retry — excluded
      ],
    }], day2);

    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    expect(written.mastery.recallChecks).toHaveLength(1);
    expect(written.mastery.recallChecks[0]).toEqual({ at: day2.toISOString(), correct: 1, total: 2 });
    expect(summarizeDelayedRecall([written], day2)).toEqual({ reviews: 1, recallPct: 50 });

    // Reviewing again within 24 hours must not record another delayed-recall check.
    vi.clearAllMocks();
    const twoHoursLater = new Date('2026-07-03T02:00:00.000Z');
    written.schedule.nextReview = twoHoursLater.toISOString();
    readJSONFile.mockResolvedValueOnce({ items: [written] });
    await applySessionToMemoryItems([{
      type: 'memory-element-flash',
      memoryItemId: 'elements-song',
      questions: [{ element: 'H', correct: true }],
    }], twoHoursLater);
    const writtenAfterRetry = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    expect(writtenAfterRetry.mastery.recallChecks).toHaveLength(1);
  });

  it('records delayed-recall checks for mastered chunks via submitPractice after 24 hours', async () => {
    const day0 = '2026-07-01T00:00:00.000Z';
    const day3 = new Date('2026-07-04T00:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(day3);
    try {
      const item = masteredCustomItem({ status: 'learning' });
      item.content.chunks.push({ id: 'verse-2', label: 'Verse 2', lineRange: [0, 0] });
      item.schedule = { ease: 2.5, intervalDays: 1, nextReview: '2026-07-02T00:00:00.000Z', lastReviewed: day0 };
      item.mastery.chunks['verse-1'] = {
        correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: day0, masteredAt: day0, masterySource: 'verified',
      };
      readJSONFile.mockResolvedValueOnce({ items: [item] }).mockResolvedValueOnce({ entries: [] });

      const result = await submitPractice('custom-durable', {
        mode: 'fill-blank',
        chunkId: 'verse-1',
        results: [{ correct: true }, { correct: true }],
        totalMs: 1000,
      });
      expect(summarizeDelayedRecall([{ mastery: result.mastery }], day3)).toEqual({ reviews: 1, recallPct: 100 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a mastered unit eligible for 24h delayed recall even after practicing unmastered units on the same item', async () => {
    const day0 = '2026-07-01T00:00:00.000Z';
    const day1Morning = new Date('2026-07-01T18:00:00.000Z');
    const day1After24h = new Date('2026-07-02T01:00:00.000Z');
    const day1TwoHoursLater = new Date('2026-07-02T03:00:00.000Z');

    const learningItem = {
      ...ELEMENTS_SONG,
      schedule: { ease: 2.5, intervalDays: 1, nextReview: day1Morning.toISOString(), lastReviewed: day0 },
      mastery: {
        overallPct: 1,
        chunks: {},
        elements: {
          H: { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: day0, lastPracticed: day0, masterySource: 'verified' },
          Li: { correct: 1, attempts: 2, recent: [1, 0], lastPracticed: day0 },
        },
        retention: { status: 'learning' },
      },
    };

    // Practicing unmastered Li at +18h updates item.schedule.lastReviewed to day1Morning.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(day1Morning);
      readJSONFile.mockResolvedValueOnce({ items: [learningItem] }).mockResolvedValueOnce({ entries: [] });
      await submitPractice('elements-song', {
        mode: 'element-flash',
        chunkId: null,
        results: [{ element: 'Li', correct: false }],
        totalMs: 1000,
      });
      const afterUnmastered = atomicWrite.mock.calls.find(([p]) => String(p).includes('post-memory-items'))[1]
        .items.find(i => i.id === 'elements-song');
      expect(afterUnmastered.schedule.lastReviewed).toBe(day1Morning.toISOString());
      expect(afterUnmastered.mastery.elements.Li.lastPracticed).toBe(day1Morning.toISOString());
      expect(afterUnmastered.mastery.elements.H.lastPracticed).toBe(day0);

      // At +25h from day0 (only +7h from item.schedule.lastReviewed), H still qualifies for delayed recall.
      const eligible = collectDelayedRecallResults(
        afterUnmastered,
        [{ element: 'H', correct: true }, { element: 'Li', correct: true }],
        day1After24h,
      );
      expect(eligible).toEqual([{ element: 'H', correct: true }]);

      // Submitting H records 1 delayed recall check and stamps H.lastPracticed = day1After24h.
      vi.clearAllMocks();
      vi.setSystemTime(day1After24h);
      afterUnmastered.schedule.nextReview = day1After24h.toISOString();
      readJSONFile.mockResolvedValueOnce({ items: [afterUnmastered] }).mockResolvedValueOnce({ entries: [] });
      const recallResult = await submitPractice('elements-song', {
        mode: 'element-flash',
        chunkId: null,
        results: [{ element: 'H', correct: true }],
        totalMs: 1000,
      });
      expect(recallResult.mastery.recallChecks).toHaveLength(1);
      expect(recallResult.mastery.elements.H.lastPracticed).toBe(day1After24h.toISOString());

      // Practicing H again 2 hours later suppresses a second delayed recall check.
      const afterRecall = atomicWrite.mock.calls.find(([p]) => String(p).includes('post-memory-items'))[1]
        .items.find(i => i.id === 'elements-song');
      expect(collectDelayedRecallResults(afterRecall, [{ element: 'H', correct: true }], day1TwoHoursLater)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to item.schedule.lastReviewed for legacy mastered stats lacking unit timestamps', () => {
    const day0 = '2026-07-01T00:00:00.000Z';
    const twelveHoursLater = new Date('2026-07-01T12:00:00.000Z');
    const twoDaysLater = new Date('2026-07-03T00:00:00.000Z');
    const legacyItem = {
      ...ELEMENTS_SONG,
      schedule: { ease: 2.5, intervalDays: 1, nextReview: day0, lastReviewed: day0 },
      mastery: {
        overallPct: 1,
        chunks: {},
        elements: {
          // Legacy mastered stat: clears cumulative gate (>=3 attempts, >=80%) with no lastPracticed or masteredAt.
          H: { correct: 5, attempts: 5 },
        },
        retention: { status: 'learning' },
      },
    };

    expect(collectDelayedRecallResults(legacyItem, [{ element: 'H', correct: true }], twelveHoursLater)).toEqual([]);
    expect(collectDelayedRecallResults(legacyItem, [{ element: 'H', correct: true }], twoDaysLater)).toEqual([
      { element: 'H', correct: true },
    ]);
  });

  it('resumes training only after a failed due spot check', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const item = masteredCustomItem({
        status: 'mastered', masteredAt: '2026-07-01T00:00:00.000Z',
        spotCheckAt: now.toISOString(), spotCheckCompletedAt: null,
      });
      item.mastery.chunks['verse-1'] = { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: '2026-07-01T00:00:00.000Z', masterySource: 'verified' };
      readJSONFile.mockResolvedValueOnce({ items: [item] }).mockResolvedValueOnce({ entries: [] });

      expect(isMemorySpotCheckDue(item, now)).toBe(true);
      const result = await submitPractice('custom-durable', {
        mode: 'sequence', chunkId: 'verse-1', results: [{ correct: false }], totalMs: 100,
      });
      expect(result.mastery.retention.status).toBe('lapsed');
      expect(result.mastery.chunks['verse-1'].masteredAt).toBeUndefined();
      expect(result.mastery.overallPct).toBe(0);
      expect(isMemoryItemDue({ mastery: result.mastery, schedule: result.schedule }, now)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('concurrent memory writes', () => {
  const customItem = (id) => ({
    id,
    title: id,
    type: 'poem',
    builtin: false,
    content: {
      lines: [{ text: 'line' }],
      chunks: [
        { id: 'chunk-1', label: 'Chunk 1', lineRange: [0, 0] },
        { id: 'chunk-2', label: 'Chunk 2', lineRange: [0, 0] },
      ],
    },
    mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
    schedule: defaultSchedule('2026-07-01T00:00:00.000Z'),
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
  });

  it('keeps every overlapping submit, across chunks and items, when reads yield before writes land', async () => {
    // A stateful store whose reads resolve a macrotask later from the snapshot
    // taken at call time: overlapping read-modify-write cycles then all see the
    // same pre-image, so any unserialized write loses the others' updates.
    let stored = { items: [customItem('item-a'), customItem('item-b')] };
    readJSONFile.mockImplementation(async (path) => {
      if (!String(path).includes('post-memory-items')) return { entries: [] };
      const snapshot = structuredClone(stored);
      await new Promise(resolve => setImmediate(resolve));
      return snapshot;
    });
    atomicWrite.mockImplementation(async (path, data) => {
      if (String(path).includes('post-memory-items')) stored = structuredClone(data);
    });
    try {
      await Promise.all([
        submitPractice('item-a', { mode: 'fill-blank', chunkId: 'chunk-1', results: [{ correct: true }] }),
        submitPractice('item-a', { mode: 'fill-blank', chunkId: 'chunk-2', results: [{ correct: true }] }),
        submitPractice('item-b', { mode: 'fill-blank', chunkId: 'chunk-1', results: [{ correct: false }] }),
      ]);
      const byId = Object.fromEntries(stored.items.map(i => [i.id, i]));
      expect(byId['item-a'].mastery.chunks['chunk-1'].attempts).toBe(1);
      expect(byId['item-a'].mastery.chunks['chunk-2'].attempts).toBe(1);
      expect(byId['item-b'].mastery.chunks['chunk-1'].attempts).toBe(1);
    } finally {
      readJSONFile.mockResolvedValue({ items: [] });
      atomicWrite.mockResolvedValue(undefined);
    }
  });
});

describe('memory item logs carry the item id, never the user-authored title', () => {
  const TITLE = 'Zzyzx Private Poem Title';
  let itemsStore;
  let stdout;

  beforeEach(() => {
    vi.clearAllMocks();
    itemsStore = { items: [] };
    stdout = [];
    readJSONFile.mockImplementation(async (filePath, fallback) => {
      if (filePath.endsWith('post-memory-items.json')) return structuredClone(itemsStore);
      return structuredClone(fallback);
    });
    atomicWrite.mockImplementation(async (_path, data) => { if (Array.isArray(data?.items)) itemsStore = structuredClone(data); });
    vi.spyOn(console, 'log').mockImplementation((...args) => { stdout.push(args.join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    readJSONFile.mockResolvedValue({ items: [] });
    atomicWrite.mockResolvedValue(undefined);
  });

  it('create, update, practice, and delete never write the title to stdout', async () => {
    const item = await createMemoryItem({ title: TITLE, lines: ['Alpha line', 'Beta line'] });
    await updateMemoryItem(item.id, { title: `${TITLE} Revised` });
    await submitPractice(item.id, {
      mode: 'fill-blank',
      chunkId: null,
      results: [{ correct: true }, { correct: false }],
      totalMs: 1000,
    });
    await deleteMemoryItem(item.id);

    const output = stdout.join('\n');
    expect(output).not.toContain('Zzyzx');
    expect(output).not.toContain('Private Poem');
    expect(stdout.filter(line => line.includes(item.id)).length).toBeGreaterThanOrEqual(4);
  });
});

describe('sequence recall chunk ordering and element mastery attribution', () => {
  let itemsStore;

  beforeEach(() => {
    vi.clearAllMocks();
    itemsStore = { items: [structuredClone(ELEMENTS_SONG)] };
    readJSONFile.mockImplementation(async (filePath, fallback) => {
      if (filePath.endsWith('post-memory-items.json')) return structuredClone(itemsStore);
      return structuredClone(fallback);
    });
    atomicWrite.mockImplementation(async (_path, data) => {
      if (Array.isArray(data?.items)) itemsStore = structuredClone(data);
    });
  });

  afterEach(() => {
    readJSONFile.mockResolvedValue({ items: [] });
    atomicWrite.mockResolvedValue(undefined);
  });

  it('serves elements-song lines sequentially within the lowest-mastery chunk and attaches elements and hintLevel', async () => {
    // Give verse-1 higher chunk accuracy than verse-2 so verse-2 is selected first.
    itemsStore.items[0].mastery.chunks['verse-1'] = { correct: 2, attempts: 4, recent: [1, 1, 0, 0] };
    const drill = await generateMemoryDrill({ mode: 'sequence', count: 5, memoryItemId: 'elements-song' });

    expect(drill.type).toBe('memory-sequence');
    expect(drill.questions).toHaveLength(5);

    // Verse 2 targets line indices 8..11 (prompts 7..10), followed by the opening line of verse 3 (target 12, prompt 11).
    const expectedPrompts = [7, 8, 9, 10, 11].map(i => ELEMENTS_SONG.content.lines[i].text);
    expect(drill.questions.map(q => q.prompt)).toEqual(expectedPrompts);
    expect(drill.questions.slice(0, 4).every(q => q.chunkId === 'verse-2')).toBe(true);
    expect(drill.questions[4].chunkId).toBe('verse-3');

    // Target line elements and chunk hintLevel are attached.
    expect(drill.questions[0].elements).toEqual(ELEMENTS_SONG.content.lines[8].elements);
    expect(drill.questions[0].hintLevel).toBe(0);
  });

  it('credits unhinted accurately recalled elements into item.mastery.elements and advances overallPct', async () => {
    const targetLine = ELEMENTS_SONG.content.lines[1]; // H, O, N, Re
    const now = new Date('2026-12-26T10:00:00.000Z');

    // 3 unhinted accurate recalls clear the MASTERY_MIN_ATTEMPTS gate for H, O, N, Re.
    for (let i = 0; i < 3; i++) {
      await mergeMasteryFromSession('elements-song', [{
        prompt: ELEMENTS_SONG.content.lines[0].text,
        expected: targetLine.text,
        answered: targetLine.text,
        correct: true,
        chunkId: 'verse-1',
        elements: targetLine.elements,
      }], now);
    }

    const updated = itemsStore.items[0];
    for (const sym of ['H', 'O', 'N', 'Re']) {
      expect(updated.mastery.elements[sym].correct).toBe(3);
      expect(updated.mastery.elements[sym].attempts).toBe(3);
      expect(updated.mastery.elements[sym].masteredAt).toBe(now.toISOString());
    }
    expect(updated.mastery.overallPct).toBeGreaterThan(0);
  });

  it('credits only accurately recalled elements on partial answers and never promotes hinted answers', async () => {
    const targetLine = ELEMENTS_SONG.content.lines[1]; // H, O, N, Re
    const now = new Date('2026-12-26T10:00:00.000Z');

    // Partial unhinted answer: recalls H, O, N but omits rhenium (Re).
    await mergeMasteryFromSession('elements-song', [{
      prompt: ELEMENTS_SONG.content.lines[0].text,
      expected: targetLine.text,
      answered: 'And hydrogen and oxygen and nitrogen',
      correct: false,
      chunkId: 'verse-1',
      elements: targetLine.elements,
    }], now);

    let updated = itemsStore.items[0];
    expect(updated.mastery.elements.H).toMatchObject({ correct: 1, attempts: 1 });
    expect(updated.mastery.elements.O).toMatchObject({ correct: 1, attempts: 1 });
    expect(updated.mastery.elements.N).toMatchObject({ correct: 1, attempts: 1 });
    expect(updated.mastery.elements.Re).toMatchObject({ correct: 0, attempts: 1 });

    // Hinted answers must not credit or promote element mastery.
    for (let i = 0; i < 3; i++) {
      await mergeMasteryFromSession('elements-song', [{
        prompt: ELEMENTS_SONG.content.lines[0].text,
        expected: targetLine.text,
        answered: targetLine.text,
        correct: false,
        hintUsed: true,
        chunkId: 'verse-1',
        elements: targetLine.elements,
      }], now);
    }

    updated = itemsStore.items[0];
    expect(updated.mastery.elements.H).toMatchObject({ correct: 1, attempts: 1 });
    expect(updated.mastery.elements.Re).toMatchObject({ correct: 0, attempts: 1 });
    expect(updated.mastery.elements.H.masteredAt).toBeUndefined();
  });

  it('credits unhinted elements in submitPractice sequence mode and ignores hinted results', async () => {
    const targetLine = ELEMENTS_SONG.content.lines[1];
    await submitPractice('elements-song', {
      mode: 'sequence',
      chunkId: 'verse-1',
      results: [
        {
          correct: true,
          answered: targetLine.text,
          expected: targetLine.text,
          elements: targetLine.elements,
        },
        {
          correct: true,
          answered: targetLine.text,
          expected: targetLine.text,
          elements: targetLine.elements,
          hintUsed: true,
        },
      ],
      totalMs: 4000,
    });

    const updated = itemsStore.items[0];
    expect(updated.mastery.elements.H).toMatchObject({ correct: 1, attempts: 1 });
    expect(updated.mastery.elements.Re).toMatchObject({ correct: 1, attempts: 1 });
  });

  it('rotates ascending windows across runs for a long chunk with count smaller than available transitions', async () => {
    const longLines = Array.from({ length: 10 }, (_, idx) => ({ text: `Line number ${idx + 1} unique text` }));
    const longItem = {
      id: 'long-poem',
      title: 'Long Poem',
      type: 'poem',
      builtin: false,
      content: {
        lines: longLines,
        chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 9] }],
      },
      mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
      schedule: defaultSchedule('2026-12-26T00:00:00.000Z'),
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    itemsStore = { items: [longItem] };

    // 10 lines yield 9 valid transitions (indices 0..8). With count=3, 3 runs cover all 9 transitions.
    const seenIndices = new Set();
    const expectedWindows = [
      [0, 1, 2],
      [3, 4, 5],
      [6, 7, 8],
    ];
    for (const expectedWindow of expectedWindows) {
      const drill = await generateMemoryDrill({ mode: 'sequence', count: 3, memoryItemId: 'long-poem' });
      const promptIndices = drill.questions.map(q => longLines.findIndex(line => line.text === q.prompt));
      expect(promptIndices).toEqual(expectedWindow);
      // Ascending order preserved within each chosen window.
      expect(promptIndices).toEqual([...promptIndices].sort((a, b) => a - b));
      for (const idx of promptIndices) seenIndices.add(idx);

      // Submit the run so chunk attempts advance (even once the chunk clears the mastery gate).
      await mergeMasteryFromSession('long-poem', drill.questions.map(q => ({
        ...q,
        answered: q.expected,
        correct: true,
      })), new Date('2026-12-26T10:00:00.000Z'));
    }

    expect([...seenIndices].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('rotates maintenance lines within a mastered chunk rather than repeating only its first line', async () => {
    const lines = [
      ...Array.from({ length: 6 }, (_, idx) => ({ text: `Mastered verse line ${idx + 1}` })),
      ...Array.from({ length: 4 }, (_, idx) => ({ text: `Unmastered verse line ${idx + 1}` })),
    ];
    const item = {
      id: 'two-chunk-poem',
      title: 'Two Chunk Poem',
      type: 'poem',
      builtin: false,
      content: {
        lines,
        chunks: [
          { id: 'verse-1', label: 'Verse 1', lineRange: [0, 5] },
          { id: 'verse-2', label: 'Verse 2', lineRange: [6, 9] },
        ],
      },
      mastery: {
        overallPct: 50,
        chunks: {
          'verse-1': {
            correct: 3,
            attempts: 3,
            recent: [1, 1, 1],
            lastPracticed: '2026-12-25T10:00:00.000Z',
            masteredAt: '2026-12-25T10:00:00.000Z',
          },
        },
        elements: {},
        retention: { status: 'learning' },
      },
      schedule: defaultSchedule('2026-12-26T00:00:00.000Z'),
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    itemsStore = { items: [item] };

    // verse-1 has 5 transitions (prompts 0..4 targeting lines 1..5); maintenance picks 1 slot per run (20% of 4).
    const maintenanceIndices = [];
    for (let run = 0; run < 4; run++) {
      const drill = await generateMemoryDrill({ mode: 'sequence', count: 4, memoryItemId: 'two-chunk-poem' });
      const maintQuestions = drill.questions.filter(q => q.chunkId === 'verse-1');
      expect(maintQuestions).toHaveLength(1);
      const maintIdx = lines.findIndex(line => line.text === maintQuestions[0].prompt);
      maintenanceIndices.push(maintIdx);

      // Advance verse-1 attempts by 1 as maintenance is answered.
      itemsStore.items[0].mastery.chunks['verse-1'].attempts += 1;
    }

    // Starting at attempts=3 over 5 starts: visits indices 3, 4, 0, 1 (not stuck on 0).
    expect(maintenanceIndices).toEqual([3, 4, 0, 1]);
  });

  it('attributes cross-chunk transitions to the target chunk for hintLevel, mastery merge, and delayed recall', async () => {
    const lines = [
      { text: 'Mastered line 1' },
      { text: 'Mastered line 2' },
      { text: 'Mastered line 3' },
      { text: 'Unmastered opening line' },
      { text: 'Unmastered second line' },
    ];
    const masteredAt = '2026-12-24T10:00:00.000Z';
    const now = new Date('2026-12-26T10:00:00.000Z');
    const item = {
      id: 'boundary-poem',
      title: 'Boundary Poem',
      type: 'poem',
      builtin: false,
      content: {
        lines,
        chunks: [
          { id: 'verse-1', label: 'Verse 1', lineRange: [0, 2] },
          { id: 'verse-2', label: 'Verse 2', lineRange: [3, 4] },
        ],
      },
      mastery: {
        overallPct: 50,
        chunks: {
          'verse-1': {
            correct: 3,
            attempts: 3,
            recent: [1, 1, 1],
            lastPracticed: masteredAt,
            masteredAt,
          },
        },
        elements: {},
        retention: { status: 'learning' },
      },
      schedule: defaultSchedule('2026-12-25T00:00:00.000Z'),
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: masteredAt,
    };
    itemsStore = { items: [item] };

    // verse-2 owns the cross-chunk transition (line 2 -> line 3), while verse-1 gets the maintenance slot.
    const drill = await generateMemoryDrill({ mode: 'sequence', count: 2, memoryItemId: 'boundary-poem' }, null, now);
    expect(drill.questions).toHaveLength(2);

    const boundaryQuestion = drill.questions[0];
    expect(boundaryQuestion.prompt).toBe('Mastered line 3');
    expect(boundaryQuestion.expected).toBe('Unmastered opening line');
    expect(boundaryQuestion.chunkId).toBe('verse-2');
    expect(boundaryQuestion.hintLevel).toBe(0);
    expect(drill.questions[1].chunkId).toBe('verse-1');
    expect(drill.questions[1].hintLevel).toBe(3);

    // Delayed recall must not treat a miss on verse-2's opening line as a failure on mastered verse-1.
    const missedAnswer = { ...boundaryQuestion, answered: 'wrong line', correct: false };
    expect(collectDelayedRecallResults(itemsStore.items[0], [missedAnswer], now)).toEqual([]);

    // Merging a correct recall credits verse-2 and leaves mastered verse-1 untouched.
    await mergeMasteryFromSession('boundary-poem', [{
      ...boundaryQuestion,
      answered: boundaryQuestion.expected,
      correct: true,
    }], now);

    const updated = itemsStore.items.find(i => i.id === 'boundary-poem');
    expect(updated.mastery.chunks['verse-2']).toMatchObject({ attempts: 1, correct: 1, recent: [1] });
    expect(updated.mastery.chunks['verse-1']).toMatchObject({ attempts: 3, correct: 3, lastPracticed: masteredAt });
  });

  it('credits mastery.chunks and mastery.elements for standalone fill-blank submissions with per-result attribution', async () => {
    const freshElementsSong = {
      ...ELEMENTS_SONG,
      mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
      schedule: defaultSchedule('2026-07-01T00:00:00.000Z'),
    };
    itemsStore = { items: [freshElementsSong] };

    const result = await submitPractice('elements-song', {
      mode: 'fill-blank',
      chunkId: null,
      results: [
        {
          correct: true,
          chunkId: 'verse-1',
          elements: ['Sb', 'As'],
          expected: 'Antimony, Arsenic',
          answered: 'Antimony, Arsenic',
        },
        {
          correct: false,
          chunkId: 'verse-2',
          elements: ['H', 'He'],
          expected: 'Hydrogen, Helium',
          answered: 'Hydrogen, Lithium',
        },
      ],
      totalMs: 4200,
    });

    expect(result.mastery.chunks['verse-1']).toMatchObject({ attempts: 1, correct: 1, recent: [1] });
    expect(result.mastery.chunks['verse-2']).toMatchObject({ attempts: 1, correct: 0, recent: [0] });
    expect(result.mastery.elements.Sb).toMatchObject({ attempts: 1, correct: 1, recent: [1] });
    expect(result.mastery.elements.As).toMatchObject({ attempts: 1, correct: 1, recent: [1] });
    expect(result.mastery.elements.H).toMatchObject({ attempts: 1, correct: 1, recent: [1] });
    expect(result.mastery.elements.He).toMatchObject({ attempts: 1, correct: 0, recent: [0] });
  });

  it('records delayed-recall checks for due mastered chunks or elements practiced in standalone fill-blank after 24h', async () => {
    const day0 = '2026-07-01T00:00:00.000Z';
    const day2 = new Date('2026-07-03T00:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(day2);
    try {
      const dueItem = {
        ...ELEMENTS_SONG,
        schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-07-02T00:00:00.000Z', lastReviewed: day0 },
        mastery: {
          overallPct: 5,
          chunks: {
            'verse-1': { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: day0, lastPracticed: day0, masterySource: 'verified' },
          },
          elements: {
            H: { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: day0, lastPracticed: day0, masterySource: 'verified' },
          },
          retention: { status: 'learning' },
        },
      };
      itemsStore = { items: [dueItem] };

      const payloadResults = [
        // Mastered chunk >=24h old (unmastered elements)
        { correct: true, chunkId: 'verse-1', elements: ['Sb', 'As'], expected: 'Antimony, Arsenic', answered: 'Antimony, Arsenic' },
        // Unmastered chunk, but mastered element H >=24h old
        { correct: true, chunkId: 'verse-2', elements: ['H', 'He'], expected: 'Hydrogen, Helium', answered: 'Hydrogen, Helium' },
      ];
      expect(collectDelayedRecallResults(dueItem, payloadResults, day2)).toHaveLength(2);

      const res = await submitPractice('elements-song', {
        mode: 'fill-blank',
        chunkId: null,
        results: payloadResults,
        totalMs: 3000,
      });

      expect(res.mastery.recallChecks).toHaveLength(1);
      expect(res.mastery.recallChecks[0]).toMatchObject({ correct: 2, total: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('scores mixed mastered/fresh fill-blank lines by per-element credit and avoids double-counting mastered chunks', async () => {
    const day0 = '2026-07-01T00:00:00.000Z';
    const day2 = new Date('2026-07-03T00:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(day2);
    try {
      const makeDueItem = (extraChunks = {}) => ({
        ...ELEMENTS_SONG,
        schedule: { ease: 2.5, intervalDays: 1, nextReview: '2026-07-02T00:00:00.000Z', lastReviewed: day0 },
        mastery: {
          overallPct: 5,
          chunks: extraChunks,
          elements: {
            H: { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: day0, lastPracticed: day0, masterySource: 'verified' },
          },
          retention: { status: 'learning' },
        },
      });

      // Case 1: Mixed mastered H + fresh O on an unmastered chunk where H is recalled and O is missed.
      const mixedItem = makeDueItem();
      itemsStore = { items: [mixedItem] };
      const recalledMasteredLine = [
        {
          correct: false,
          chunkId: 'verse-2',
          elements: ['H', 'O'],
          expected: 'Hydrogen, Oxygen',
          answered: 'Hydrogen, Nitrogen',
        },
      ];
      const delayed1 = collectDelayedRecallResults(mixedItem, recalledMasteredLine, day2);
      expect(delayed1).toHaveLength(1);
      expect(delayed1[0]).toMatchObject({ element: 'H', correct: true });

      const res1 = await submitPractice('elements-song', {
        mode: 'fill-blank',
        chunkId: null,
        results: recalledMasteredLine,
        totalMs: 2500,
      });
      expect(res1.mastery.elements.H.recent).toEqual([1, 1, 1, 1]);
      expect(res1.mastery.elements.O.recent).toEqual([0]);
      expect(res1.mastery.recallChecks).toHaveLength(1);
      expect(res1.mastery.recallChecks[0]).toMatchObject({ correct: 1, total: 1 });

      // Case 2: Mixed mastered H + fresh O where H is missed and O is recalled.
      const missedMasteredItem = makeDueItem();
      itemsStore = { items: [missedMasteredItem] };
      const missedMasteredLine = [
        {
          correct: false,
          chunkId: 'verse-2',
          elements: ['H', 'O'],
          expected: 'Hydrogen, Oxygen',
          answered: 'Helium, Oxygen',
        },
      ];
      const res2 = await submitPractice('elements-song', {
        mode: 'fill-blank',
        chunkId: null,
        results: missedMasteredLine,
        totalMs: 2500,
      });
      expect(res2.mastery.elements.H.recent).toEqual([1, 1, 1, 0]);
      expect(res2.mastery.elements.O.recent).toEqual([1]);
      expect(res2.mastery.recallChecks).toHaveLength(1);
      expect(res2.mastery.recallChecks[0]).toMatchObject({ correct: 0, total: 1 });

      // Case 3: Both chunk (verse-1) AND element H are mastered >=24h on the same line:
      // attribute to eligible element H without double-counting verse-1.
      const bothEligibleItem = makeDueItem({
        'verse-1': { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: day0, lastPracticed: day0, masterySource: 'verified' },
      });
      itemsStore = { items: [bothEligibleItem] };
      const bothEligibleLines = [
        {
          correct: false,
          chunkId: 'verse-1',
          elements: ['H', 'O'],
          expected: 'Hydrogen, Oxygen',
          answered: 'Hydrogen, Nitrogen',
        },
      ];
      const delayed3 = collectDelayedRecallResults(bothEligibleItem, bothEligibleLines, day2);
      expect(delayed3).toHaveLength(1);
      expect(delayed3[0]).toMatchObject({ element: 'H', correct: true });

      const res3 = await submitPractice('elements-song', {
        mode: 'fill-blank',
        chunkId: null,
        results: bothEligibleLines,
        totalMs: 2500,
      });
      expect(res3.mastery.recallChecks).toHaveLength(1);
      expect(res3.mastery.recallChecks[0]).toMatchObject({ correct: 1, total: 1 });

      // Case 4: Hinted mixed line still counts eligible mastered H in recallChecks denominator with 0 credit.
      const hintedItem = makeDueItem();
      itemsStore = { items: [hintedItem] };
      const res4 = await submitPractice('elements-song', {
        mode: 'fill-blank',
        chunkId: null,
        results: [
          {
            correct: true,
            hintUsed: true,
            chunkId: 'verse-2',
            elements: ['H', 'O'],
            expected: 'Hydrogen, Oxygen',
            answered: 'Hydrogen, Oxygen',
          },
        ],
        totalMs: 2500,
      });
      expect(res4.mastery.recallChecks).toHaveLength(1);
      expect(res4.mastery.recallChecks[0]).toMatchObject({ correct: 0, total: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('promotes the active 8 elements after 3 standalone element-flash sessions at >=80% and advances the working set', async () => {
    const freshElementsSong = {
      ...ELEMENTS_SONG,
      mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
      schedule: defaultSchedule('2026-07-01T00:00:00.000Z'),
    };
    itemsStore = { items: [freshElementsSong] };

    const firstEight = ['H', 'He', 'Li', 'Be', 'B', 'C', 'N', 'O'];
    for (let session = 0; session < 3; session++) {
      await submitPractice('elements-song', {
        mode: 'element-flash',
        chunkId: null,
        results: firstEight.map(sym => ({ element: sym, correct: true, expected: sym, answered: sym })),
        totalMs: 5000,
      });
    }

    const updated = itemsStore.items[0];
    for (const sym of firstEight) {
      expect(updated.mastery.elements[sym].masteredAt).toBeTruthy();
    }

    const nextCandidates = selectElementFlashCandidates(updated.content.elementMap, updated.mastery.elements);
    const nextUnmastered = nextCandidates.slice(0, ELEMENT_FLASH_WORKING_SET_SIZE).map(([sym]) => sym);
    expect(nextUnmastered).toEqual(['F', 'Ne', 'Na', 'Mg', 'Al', 'Si', 'P', 'S']);
  });
});

// =============================================================================
// FRACTIONAL WORD CREDIT PROPAGATION (SRS, CHUNK MASTERY, DELAYED RECALL)
// =============================================================================

describe('fractional wordCredit propagation into SRS, chunk mastery, and delayed recall', () => {
  const now = new Date('2026-12-26T12:00:00.000Z');

  const seedPoem = () => ({
    id: 'partial-poem',
    title: 'Partial Poem',
    type: 'poem',
    builtin: false,
    content: {
      lines: [
        { text: 'First line of the stanza' },
        { text: 'Second line of the stanza' },
        { text: 'Third line of the stanza' },
      ],
      chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 2] }],
    },
    mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
    schedule: { ease: DEFAULT_EASE, intervalDays: 0, nextReview: now.toISOString(), lastReviewed: null },
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  });

  beforeEach(() => vi.clearAllMocks());

  it('unhintedRecallCredit returns clamped wordCredit, 0 when hinted, and falls back to correct', () => {
    expect(unhintedRecallCredit({ wordCredit: 0.85, correct: false })).toBe(0.85);
    expect(unhintedRecallCredit({ wordCredit: 1, correct: true })).toBe(1);
    expect(unhintedRecallCredit({ wordCredit: 0, correct: false })).toBe(0);
    expect(unhintedRecallCredit({ wordCredit: 1.4, correct: true })).toBe(1);
    expect(unhintedRecallCredit({ wordCredit: -0.2, correct: false })).toBe(0);
    // Hinted answers always yield 0 even with positive wordCredit or correct: true.
    expect(unhintedRecallCredit({ wordCredit: 0.5, correct: false, hintUsed: true })).toBe(0);
    expect(unhintedRecallCredit({ wordCredit: 1, correct: true, hintUsed: true })).toBe(0);
    expect(unhintedRecallCredit({ correct: true, hintUsed: true })).toBe(0);
    // Legacy drills without wordCredit fall back to boolean correct.
    expect(unhintedRecallCredit({ correct: true })).toBe(1);
    expect(unhintedRecallCredit({ correct: false })).toBe(0);
    expect(unhintedRecallCredit(null)).toBe(0);
  });

  it('pushRecent and windowedAccuracy store and average numeric [0, 1] credits alongside legacy 0/1 entries', () => {
    const stat = { correct: 0, attempts: 0 };
    pushRecent(stat, 0.85);
    pushRecent(stat, 0.85);
    pushRecent(stat, 0.85);
    expect(stat.recent).toEqual([0.85, 0.85, 0.85]);
    expect(windowedAccuracy(stat)).toEqual({ attempts: 3, accuracy: 0.85 });
    expect(isStatMastered(stat)).toBe(true);

    // Mixed legacy 1/0 entries and fractional entries average cleanly.
    const mixed = { recent: [1, 0, 0.85] };
    expect(windowedAccuracy(mixed).attempts).toBe(3);
    expect(windowedAccuracy(mixed).accuracy).toBeCloseTo(1.85 / 3, 6);
    expect(isStatMastered(mixed)).toBe(false);
  });

  it('advances SRS interval from 0 to 1 for unhinted memory-sequence with wordCredit 0.85', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [seedPoem()] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [
        { chunkId: 'verse-1', correct: false, wordCredit: 0.85 },
        { chunkId: 'verse-1', correct: false, wordCredit: 0.85 },
      ],
    }], now);

    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'partial-poem');
    // ratio = 0.85 -> quality = round(4.25) = 4 -> intervalDays steps 0 -> 1.
    expect(written.schedule.intervalDays).toBe(1);
    expect(written.schedule.ease).toBe(DEFAULT_EASE);
    expect(written.mastery.chunks['verse-1']).toMatchObject({
      attempts: 2,
      correct: 1.7,
      recent: [0.85, 0.85],
    });
  });

  it('masters a chunk after three unhinted memory-sequence attempts with wordCredit 0.85', async () => {
    let items = [seedPoem()];
    readJSONFile.mockImplementation(async () => ({ items: structuredClone(items) }));
    atomicWrite.mockImplementation(async (_path, data) => { items = structuredClone(data.items); });

    try {
      for (let i = 0; i < 3; i++) {
        await applySessionToMemoryItems([{
          type: 'memory-sequence',
          memoryItemId: 'partial-poem',
          questions: [{ chunkId: 'verse-1', correct: false, wordCredit: 0.85 }],
        }], new Date(now.getTime() + i * 24 * 60 * 60 * 1000));
      }

      const chunk = items.find(i => i.id === 'partial-poem').mastery.chunks['verse-1'];
      expect(chunk.attempts).toBe(3);
      expect(chunk.correct).toBe(2.55);
      expect(chunk.recent).toEqual([0.85, 0.85, 0.85]);
      expect(windowedAccuracy(chunk)).toEqual({ attempts: 3, accuracy: 0.85 });
      expect(isStatMastered(chunk)).toBe(true);
      expect(chunk.masteredAt).toEqual(expect.any(String));
    } finally {
      readJSONFile.mockResolvedValue({ items: [] });
      atomicWrite.mockResolvedValue(undefined);
    }
  });

  it('records fractional unhinted credit in delayed recall checks (0.85 -> delayedRecallPct 85)', async () => {
    const day0 = '2026-12-20T00:00:00.000Z';
    const item = seedPoem();
    item.content.chunks.push({ id: 'verse-2', label: 'Verse 2', lineRange: [2, 2] });
    item.schedule = { ease: DEFAULT_EASE, intervalDays: 1, nextReview: '2026-12-25T00:00:00.000Z', lastReviewed: day0 };
    item.mastery.chunks['verse-1'] = {
      correct: 3,
      attempts: 3,
      recent: [1, 1, 1],
      lastPracticed: day0,
      masteredAt: day0,
      masterySource: 'verified',
    };
    readJSONFile.mockResolvedValueOnce({ items: [item] });

    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [{ chunkId: 'verse-1', correct: false, wordCredit: 0.85 }],
    }], now);

    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'partial-poem');
    expect(written.mastery.recallChecks).toEqual([
      { at: now.toISOString(), correct: 0.85, total: 1 },
    ]);
    expect(summarizeDelayedRecall([written], now)).toEqual({ reviews: 1, recallPct: 85 });
  });

  it('yields 0 credit for hinted memory-sequence runs across SRS, chunk mastery, and delayed recall', async () => {
    const day0 = '2026-12-20T00:00:00.000Z';
    const item = seedPoem();
    item.content.chunks.push({ id: 'verse-2', label: 'Verse 2', lineRange: [2, 2] });
    item.schedule = { ease: DEFAULT_EASE, intervalDays: 0, nextReview: now.toISOString(), lastReviewed: day0 };
    item.mastery.chunks['verse-1'] = {
      correct: 3,
      attempts: 3,
      recent: [1, 1, 1],
      lastPracticed: day0,
      masteredAt: day0,
      masterySource: 'verified',
    };
    readJSONFile.mockResolvedValueOnce({ items: [item] });

    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [{ chunkId: 'verse-1', correct: false, wordCredit: 0.5, hintUsed: true }],
    }], now);

    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'partial-poem');
    expect(written.schedule.intervalDays).toBe(0);
    expect(written.mastery.chunks['verse-1'].correct).toBe(3);
    expect(written.mastery.chunks['verse-1'].attempts).toBe(4);
    expect(written.mastery.chunks['verse-1'].recent).toEqual([1, 1, 1, 0]);
    expect(written.mastery.recallChecks).toEqual([
      { at: now.toISOString(), correct: 0, total: 1 },
    ]);
    expect(summarizeDelayedRecall([written], now)).toEqual({ reviews: 1, recallPct: 0 });
  });

  it('preserves verbatim memory-sequence and legacy fill-blank / element-flash behavior', async () => {
    const day0 = '2026-12-20T00:00:00.000Z';
    const song = {
      ...ELEMENTS_SONG,
      schedule: { ease: DEFAULT_EASE, intervalDays: 0, nextReview: now.toISOString(), lastReviewed: day0 },
      mastery: {
        overallPct: 1,
        chunks: {
          'verse-1': { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: day0, masteredAt: day0, masterySource: 'verified' },
        },
        elements: {
          H: { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: day0, masteredAt: day0, masterySource: 'verified' },
        },
        retention: { status: 'learning' },
      },
    };
    readJSONFile.mockResolvedValueOnce({ items: [song] });

    await applySessionToMemoryItems([
      {
        type: 'memory-fill-blank',
        memoryItemId: 'elements-song',
        questions: [{ chunkId: 'verse-1', correct: true }],
      },
      {
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        questions: [{ element: 'H', correct: true }, { element: 'He', correct: false }],
      },
      {
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        questions: [{ chunkId: 'verse-2', correct: true, wordCredit: 1 }],
      },
    ], now);

    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    expect(written.schedule.intervalDays).toBe(1);
    expect(written.mastery.chunks['verse-1'].correct).toBe(4);
    expect(written.mastery.chunks['verse-1'].recent).toEqual([1, 1, 1, 1]);
    expect(written.mastery.chunks['verse-2']).toMatchObject({ correct: 1, attempts: 1, recent: [1] });
    expect(written.mastery.elements.H.correct).toBe(4);
    expect(written.mastery.elements.He.correct).toBe(0);
    expect(written.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 2, total: 2 }]);
    expect(summarizeDelayedRecall([written], now)).toEqual({ reviews: 1, recallPct: 100 });
  });

  it('handles exact 80% vs strictly-below chunk mastery boundaries despite IEEE 754 drift', async () => {
    // Raw (0.7 + 0.8 + 0.9) / 3 === 0.7999999999999999 in IEEE 754.
    expect(windowedAccuracy({ recent: [0.7, 0.8, 0.9] })).toEqual({ attempts: 3, accuracy: 0.8 });
    expect(isStatMastered({ recent: [0.7, 0.8, 0.9] })).toBe(true);
    expect(isStatMastered({ recent: [0.6, 0.9, 0.9] })).toBe(true);
    expect(isStatMastered({ attempts: 3, correct: 2.4 })).toBe(true);

    // Strictly below 80% must remain unmastered.
    expect(isStatMastered({ recent: [0.7, 0.8, 0.8999] })).toBe(false);
    expect(isStatMastered({ recent: [0.799999, 0.8, 0.8] })).toBe(false);
    expect(isStatMastered({ attempts: 3, correct: 2.3999 })).toBe(false);

    // End-to-end 3-attempt progression via applySessionToMemoryItems.
    const runThreeCredits = async (credits) => {
      let items = [seedPoem()];
      readJSONFile.mockImplementation(async () => ({ items: structuredClone(items) }));
      atomicWrite.mockImplementation(async (_path, data) => { items = structuredClone(data.items); });
      try {
        for (let i = 0; i < credits.length; i++) {
          await applySessionToMemoryItems([{
            type: 'memory-sequence',
            memoryItemId: 'partial-poem',
            questions: [{ chunkId: 'verse-1', correct: false, wordCredit: credits[i] }],
          }], new Date(now.getTime() + i * 24 * 60 * 60 * 1000));
        }
        return items.find(i => i.id === 'partial-poem').mastery.chunks['verse-1'];
      } finally {
        readJSONFile.mockResolvedValue({ items: [] });
        atomicWrite.mockResolvedValue(undefined);
      }
    };

    const exactChunk = await runThreeCredits([0.7, 0.8, 0.9]);
    expect(exactChunk.correct).toBe(2.4);
    expect(windowedAccuracy(exactChunk)).toEqual({ attempts: 3, accuracy: 0.8 });
    expect(isStatMastered(exactChunk)).toBe(true);
    expect(exactChunk.masteredAt).toEqual(expect.any(String));

    const belowChunk = await runThreeCredits([0.7, 0.8, 0.8999]);
    expect(belowChunk.correct).toBe(2.3999);
    expect(isStatMastered(belowChunk)).toBe(false);
    expect(belowChunk.masteredAt).toBeUndefined();
  });

  it('handles exact vs strictly-below SRS ratio boundaries despite IEEE 754 drift', async () => {
    // Raw (0.1 + 0.1 + 0.7 + 0.7 + 0.7 + 0.7) / 6 === 0.49999999999999994 (exact 50% -> quality 3).
    readJSONFile.mockResolvedValueOnce({ items: [seedPoem()] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [0.1, 0.1, 0.7, 0.7, 0.7, 0.7].map(wordCredit => ({
        chunkId: 'verse-1',
        correct: false,
        wordCredit,
      })),
    }], now);
    const exactPass = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'partial-poem');
    expect(exactPass.schedule.intervalDays).toBe(1);

    // Strictly below 50% -> quality 2 -> interval stays 0.
    readJSONFile.mockResolvedValueOnce({ items: [seedPoem()] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [0.1, 0.1, 0.7, 0.7, 0.7, 0.6999].map(wordCredit => ({
        chunkId: 'verse-1',
        correct: false,
        wordCredit,
      })),
    }], now);
    const belowPass = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'partial-poem');
    expect(belowPass.schedule.intervalDays).toBe(0);

    // Raw (0.7 + 0.7 + 0.7) / 3 === 0.6999999999999998 (exact 70% -> quality 4 -> neutral ease).
    readJSONFile.mockResolvedValueOnce({ items: [seedPoem()] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [0.7, 0.7, 0.7].map(wordCredit => ({
        chunkId: 'verse-1',
        correct: false,
        wordCredit,
      })),
    }], now);
    const exactQ4 = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'partial-poem');
    expect(exactQ4.schedule.intervalDays).toBe(1);
    expect(exactQ4.schedule.ease).toBe(DEFAULT_EASE);

    // Strictly below 70% -> quality 3 -> ease penalty applied.
    readJSONFile.mockResolvedValueOnce({ items: [seedPoem()] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [0.7, 0.7, 0.6999].map(wordCredit => ({
        chunkId: 'verse-1',
        correct: false,
        wordCredit,
      })),
    }], now);
    const belowQ4 = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'partial-poem');
    expect(belowQ4.schedule.intervalDays).toBe(1);
    expect(belowQ4.schedule.ease).toBeLessThan(DEFAULT_EASE);
  });

  it('handles exact 80% vs strictly-below delayed spot-check boundaries despite IEEE 754 drift', async () => {
    const masteredAt = '2026-11-01T00:00:00.000Z';
    const dueSpotCheckAt = '2026-12-25T00:00:00.000Z';
    const seedMasteredSpotCheckDue = () => {
      const item = seedPoem();
      item.schedule = { ease: DEFAULT_EASE, intervalDays: 54, nextReview: dueSpotCheckAt, lastReviewed: masteredAt };
      item.mastery = {
        overallPct: 100,
        chunks: {
          'verse-1': {
            correct: 3,
            attempts: 3,
            recent: [1, 1, 1],
            lastPracticed: masteredAt,
            masteredAt,
            masterySource: 'verified',
          },
        },
        elements: {},
        retention: {
          status: 'mastered',
          masteredAt,
          spotCheckAt: dueSpotCheckAt,
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      };
      return item;
    };

    // Exact 80% via [0.7, 0.8, 0.9] must pass the spot-check and preserve mastery.
    readJSONFile.mockResolvedValueOnce({ items: [seedMasteredSpotCheckDue()] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [0.7, 0.8, 0.9].map(wordCredit => ({
        chunkId: 'verse-1',
        correct: false,
        wordCredit,
      })),
    }], now);
    const passed = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'partial-poem');
    expect(passed.mastery.retention.status).toBe('mastered');
    expect(passed.mastery.retention.spotCheckCompletedAt).toBe(now.toISOString());
    expect(passed.mastery.chunks['verse-1'].masteredAt).toBe(masteredAt);
    expect(passed.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 2.4, total: 3 }]);
    expect(summarizeDelayedRecall([passed], now)).toEqual({ reviews: 1, recallPct: 80 });

    // Strictly below 80% via [0.7, 0.8, 0.8999] must fail the spot-check and lapse.
    readJSONFile.mockResolvedValueOnce({ items: [seedMasteredSpotCheckDue()] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'partial-poem',
      questions: [0.7, 0.8, 0.8999].map(wordCredit => ({
        chunkId: 'verse-1',
        correct: false,
        wordCredit,
      })),
    }], now);
    const failed = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'partial-poem');
    expect(failed.mastery.retention.status).toBe('lapsed');
    expect(failed.schedule.intervalDays).toBe(0);
    expect(failed.mastery.chunks['verse-1'].masteredAt).toBeUndefined();
    expect(failed.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 2.3999, total: 3 }]);
  });

  it('drops inherited line wordCredit on synthetic per-element delayed recall results while preserving hintUsed', async () => {
    const day0 = '2026-12-20T00:00:00.000Z';
    const makeDueSong = (extraChunks = {}) => ({
      ...ELEMENTS_SONG,
      schedule: { ease: DEFAULT_EASE, intervalDays: 1, nextReview: '2026-12-25T00:00:00.000Z', lastReviewed: day0 },
      mastery: {
        overallPct: 5,
        chunks: extraChunks,
        elements: {
          H: { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: day0, lastPracticed: day0, masterySource: 'verified' },
        },
        retention: { status: 'learning' },
      },
    });

    // Mixed eligible H (recalled) + fresh O (missed) with whole-line wordCredit 0.5 -> H records 1/1.
    const recalledSong = makeDueSong();
    const recalledQuestion = {
      chunkId: 'verse-2',
      elements: ['H', 'O'],
      expected: 'Hydrogen, Oxygen',
      answered: 'Hydrogen, Nitrogen',
      correct: false,
      wordCredit: 0.5,
    };
    const delayedRecalled = collectDelayedRecallResults(recalledSong, [recalledQuestion], now);
    expect(delayedRecalled).toHaveLength(1);
    expect(delayedRecalled[0]).toMatchObject({ element: 'H', correct: true });
    expect(Object.hasOwn(delayedRecalled[0], 'wordCredit')).toBe(false);

    readJSONFile.mockResolvedValueOnce({ items: [recalledSong] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      questions: [recalledQuestion],
    }], now);
    const writtenRecalled = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'elements-song');
    expect(writtenRecalled.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 1, total: 1 }]);
    expect(summarizeDelayedRecall([writtenRecalled], now)).toEqual({ reviews: 1, recallPct: 100 });

    // Mixed eligible H (missed) + fresh O (recalled) with whole-line wordCredit 0.5 -> H records 0/1.
    const missedSong = makeDueSong();
    readJSONFile.mockResolvedValueOnce({ items: [missedSong] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      questions: [{
        chunkId: 'verse-2',
        elements: ['H', 'O'],
        expected: 'Hydrogen, Oxygen',
        answered: 'Helium, Oxygen',
        correct: false,
        wordCredit: 0.5,
      }],
    }], now);
    const writtenMissed = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'elements-song');
    expect(writtenMissed.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 0, total: 1 }]);
    expect(summarizeDelayedRecall([writtenMissed], now)).toEqual({ reviews: 1, recallPct: 0 });

    // Hinted mixed line preserves hintUsed on the synthetic element result so H records 0/1.
    const hintedSong = makeDueSong();
    const hintedQuestion = {
      chunkId: 'verse-2',
      elements: ['H', 'O'],
      expected: 'Hydrogen, Oxygen',
      answered: 'Hydrogen, Nitrogen',
      correct: false,
      wordCredit: 0.5,
      hintUsed: true,
    };
    const delayedHinted = collectDelayedRecallResults(hintedSong, [hintedQuestion], now);
    expect(delayedHinted).toHaveLength(1);
    expect(delayedHinted[0]).toMatchObject({ element: 'H', correct: true, hintUsed: true });
    expect(Object.hasOwn(delayedHinted[0], 'wordCredit')).toBe(false);

    readJSONFile.mockResolvedValueOnce({ items: [hintedSong] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      questions: [hintedQuestion],
    }], now);
    const writtenHinted = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'elements-song');
    expect(writtenHinted.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 0, total: 1 }]);
    expect(summarizeDelayedRecall([writtenHinted], now)).toEqual({ reviews: 1, recallPct: 0 });

    // Chunk fallback (no eligible elements on the line) still retains whole-line wordCredit.
    const chunkFallbackSong = makeDueSong({
      'verse-1': { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: day0, lastPracticed: day0, masterySource: 'verified' },
    });
    readJSONFile.mockResolvedValueOnce({ items: [chunkFallbackSong] });
    await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      questions: [{
        chunkId: 'verse-1',
        elements: ['Sb', 'As'],
        expected: 'Antimony, Arsenic',
        answered: 'Antimony',
        correct: false,
        wordCredit: 0.85,
      }],
    }], now);
    const writtenChunk = atomicWrite.mock.calls.at(-1)[1].items.find(i => i.id === 'elements-song');
    expect(writtenChunk.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 0.85, total: 1 }]);
    expect(summarizeDelayedRecall([writtenChunk], now)).toEqual({ reviews: 1, recallPct: 85 });
  });
});

describe('summarizeDelayedRecall upper timestamp bound', () => {
  it('excludes recall checks dated after now while keeping checks at or before now within the window', () => {
    const now = new Date('2026-08-30T12:00:00.000Z');
    const items = [
      {
        id: 'poem-1',
        mastery: {
          recallChecks: [
            { at: '2026-07-01T12:00:00.000Z', correct: 0, total: 10 }, // before 30d cutoff
            { at: '2026-08-20T12:00:00.000Z', correct: 8, total: 10 }, // inside window
            { at: '2026-08-30T12:00:00.000Z', correct: 10, total: 10 }, // exactly now
            { at: '2026-09-02T12:00:00.000Z', correct: 0, total: 10 }, // future -> excluded
          ],
        },
      },
    ];
    expect(summarizeDelayedRecall(items, now, 30)).toEqual({
      reviews: 2,
      recallPct: 90,
    });
  });
});

describe('deleteMemoryItem scrubs stored history and legacy review schedule (#27601)', () => {
  let store;

  beforeEach(() => {
    vi.clearAllMocks();
    store = {
      items: [
        {
          id: 'custom-secret',
          title: 'Private Speech',
          builtin: false,
          content: { lines: [{ text: 'Line one secret' }, { text: 'Line two secret' }], chunks: [] },
          mastery: { overallPct: 0, chunks: {}, elements: {} },
        },
        {
          id: 'custom-other',
          title: 'Other Poem',
          builtin: false,
          content: { lines: [{ text: 'Keep this line' }], chunks: [] },
          mastery: { overallPct: 0, chunks: {}, elements: {} },
        },
      ],
      sessions: [
        {
          id: 'sess-mem-1',
          date: '2026-08-20',
          startedAt: '2026-08-20T10:00:00.000Z',
          completedAt: '2026-08-20T10:05:00.000Z',
          score: 80,
          modules: ['memory', 'mental-math'],
          tasks: [
            {
              id: 'task-fill',
              module: 'memory',
              type: 'memory-fill-blank',
              memoryItemId: 'custom-secret',
              memoryItemTitle: 'Private Speech',
              score: 50,
              totalMs: 2400,
              questions: [
                {
                  prompt: 'Line ____ secret',
                  fullText: 'Line one secret',
                  expected: 'one',
                  answers: [{ index: 1, word: 'one', element: null }],
                  answered: 'one',
                  correct: true,
                  responseMs: 1000,
                },
                {
                  prompt: 'Line ____ secret',
                  fullText: 'Line two secret',
                  expected: 'two',
                  answers: [{ index: 1, word: 'two', element: null }],
                  answered: 'wrong-secret',
                  correct: false,
                  responseMs: 1400,
                },
              ],
            },
            {
              id: 'task-seq',
              module: 'memory',
              type: 'memory-sequence',
              memoryItemId: 'custom-secret',
              memoryItemTitle: 'Private Speech',
              score: 75,
              totalMs: 2000,
              questions: [
                {
                  prompt: 'Line one secret',
                  promptLabel: 'What comes next?',
                  expected: 'Line two secret',
                  answered: 'Line two almost',
                  correct: false,
                  wordCredit: 0.75,
                  responseMs: 2000,
                },
              ],
            },
            {
              id: 'task-other',
              module: 'memory',
              type: 'memory-fill-blank',
              memoryItemId: 'custom-other',
              memoryItemTitle: 'Other Poem',
              score: 100,
              totalMs: 1000,
              questions: [
                { prompt: 'Keep ____ line', fullText: 'Keep this line', expected: 'this', answered: 'this', correct: true, responseMs: 1000 },
              ],
            },
          ],
        },
      ],
      entries: [
        {
          id: 'train-mem-1',
          runId: 'run-mem-1',
          date: '2026-08-21',
          timestamp: '2026-08-21T10:00:00.000Z',
          module: 'memory',
          drillType: 'memory-sequence',
          memoryItemId: 'custom-secret',
          memoryItemTitle: 'Private Speech',
          score: 100,
          totalMs: 1500,
          questions: [
            { prompt: 'Line one secret', promptLabel: 'What comes next?', expected: 'Line two secret', answered: 'Line two secret', correct: true, responseMs: 1500 },
          ],
        },
        {
          id: 'train-mem-other',
          runId: 'run-mem-2',
          date: '2026-08-21',
          timestamp: '2026-08-21T11:00:00.000Z',
          module: 'memory',
          drillType: 'memory-fill-blank',
          memoryItemId: 'custom-other',
          memoryItemTitle: 'Other Poem',
          score: 100,
          totalMs: 1000,
          questions: [
            { prompt: 'Keep ____ line', fullText: 'Keep this line', expected: 'this', answered: 'this', correct: true, responseMs: 1000 },
          ],
        },
      ],
      skills: {
        'memory:custom-secret:c1': {
          skillId: 'memory:custom-secret:c1',
          kind: 'memory',
          label: 'Private Speech — Verse 1',
          memoryItemId: 'custom-secret',
          chunkId: 'c1',
        },
        'memory:custom-other:c1': {
          skillId: 'memory:custom-other:c1',
          kind: 'memory',
          label: 'Other Poem — Verse 1',
          memoryItemId: 'custom-other',
          chunkId: 'c1',
        },
        'multiplication:L0': {
          skillId: 'multiplication:L0',
          kind: 'multiplication',
          label: 'Multiplication 1×1',
          memoryItemId: null,
        },
      },
    };
    readJSONFile.mockImplementation(async (filePath, fallback) => {
      if (filePath.endsWith('post-memory-items.json')) return { items: structuredClone(store.items) };
      if (filePath.endsWith('post-sessions.json')) return { sessions: structuredClone(store.sessions) };
      if (filePath.endsWith('post-training-log.json')) return { entries: structuredClone(store.entries) };
      if (filePath.endsWith('post-review-schedule.json')) return { skills: structuredClone(store.skills) };
      return structuredClone(fallback);
    });
    atomicWrite.mockImplementation(async (filePath, data) => {
      if (filePath.endsWith('post-memory-items.json')) store.items = structuredClone(data.items);
      else if (filePath.endsWith('post-sessions.json')) store.sessions = structuredClone(data.sessions);
      else if (filePath.endsWith('post-training-log.json')) store.entries = structuredClone(data.entries);
      else if (filePath.endsWith('post-review-schedule.json')) store.skills = structuredClone(data.skills);
    });
  });

  afterEach(() => {
    readJSONFile.mockResolvedValue({ items: [] });
    atomicWrite.mockResolvedValue(undefined);
  });

  it('scrubs memoryItemTitle, questions, and legacy review schedule entries while preserving numeric metrics and other items', async () => {
    const removed = await deleteMemoryItem('custom-secret');
    expect(removed?.id).toBe('custom-secret');

    const [fillTask, seqTask, otherTask] = store.sessions[0].tasks;
    expect('memoryItemTitle' in fillTask).toBe(false);
    expect(fillTask.questions).toEqual([]);
    expect(fillTask).toMatchObject({
      score: 50,
      accuracy: 0.5,
      completion: 1,
      avgResponseMs: 1200,
      questionCount: 2,
      correctCount: 1,
      totalMs: 2400,
    });

    expect('memoryItemTitle' in seqTask).toBe(false);
    expect(seqTask.questions).toEqual([]);
    expect(seqTask).toMatchObject({
      score: 75,
      accuracy: 0.75,
      completion: 1,
      avgResponseMs: 2000,
      questionCount: 1,
      correctCount: 0,
      totalMs: 2000,
    });

    // Unrelated custom item in the same session stays intact.
    expect(otherTask.memoryItemTitle).toBe('Other Poem');
    expect(otherTask.questions).toHaveLength(1);

    // Training log entries: deleted item scrubbed, other item intact.
    const [scrubbedTrain, keptTrain] = store.entries;
    expect('memoryItemTitle' in scrubbedTrain).toBe(false);
    expect(scrubbedTrain.questions).toEqual([]);
    expect(scrubbedTrain).toMatchObject({
      score: 100,
      accuracy: 1,
      completion: 1,
      avgResponseMs: 1500,
      questionCount: 1,
      correctCount: 1,
    });
    expect(keptTrain.memoryItemTitle).toBe('Other Poem');
    expect(keptTrain.questions).toHaveLength(1);

    // Legacy review schedule entry removed; other skills intact.
    expect(Object.keys(store.skills)).toEqual(['memory:custom-other:c1', 'multiplication:L0']);

    const serialized = JSON.stringify({
      sessions: store.sessions,
      entries: store.entries,
      skills: store.skills,
    });
    expect(serialized).not.toContain('Private Speech');
    expect(serialized).not.toContain('Line one secret');
    expect(serialized).not.toContain('Line two secret');
    expect(serialized).not.toContain('wrong-secret');
  });
});

// =============================================================================
// STANDALONE PRACTICE — FIRST-ATTEMPT UNHINTED SCORING & RETRY EXCLUSION
// =============================================================================

describe('standalone practice first-attempt unhinted scoring', () => {
  const makePoem = (overrides = {}) => ({
    id: 'standalone-poem',
    title: 'Standalone Poem',
    type: 'poem',
    builtin: false,
    content: {
      lines: [
        { text: 'First line of stanza' },
        { text: 'Second line of stanza' },
      ],
      chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 1] }],
    },
    mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
    schedule: {
      ease: DEFAULT_EASE,
      intervalDays: 0,
      nextReview: '2026-12-28T00:00:00.000Z',
      lastReviewed: null,
    },
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives zero recall credit for hinted spaced runs, keeps intervalDays at 0, and logs score 0', async () => {
    const saveRunSpy = vi.spyOn(postRunStore, 'saveStoredTrainingRun');
    const item = makePoem();
    readJSONFile
      .mockResolvedValueOnce({ items: [item] })
      .mockResolvedValueOnce({ entries: [] });

    try {
      const result = await submitPractice('standalone-poem', {
        mode: 'spaced',
        chunkId: 'verse-1',
        results: [
          { correct: true, hintUsed: true, chunkId: 'verse-1' },
          { correct: true, hintUsed: true, chunkId: 'verse-1' },
        ],
        totalMs: 4000,
      });

      expect(result.schedule.intervalDays).toBe(0);
      expect(result.mastery.chunks['verse-1']).toMatchObject({
        attempts: 2,
        correct: 0,
        recent: [0, 0],
      });
      expect(result.mastery.chunks['verse-1'].masteredAt).toBeUndefined();

      expect(saveRunSpy).toHaveBeenCalledTimes(1);
      const savedRun = saveRunSpy.mock.calls[0][0];
      expect(savedRun.attempts[0]).toMatchObject({
        correct: false,
        score: 0,
        hintUsed: true,
        data: { correct: 0, total: 2 },
      });
    } finally {
      saveRunSpy.mockRestore();
    }
  });

  it('fails a due spot check when spaced answers use hints even if marked correct', async () => {
    const item = makePoem({
      mastery: {
        overallPct: 100,
        chunks: {
          'verse-1': {
            correct: 3,
            attempts: 3,
            recent: [1, 1, 1],
            masteredAt: '2026-11-01T00:00:00.000Z',
            masterySource: 'verified',
          },
        },
        elements: {},
        retention: {
          status: 'mastered',
          masteredAt: '2026-11-01T00:00:00.000Z',
          spotCheckAt: '2026-12-01T00:00:00.000Z',
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      },
      schedule: {
        ease: DEFAULT_EASE,
        intervalDays: 30,
        nextReview: '2026-12-01T00:00:00.000Z',
        lastReviewed: '2026-11-01T00:00:00.000Z',
      },
    });
    readJSONFile
      .mockResolvedValueOnce({ items: [item] })
      .mockResolvedValueOnce({ entries: [] });

    const result = await submitPractice('standalone-poem', {
      mode: 'spaced',
      chunkId: 'verse-1',
      results: [
        { correct: true, hintUsed: true, chunkId: 'verse-1' },
        { correct: true, hintUsed: true, chunkId: 'verse-1' },
      ],
      totalMs: 3000,
    });

    expect(result.mastery.retention.status).toBe('lapsed');
    expect(result.mastery.retention.spotCheckCompletedAt).toBeNull();
    expect(result.schedule.intervalDays).toBe(0);
    expect(result.mastery.recallChecks).toEqual([
      { at: expect.any(String), correct: 0, total: 2 },
    ]);
  });

  it('gates spot-check pass via meetsAccuracyThreshold on first-attempt unhinted recall credit', async () => {
    const item = makePoem({
      mastery: {
        overallPct: 100,
        chunks: {
          'verse-1': {
            correct: 3,
            attempts: 3,
            recent: [1, 1, 1],
            masteredAt: '2026-11-01T00:00:00.000Z',
            masterySource: 'verified',
          },
        },
        elements: {},
        retention: {
          status: 'mastered',
          masteredAt: '2026-11-01T00:00:00.000Z',
          spotCheckAt: '2026-12-01T00:00:00.000Z',
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      },
      schedule: {
        ease: DEFAULT_EASE,
        intervalDays: 30,
        nextReview: '2026-12-01T00:00:00.000Z',
        lastReviewed: '2026-11-01T00:00:00.000Z',
      },
    });
    readJSONFile
      .mockResolvedValueOnce({ items: [item] })
      .mockResolvedValueOnce({ entries: [] });

    // (0.7 + 0.8 + 0.9) / 3 === 0.7999999999999999 in IEEE 754; meetsAccuracyThreshold passes 0.8.
    const result = await submitPractice('standalone-poem', {
      mode: 'spaced',
      chunkId: 'verse-1',
      results: [
        { correct: false, wordCredit: 0.7, chunkId: 'verse-1' },
        { correct: true, wordCredit: 0.8, chunkId: 'verse-1' },
        { correct: true, wordCredit: 0.9, chunkId: 'verse-1' },
      ],
      totalMs: 4500,
    });

    expect(result.mastery.retention.status).toBe('mastered');
    expect(result.mastery.retention.spotCheckCompletedAt).toEqual(expect.any(String));
    expect(result.schedule.intervalDays).toBeGreaterThan(30);
  });

  it('excludes retry: true passes in Element Flash from element mastery, schedule, and training scores', async () => {
    const saveRunSpy = vi.spyOn(postRunStore, 'saveStoredTrainingRun');
    const song = {
      ...structuredClone(ELEMENTS_SONG),
      mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
      schedule: {
        ease: DEFAULT_EASE,
        intervalDays: 0,
        nextReview: '2026-12-28T00:00:00.000Z',
        lastReviewed: null,
      },
    };
    readJSONFile
      .mockResolvedValueOnce({ items: [song] })
      .mockResolvedValueOnce({ entries: [] });

    try {
      const result = await submitPractice('elements-song', {
        mode: 'element-flash',
        chunkId: null,
        results: [
          { correct: false, element: 'H', expected: 'Hydrogen', answered: 'Helium' },
          { correct: true, element: 'H', expected: 'Hydrogen', answered: 'Hydrogen', retry: true },
          { correct: true, element: 'H', expected: 'Hydrogen', answered: 'Hydrogen', retry: true },
        ],
        totalMs: 6000,
      });

      expect(result.mastery.elements.H).toMatchObject({
        attempts: 1,
        correct: 0,
        recent: [0],
      });
      expect(result.mastery.elements.H.masteredAt).toBeUndefined();
      expect(result.schedule.intervalDays).toBe(0);

      expect(saveRunSpy).toHaveBeenCalledTimes(1);
      const savedRun = saveRunSpy.mock.calls[0][0];
      expect(savedRun.attempts[0]).toMatchObject({
        correct: false,
        score: 0,
        data: { correct: 0, total: 1 },
      });
    } finally {
      saveRunSpy.mockRestore();
    }
  });

  it('leaves chunk mastery, element mastery, and schedule unchanged when all results have retry: true', async () => {
    const saveRunSpy = vi.spyOn(postRunStore, 'saveStoredTrainingRun');
    const initialSchedule = {
      ease: DEFAULT_EASE,
      intervalDays: 4,
      nextReview: '2026-12-28T00:00:00.000Z',
      lastReviewed: '2026-12-24T00:00:00.000Z',
    };
    const song = {
      ...structuredClone(ELEMENTS_SONG),
      mastery: {
        overallPct: 0,
        chunks: { 'verse-1': { correct: 1, attempts: 2, recent: [1, 0], lastPracticed: '2026-12-24T00:00:00.000Z' } },
        elements: { H: { correct: 1, attempts: 2, recent: [1, 0], lastPracticed: '2026-12-24T00:00:00.000Z' } },
        retention: { status: 'learning' },
      },
      schedule: { ...initialSchedule },
    };
    readJSONFile
      .mockResolvedValueOnce({ items: [song] })
      .mockResolvedValueOnce({ entries: [] });

    try {
      const result = await submitPractice('elements-song', {
        mode: 'element-flash',
        chunkId: 'verse-1',
        results: [
          { correct: true, element: 'H', chunkId: 'verse-1', retry: true },
          { correct: true, element: 'He', chunkId: 'verse-1', retry: true },
        ],
        totalMs: 2000,
      });

      expect(result.mastery.chunks['verse-1']).toEqual({
        correct: 1,
        attempts: 2,
        recent: [1, 0],
        lastPracticed: '2026-12-24T00:00:00.000Z',
      });
      expect(result.mastery.elements).toEqual({
        H: { correct: 1, attempts: 2, recent: [1, 0], lastPracticed: '2026-12-24T00:00:00.000Z' },
      });
      expect(result.schedule).toEqual(initialSchedule);
      expect(atomicWrite.mock.calls.some(([p]) => String(p).includes('post-memory-items'))).toBe(false);

      expect(saveRunSpy).toHaveBeenCalledTimes(1);
      const savedRun = saveRunSpy.mock.calls[0][0];
      expect(savedRun.attempts[0]).toMatchObject({
        correct: null,
        score: null,
        completion: null,
        data: { correct: 0, total: 0 },
      });
    } finally {
      saveRunSpy.mockRestore();
    }
  });

  it('resolveElementOutcomes excludes retry: true results for all callers', () => {
    expect(resolveElementOutcomes(ELEMENTS_SONG, { element: 'H', correct: true, retry: true })).toEqual([]);
    expect(resolveElementOutcomes(ELEMENTS_SONG, { element: 'H', correct: true, retry: true }, { includeHinted: true })).toEqual([]);
    expect(resolveElementOutcomes(ELEMENTS_SONG, { elements: ['H', 'He'], answered: 'Hydrogen Helium', correct: true, retry: true })).toEqual([]);
    expect(resolveElementOutcomes(ELEMENTS_SONG, { element: 'H', correct: true })).toEqual([['H', true]]);
  });

  it('resolveElementOutcomes credits target-line elements for sequence payloads and returns [] for fill-blank payloads without elements', () => {
    const sequenceResults = [
      {
        chunkId: 'chunk-1',
        correct: true,
        word: 'Helium',
        element: null,
        elements: ['He', 'Li'],
        expected: 'Helium and Lithium',
        answered: 'Helium and Lithium',
      },
      {
        chunkId: 'chunk-2',
        correct: true,
        word: 'Plain',
        element: null,
        expected: 'Plain bridge line',
        answered: 'Plain bridge line',
      },
      {
        chunkId: 'chunk-2',
        correct: true,
        word: 'Beryllium',
        element: null,
        elements: ['Be'],
        expected: 'Beryllium finale',
        answered: 'Beryllium finale',
      },
    ];
    expect(sequenceResults.flatMap(r => resolveElementOutcomes(ELEMENTS_SONG, r))).toEqual([
      ['He', true],
      ['Li', true],
      ['Be', true],
    ]);

    const fillBlankResults = [
      { chunkId: 'chunk-1', correct: false, word: 'Hydrogen', element: null, expected: 'Hydrogen', answered: '' },
      { chunkId: 'chunk-1', correct: true, word: 'Helium', element: null, expected: 'Helium', answered: 'Helium' },
      { chunkId: 'chunk-2', correct: false, word: 'Plain', element: null, expected: 'Plain', answered: '' },
      { chunkId: 'chunk-2', correct: true, word: 'Beryllium', element: null, expected: 'Beryllium', answered: 'Beryllium' },
    ];
    expect(fillBlankResults.flatMap(r => resolveElementOutcomes(ELEMENTS_SONG, r))).toEqual([]);
  });
});

describe('causal memory cutoff and recall truncation helpers', () => {
  const atDate = new Date('2026-08-30T12:00:00.000Z');

  it('excludes custom items created after atDate while keeping built-in items and pre-cutoff custom items', () => {
    const items = [
      {
        id: 'elements-song',
        title: 'The Elements (Tom Lehrer)',
        builtin: true,
        mastery: { overallPct: 20, retention: { status: 'learning' } },
        schedule: { nextReview: '2026-09-05T00:00:00.000Z', lastReviewed: '2026-08-29T12:00:00.000Z' },
      },
      {
        id: 'before-cutoff',
        title: 'Before Cutoff',
        builtin: false,
        createdAt: '2026-08-20T12:00:00.000Z',
        updatedAt: '2026-08-30T12:00:00.000Z',
        mastery: { overallPct: 50, retention: { status: 'learning' } },
        schedule: { nextReview: '2026-09-10T00:00:00.000Z', lastReviewed: '2026-08-30T12:00:00.000Z' },
      },
      {
        id: 'after-cutoff',
        title: 'Created Later',
        builtin: false,
        createdAt: '2026-08-31T00:00:00.000Z',
        updatedAt: '2026-08-31T00:00:00.000Z',
        mastery: { overallPct: 100, retention: { status: 'mastered' } },
      },
    ];

    const result = partitionCausalMemoryItems(items, atDate);
    expect(result.causalItems.map(i => i.id)).toEqual(['elements-song', 'before-cutoff']);
    expect(result.reconstructableItems.map(i => i.id)).toEqual(['elements-song', 'before-cutoff']);
    expect(result.mutatedItems).toEqual([]);
    expect(result.unreconstructableCount).toBe(0);
    expect(result.historicalStatus).toBeNull();
  });

  it('does not flag untouched built-in seeds with static createdAt === updatedAt as post-cutoff-mutated on earlier dates', () => {
    const earlierDate = new Date('2026-03-02T20:00:00.000Z');
    const untouchedSeed = {
      id: 'elements-song',
      builtin: true,
      createdAt: '2026-03-08T00:00:00.000Z',
      updatedAt: '2026-03-08T00:00:00.000Z',
      mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
    };
    expect(hasMemoryItemPostCutoffMutation(untouchedSeed, earlierDate)).toBe(false);

    const practicedBuiltin = {
      ...untouchedSeed,
      updatedAt: '2026-03-05T12:00:00.000Z',
    };
    expect(hasMemoryItemPostCutoffMutation(practicedBuiltin, earlierDate)).toBe(true);
  });

  it('detects post-cutoff mutations across updatedAt, schedule, retention, recallChecks, and stat timestamps while ignoring future scheduled dates', () => {
    const clean = {
      id: 'clean',
      builtin: false,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-20T00:00:00.000Z',
      schedule: { nextReview: '2026-10-01T00:00:00.000Z', lastReviewed: '2026-08-20T00:00:00.000Z' },
      mastery: {
        overallPct: 100,
        retention: {
          status: 'mastered',
          masteredAt: '2026-08-20T00:00:00.000Z',
          spotCheckAt: '2026-10-15T00:00:00.000Z',
        },
        recallChecks: [{ at: '2026-08-20T00:00:00.000Z', correct: 3, total: 3 }],
      },
    };
    expect(hasMemoryItemPostCutoffMutation(clean, atDate)).toBe(false);

    const mutatedVariants = [
      { id: 'u', updatedAt: '2026-09-01T00:00:00.000Z' },
      { id: 'lr', schedule: { lastReviewed: '2026-09-01T00:00:00.000Z' } },
      { id: 'rm', mastery: { retention: { masteredAt: '2026-09-01T00:00:00.000Z' } } },
      { id: 'ra', mastery: { retention: { attestedAt: '2026-09-01T00:00:00.000Z' } } },
      { id: 'rs', mastery: { retention: { spotCheckCompletedAt: '2026-09-01T00:00:00.000Z' } } },
      { id: 'rl', mastery: { retention: { lapsedAt: '2026-09-01T00:00:00.000Z' } } },
      { id: 'rd', mastery: { retention: { studiedWhileDueAt: '2026-09-01T00:00:00.000Z' } } },
      { id: 'rc', mastery: { recallChecks: [{ at: '2026-09-01T00:00:00.000Z', correct: 1, total: 1 }] } },
      { id: 'ch', mastery: { chunks: { c1: { lastPracticed: '2026-09-01T00:00:00.000Z' } } } },
      { id: 'el', mastery: { elements: { H: { masteredAt: '2026-09-01T00:00:00.000Z' } } } },
    ];
    for (const variant of mutatedVariants) {
      expect(hasMemoryItemPostCutoffMutation(variant, atDate)).toBe(true);
    }

    const partial = partitionCausalMemoryItems([clean, mutatedVariants[0]], atDate);
    expect(partial.historicalStatus).toEqual({
      status: 'partial',
      reason: 'post-cutoff-mutation',
      unreconstructableCount: 1,
    });

    const unavailable = partitionCausalMemoryItems([mutatedVariants[0], mutatedVariants[1]], atDate);
    expect(unavailable.historicalStatus).toEqual({
      status: 'unavailable',
      reason: 'post-cutoff-mutation',
      unreconstructableCount: 2,
    });
  });

  it('flags summarizeDelayedRecall as partial when a causal item hits MAX_RECALL_CHECKS with post-cutoff entries, without affecting live snapshots', () => {
    const baseMs = atDate.getTime();
    const dayMs = 24 * 60 * 60 * 1000;
    const truncatedChecks = Array.from({ length: MAX_RECALL_CHECKS }, (_, idx) => ({
      // 20 checks before/at atDate, 5 checks after atDate
      at: new Date(baseMs + (idx - 19) * dayMs).toISOString(),
      correct: 4,
      total: 5,
    }));
    const causalTruncated = {
      id: 'elements-song',
      builtin: true,
      mastery: { recallChecks: truncatedChecks },
    };

    expect(summarizeDelayedRecall([causalTruncated], atDate, 30)).toEqual({
      status: 'partial',
      reason: 'truncated-recall-history',
      reviews: 20,
      recallPct: 80,
    });

    // Live snapshot (after the latest check): all 25 checks are <= now, so no eviction relative to now.
    const liveDate = new Date(baseMs + 10 * dayMs);
    expect(summarizeDelayedRecall([causalTruncated], liveDate, 30)).toEqual({
      reviews: 25,
      recallPct: 80,
    });

    // Fewer than MAX_RECALL_CHECKS with post-cutoff entries: no eviction possible.
    const underCap = {
      id: 'under-cap',
      builtin: false,
      createdAt: '2026-08-01T00:00:00.000Z',
      mastery: {
        recallChecks: truncatedChecks.slice(1), // 24 checks
      },
    };
    expect(summarizeDelayedRecall([underCap], atDate, 30)).toEqual({
      reviews: 19,
      recallPct: 80,
    });

    // Post-cutoff custom item with 25 checks is excluded and does not trigger truncation.
    const postCutoffCustom = {
      id: 'future-item',
      builtin: false,
      createdAt: '2026-09-01T00:00:00.000Z',
      mastery: { recallChecks: truncatedChecks },
    };
    expect(summarizeDelayedRecall([postCutoffCustom], atDate, 30)).toEqual({
      reviews: 0,
      recallPct: null,
    });
  });
});

describe('multi-drill per-item session grouping', () => {
  const day0 = '2026-12-20T00:00:00.000Z';
  const now = new Date('2026-12-26T12:00:00.000Z');

  const seedDueSong = () => ({
    ...ELEMENTS_SONG,
    schedule: { ease: DEFAULT_EASE, intervalDays: 1, nextReview: '2026-12-25T00:00:00.000Z', lastReviewed: day0 },
    mastery: {
      overallPct: 2,
      chunks: {
        'verse-1': { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: day0, masteredAt: day0, masterySource: 'verified' },
        'verse-2': { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: day0, masteredAt: day0, masterySource: 'verified' },
      },
      elements: {
        H: { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: day0, masteredAt: day0, masterySource: 'verified' },
        O: { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: day0, masteredAt: day0, masterySource: 'verified' },
      },
      retention: { status: 'learning' },
    },
  });

  const seedDueSpotCheckPoem = () => {
    const masteredAt = '2026-11-01T00:00:00.000Z';
    const dueSpotCheckAt = '2026-12-25T00:00:00.000Z';
    return {
      id: 'grouped-spot-poem',
      type: 'poem',
      title: 'Grouped Spot Poem',
      content: {
        text: 'One\nTwo',
        lines: [
          { text: 'Line 1', words: ['Line', '1'], index: 0 },
          { text: 'Line 2', words: ['Line', '2'], index: 1 },
        ],
        chunks: [
          { id: 'verse-1', label: 'Verse 1', lineRange: [0, 0] },
          { id: 'verse-2', label: 'Verse 2', lineRange: [1, 1] },
        ],
      },
      schedule: { ease: DEFAULT_EASE, intervalDays: 54, nextReview: dueSpotCheckAt, lastReviewed: masteredAt },
      mastery: {
        overallPct: 100,
        chunks: {
          'verse-1': { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: masteredAt, masteredAt, masterySource: 'verified' },
          'verse-2': { correct: 3, attempts: 3, recent: [1, 1, 1], lastPracticed: masteredAt, masteredAt, masterySource: 'verified' },
        },
        elements: {},
        retention: {
          status: 'mastered',
          masteredAt,
          spotCheckAt: dueSpotCheckAt,
          spotCheckCompletedAt: null,
          lapsedAt: null,
        },
      },
      updatedAt: masteredAt,
    };
  };

  beforeEach(() => vi.clearAllMocks());

  it('records delayed recall from fill-blank, element-flash, and sequence drills in one entry with one read/write', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [seedDueSong()] });

    const res = await applySessionToMemoryItems([
      {
        type: 'memory-fill-blank',
        memoryItemId: 'elements-song',
        questions: [{ chunkId: 'verse-1', correct: true }],
      },
      {
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        questions: [{ element: 'H', correct: true }, { element: 'He', correct: false }],
      },
      {
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        questions: [{
          chunkId: 'verse-2',
          elements: ['O', 'Li'],
          expected: 'Oxygen, Lithium',
          answered: 'Oxygen, Beryllium',
          correct: false,
          wordCredit: 0.5,
        }],
      },
    ], now);

    expect(res).toEqual({ updated: 1 });
    expect(readJSONFile).toHaveBeenCalledTimes(1);
    expect(atomicWrite).toHaveBeenCalledTimes(1);

    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    // verse-1 (1) + H (1) + O (1, synthetic per-element) = 3/3 in one recallChecks entry.
    expect(written.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 3, total: 3 }]);
    expect(summarizeDelayedRecall([written], now)).toEqual({ reviews: 1, recallPct: 100 });
  });

  it('produces identical schedule, retention, and recallChecks regardless of drill order', async () => {
    const drills = [
      {
        type: 'memory-fill-blank',
        memoryItemId: 'elements-song',
        questions: [{ chunkId: 'verse-1', correct: true }, { chunkId: 'verse-2', correct: false }],
      },
      {
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        questions: [{ element: 'H', correct: true }, { element: 'O', correct: false }],
      },
      {
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        questions: [{ chunkId: 'verse-3', correct: true, wordCredit: 1 }],
      },
    ];

    const runOrder = async (orderedTasks) => {
      vi.clearAllMocks();
      readJSONFile.mockResolvedValueOnce({ items: [seedDueSong()] });
      await applySessionToMemoryItems(orderedTasks, now);
      return atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    };

    const forward = await runOrder([drills[0], drills[1], drills[2]]);
    const reversed = await runOrder([drills[2], drills[1], drills[0]]);
    const rotated = await runOrder([drills[1], drills[2], drills[0]]);

    for (const candidate of [reversed, rotated]) {
      expect(candidate.schedule.intervalDays).toBe(forward.schedule.intervalDays);
      expect(candidate.schedule.ease).toBe(forward.schedule.ease);
      expect(candidate.schedule.nextReview).toBe(forward.schedule.nextReview);
      expect(candidate.mastery.retention).toEqual(forward.mastery.retention);
      expect(candidate.mastery.recallChecks).toEqual(forward.mastery.recallChecks);
    }
    expect(forward.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 2, total: 4 }]);
  });

  it('settles schedule from combined accuracy for a passing drill followed by a failing drill', async () => {
    // Drill 1: 3/3 passing; Drill 2: 0/1 failing. Combined accuracy = 3/4 = 0.75 (pass, quality 4 -> interval 6d).
    const passingThenFailing = [
      {
        type: 'memory-fill-blank',
        memoryItemId: 'elements-song',
        questions: [
          { chunkId: 'verse-1', correct: true },
          { chunkId: 'verse-2', correct: true },
          { chunkId: 'verse-3', correct: true },
        ],
      },
      {
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        questions: [{ element: 'He', correct: false }],
      },
    ];

    readJSONFile.mockResolvedValueOnce({ items: [seedDueSong()] });
    await applySessionToMemoryItems(passingThenFailing, now);
    const writtenForward = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');

    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [seedDueSong()] });
    await applySessionToMemoryItems([...passingThenFailing].reverse(), now);
    const writtenReverse = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');

    expect(writtenForward.schedule.intervalDays).toBe(6);
    expect(writtenReverse.schedule).toEqual(writtenForward.schedule);
  });

  it('evaluates a multi-drill due spot check once from combined accuracy and keeps it due on partial early finish', async () => {
    // Combined 4/5 = 80% passes the spot check even though drill 1 alone is 0/1 (0%).
    readJSONFile.mockResolvedValueOnce({ items: [seedDueSpotCheckPoem()] });
    await applySessionToMemoryItems([
      {
        type: 'memory-fill-blank',
        memoryItemId: 'grouped-spot-poem',
        questions: [{ chunkId: 'verse-1', correct: false }],
      },
      {
        type: 'memory-sequence',
        memoryItemId: 'grouped-spot-poem',
        questions: [
          { chunkId: 'verse-1', correct: true },
          { chunkId: 'verse-2', correct: true },
          { chunkId: 'verse-2', correct: true },
          { chunkId: 'verse-2', correct: true },
        ],
      },
    ], now);
    const passed = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'grouped-spot-poem');
    expect(passed.mastery.retention.status).toBe('mastered');
    expect(passed.mastery.retention.spotCheckCompletedAt).toBe(now.toISOString());
    expect(passed.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 4, total: 5 }]);

    // Combined 3/5 = 60% lapses the spot check even though drill 1 alone is 3/3 (100%).
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [seedDueSpotCheckPoem()] });
    await applySessionToMemoryItems([
      {
        type: 'memory-fill-blank',
        memoryItemId: 'grouped-spot-poem',
        questions: [
          { chunkId: 'verse-1', correct: true },
          { chunkId: 'verse-1', correct: true },
          { chunkId: 'verse-2', correct: true },
        ],
      },
      {
        type: 'memory-sequence',
        memoryItemId: 'grouped-spot-poem',
        questions: [
          { chunkId: 'verse-2', correct: false },
          { chunkId: 'verse-2', correct: false },
        ],
      },
    ], now);
    const lapsed = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'grouped-spot-poem');
    expect(lapsed.mastery.retention.status).toBe('lapsed');
    expect(lapsed.schedule.intervalDays).toBe(0);
    expect(lapsed.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 3, total: 5 }]);

    // Early finish: drill 1 is complete, drill 2 has unseen questions -> partialSpotCheck keeps audit due.
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [seedDueSpotCheckPoem()] });
    await applySessionToMemoryItems([
      {
        type: 'memory-fill-blank',
        memoryItemId: 'grouped-spot-poem',
        questions: [{ chunkId: 'verse-1', correct: true }],
      },
      {
        type: 'memory-sequence',
        memoryItemId: 'grouped-spot-poem',
        questions: [{ chunkId: 'verse-2', correct: false, unseen: true }],
      },
    ], now);
    const partial = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'grouped-spot-poem');
    expect(partial.mastery.retention.status).toBe('mastered');
    expect(partial.mastery.retention.spotCheckCompletedAt).toBeNull();
    expect(partial.mastery.recallChecks).toBeUndefined();
    expect(isMemorySpotCheckDue(partial, now)).toBe(true);
    expect(partial.mastery.chunks['verse-1'].attempts).toBe(4);
    expect(partial.mastery.chunks['verse-2'].attempts).toBe(3);
  });

  it('counts only the first unprimed attempt per mastered unit for delayed recall while recording all attempts in mastery', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [seedDueSong()] });

    await applySessionToMemoryItems([
      {
        type: 'memory-fill-blank',
        memoryItemId: 'elements-song',
        questions: [{ chunkId: 'verse-1', correct: true }],
      },
      {
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        questions: [
          { chunkId: 'verse-1', correct: false },
          {
            chunkId: 'verse-3',
            elements: ['H'],
            expected: 'Hydrogen',
            answered: 'Hydrogen',
            correct: true,
          },
        ],
      },
      {
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        questions: [{ element: 'H', correct: false }],
      },
    ], now);

    const written = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'elements-song');
    // Delayed recall records only the first unprimed appearance of verse-1 (true) and H (true).
    expect(written.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 2, total: 2 }]);
    expect(summarizeDelayedRecall([written], now)).toEqual({ reviews: 1, recallPct: 100 });
    // Mastery still records both attempts for verse-1 and both attempts for H.
    expect(written.mastery.chunks['verse-1'].attempts).toBe(5);
    expect(written.mastery.chunks['verse-1'].recent).toEqual([1, 1, 1, 1, 0]);
    expect(written.mastery.elements.H.attempts).toBe(5);
    expect(written.mastery.elements.H.recent).toEqual([1, 1, 1, 1, 0]);
  });
});

describe('studiedWhileDueAt enforcement across session settlement', () => {
  const now = new Date('2026-08-01T00:00:00.000Z');
  const attestedAt = '2026-06-01T00:00:00.000Z';
  const spotCheckDueAt = '2026-07-01T00:00:00.000Z';
  const studiedWhileDueAt = '2026-07-31T23:55:00.000Z';

  const makeCompromisedPoem = (status = 'attested') => ({
    id: 'compromised-poem',
    title: 'Compromised Poem',
    type: 'poem',
    builtin: false,
    content: {
      lines: [{ text: 'First line' }, { text: 'Second line' }, { text: 'Third line' }],
      chunks: [
        { id: 'verse-1', label: 'Verse 1', lineRange: [0, 1] },
        { id: 'verse-2', label: 'Verse 2', lineRange: [2, 2] },
      ],
    },
    mastery: {
      overallPct: 100,
      chunks: {
        'verse-1': {
          correct: 3,
          attempts: 3,
          recent: [1, 1, 1],
          lastPracticed: attestedAt,
          masteredAt: attestedAt,
          masterySource: status === 'attested' ? 'attested' : 'verified',
        },
        'verse-2': {
          correct: 3,
          attempts: 3,
          recent: [1, 1, 1],
          lastPracticed: attestedAt,
          masteredAt: attestedAt,
          masterySource: status === 'attested' ? 'attested' : 'verified',
        },
      },
      elements: {},
      retention: {
        status,
        ...(status === 'attested' ? { attestedAt } : { masteredAt: attestedAt }),
        spotCheckAt: spotCheckDueAt,
        spotCheckCompletedAt: null,
        lapsedAt: null,
        studiedWhileDueAt,
      },
    },
    schedule: { ease: 2.5, intervalDays: 30, nextReview: spotCheckDueAt, lastReviewed: attestedAt },
  });

  const makeCompromisedElementsSong = () => ({
    ...ELEMENTS_SONG,
    mastery: {
      overallPct: 100,
      chunks: {
        'verse-1': {
          correct: 3,
          attempts: 3,
          recent: [1, 1, 1],
          lastPracticed: attestedAt,
          masteredAt: attestedAt,
          masterySource: 'verified',
        },
      },
      elements: {
        H: {
          correct: 3,
          attempts: 3,
          recent: [1, 1, 1],
          lastPracticed: attestedAt,
          masteredAt: attestedAt,
          masterySource: 'verified',
        },
        He: {
          correct: 3,
          attempts: 3,
          recent: [1, 1, 1],
          lastPracticed: attestedAt,
          masteredAt: attestedAt,
          masterySource: 'verified',
        },
      },
      retention: {
        status: 'mastered',
        masteredAt: attestedAt,
        spotCheckAt: spotCheckDueAt,
        spotCheckCompletedAt: null,
        lapsedAt: null,
        studiedWhileDueAt,
      },
    },
    schedule: { ease: 2.5, intervalDays: 30, nextReview: spotCheckDueAt, lastReviewed: attestedAt },
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('applySessionToMemoryItems lapses a full compromised spot check, records 0% recall, resets schedule, and zeroes chunk/element mastery credit', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [makeCompromisedPoem('attested'), makeCompromisedElementsSong()] });

    const res = await applySessionToMemoryItems([
      {
        type: 'memory-sequence',
        memoryItemId: 'compromised-poem',
        questions: [
          { chunkId: 'verse-1', expected: 'First line', answered: 'First line', correct: true, wordCredit: 1 },
          { chunkId: 'verse-1', expected: 'Second line', answered: 'Second line', correct: true, wordCredit: 0.9 },
          { chunkId: 'verse-2', expected: 'Third line', answered: 'Third line', correct: true },
        ],
      },
      {
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        questions: [
          { element: 'H', correct: true },
          { chunkId: 'verse-1', elements: ['H', 'He'], expected: 'Hydrogen Helium', answered: 'Hydrogen Helium', correct: true },
        ],
      },
    ], now);

    expect(res).toEqual({ updated: 2 });
    expect(readJSONFile).toHaveBeenCalledTimes(1);
    expect(atomicWrite).toHaveBeenCalledTimes(1);

    const writtenItems = atomicWrite.mock.calls[0][1].items;
    const poem = writtenItems.find(i => i.id === 'compromised-poem');
    expect(poem.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 0, total: 3 }]);
    expect(summarizeDelayedRecall([poem], now)).toEqual({ reviews: 1, recallPct: 0 });
    expect(poem.mastery.retention).toEqual({
      status: 'lapsed',
      masteredAt: null,
      spotCheckAt: null,
      spotCheckCompletedAt: null,
      lapsedAt: now.toISOString(),
    });
    expect(poem.schedule).toEqual({
      ease: 2.5,
      intervalDays: 0,
      nextReview: now.toISOString(),
      lastReviewed: null,
    });
    expect(poem.mastery.chunks['verse-1']).toMatchObject({
      correct: 3,
      attempts: 5,
      recent: [0, 0],
      lastPracticed: now.toISOString(),
    });
    expect(poem.mastery.chunks['verse-1'].masteredAt).toBeUndefined();
    expect(poem.mastery.chunks['verse-1'].masterySource).toBeUndefined();
    expect(poem.mastery.chunks['verse-2']).toMatchObject({
      correct: 3,
      attempts: 4,
      recent: [0],
      lastPracticed: now.toISOString(),
    });
    expect(poem.mastery.chunks['verse-2'].masteredAt).toBeUndefined();
    expect(poem.mastery.chunks['verse-2'].masterySource).toBeUndefined();
    expect(poem.mastery.overallPct).toBe(0);
    expect(isMemoryItemDue(poem, now)).toBe(true);

    const song = writtenItems.find(i => i.id === 'elements-song');
    expect(song.mastery.recallChecks).toEqual([{ at: now.toISOString(), correct: 0, total: 2 }]);
    expect(song.mastery.retention).toEqual({
      status: 'lapsed',
      masteredAt: null,
      spotCheckAt: null,
      spotCheckCompletedAt: null,
      lapsedAt: now.toISOString(),
    });
    expect(song.schedule.intervalDays).toBe(0);
    expect(song.schedule.nextReview).toBe(now.toISOString());
    expect(song.mastery.elements.H).toMatchObject({
      correct: 3,
      attempts: 5,
      recent: [0, 0],
      lastPracticed: now.toISOString(),
    });
    expect(song.mastery.elements.H.masteredAt).toBeUndefined();
    expect(song.mastery.elements.H.masterySource).toBeUndefined();
    expect(song.mastery.elements.He).toMatchObject({
      correct: 3,
      attempts: 4,
      recent: [0],
      lastPracticed: now.toISOString(),
    });
    expect(song.mastery.elements.He.masteredAt).toBeUndefined();
    expect(song.mastery.elements.He.masterySource).toBeUndefined();
    expect(song.mastery.chunks['verse-1']).toMatchObject({
      correct: 3,
      attempts: 4,
      recent: [1, 1, 1, 0],
      lastPracticed: now.toISOString(),
    });
    expect(song.mastery.overallPct).toBe(0);
  });

  it('applySessionToMemoryItems keeps a partial early-finish compromised spot check due, preserves studiedWhileDueAt, and records 0-credit seen attempts', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [makeCompromisedPoem('mastered')] });

    const res = await applySessionToMemoryItems([{
      type: 'memory-sequence',
      memoryItemId: 'compromised-poem',
      questions: [
        { chunkId: 'verse-1', expected: 'First line', answered: 'First line', correct: true, wordCredit: 1 },
        { chunkId: 'verse-2', expected: 'Third line', answered: null, correct: false, unseen: true },
      ],
    }], now);

    expect(res).toEqual({ updated: 1 });
    const poem = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'compromised-poem');
    expect(poem.mastery.retention).toEqual({
      status: 'mastered',
      masteredAt: attestedAt,
      spotCheckAt: spotCheckDueAt,
      spotCheckCompletedAt: null,
      lapsedAt: null,
      studiedWhileDueAt,
    });
    expect(poem.schedule).toEqual({
      ease: 2.5,
      intervalDays: 30,
      nextReview: spotCheckDueAt,
      lastReviewed: attestedAt,
    });
    expect(poem.mastery.recallChecks).toBeUndefined();
    expect(isMemorySpotCheckDue(poem, now)).toBe(true);
    // Seen chunk gets a 0-credit attempt; unseen chunk stays untouched.
    expect(poem.mastery.chunks['verse-1']).toMatchObject({
      correct: 3,
      attempts: 4,
      recent: [1, 1, 1, 0],
      lastPracticed: now.toISOString(),
      masteredAt: attestedAt,
      masterySource: 'verified',
    });
    expect(poem.mastery.chunks['verse-2']).toEqual({
      correct: 3,
      attempts: 3,
      recent: [1, 1, 1],
      lastPracticed: attestedAt,
      masteredAt: attestedAt,
      masterySource: 'verified',
    });
  });

  it('advanceScheduleFromSession fails a due spot check and resets schedule when studiedWhileDueAt is set', async () => {
    readJSONFile.mockResolvedValueOnce({ items: [makeCompromisedPoem('mastered')] });

    const schedule = await advanceScheduleFromSession('compromised-poem', 1, now);

    expect(schedule).toEqual({
      ease: 2.5,
      intervalDays: 0,
      nextReview: now.toISOString(),
      lastReviewed: null,
    });
    const poem = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'compromised-poem');
    expect(poem.mastery.retention).toEqual({
      status: 'lapsed',
      masteredAt: null,
      spotCheckAt: null,
      spotCheckCompletedAt: null,
      lapsedAt: now.toISOString(),
    });
    expect(poem.mastery.chunks['verse-1'].masteredAt).toBeUndefined();
    expect(poem.mastery.chunks['verse-1'].masterySource).toBeUndefined();
    expect(poem.mastery.chunks['verse-2'].masteredAt).toBeUndefined();
    expect(poem.mastery.chunks['verse-2'].masterySource).toBeUndefined();
  });

  it('mergeMasteryFromSession lapses a full compromised spot check with 0-credit mastery and preserves due state on partial early finish', async () => {
    // Full compromised spot check
    readJSONFile.mockResolvedValueOnce({ items: [makeCompromisedPoem('attested')] });

    const fullMastery = await mergeMasteryFromSession('compromised-poem', [
      { chunkId: 'verse-1', expected: 'First line', answered: 'First line', correct: true, wordCredit: 1 },
      { chunkId: 'verse-1', expected: 'Second line', answered: 'Second line', correct: true },
      { chunkId: 'verse-2', expected: 'Third line', answered: 'Third line', correct: true },
    ], now);

    expect(fullMastery.retention).toEqual({
      status: 'lapsed',
      masteredAt: null,
      spotCheckAt: null,
      spotCheckCompletedAt: null,
      lapsedAt: now.toISOString(),
    });
    expect(fullMastery.chunks['verse-1']).toMatchObject({
      correct: 3,
      attempts: 5,
      recent: [0, 0],
      lastPracticed: now.toISOString(),
    });
    expect(fullMastery.chunks['verse-1'].masteredAt).toBeUndefined();
    expect(fullMastery.chunks['verse-1'].masterySource).toBeUndefined();
    expect(fullMastery.chunks['verse-2']).toMatchObject({
      correct: 3,
      attempts: 4,
      recent: [0],
      lastPracticed: now.toISOString(),
    });
    expect(fullMastery.overallPct).toBe(0);
    const writtenFull = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'compromised-poem');
    expect(writtenFull.schedule).toEqual({
      ease: 2.5,
      intervalDays: 0,
      nextReview: now.toISOString(),
      lastReviewed: null,
    });

    // Partial early-finish compromised spot check
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce({ items: [makeCompromisedPoem('mastered')] });

    const partialMastery = await mergeMasteryFromSession('compromised-poem', [
      { chunkId: 'verse-1', expected: 'First line', answered: 'First line', correct: true, wordCredit: 0.95 },
      { chunkId: 'verse-2', expected: 'Third line', answered: null, correct: false, unseen: true },
    ], now);

    expect(partialMastery.retention).toEqual({
      status: 'mastered',
      masteredAt: attestedAt,
      spotCheckAt: spotCheckDueAt,
      spotCheckCompletedAt: null,
      lapsedAt: null,
      studiedWhileDueAt,
    });
    expect(partialMastery.chunks['verse-1']).toMatchObject({
      correct: 3,
      attempts: 4,
      recent: [1, 1, 1, 0],
      lastPracticed: now.toISOString(),
      masteredAt: attestedAt,
      masterySource: 'verified',
    });
    expect(partialMastery.chunks['verse-2'].attempts).toBe(3);
    const writtenPartial = atomicWrite.mock.calls[0][1].items.find(i => i.id === 'compromised-poem');
    expect(writtenPartial.schedule.intervalDays).toBe(30);
    expect(isMemorySpotCheckDue(writtenPartial, now)).toBe(true);
  });
});
