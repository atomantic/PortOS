import { describe, expect, it } from 'vitest';
import {
  hasPostRecordEvidence,
  hasRecordedEvidence,
  hasStrictPostRecordEvidence,
  hasTaskRecordedEvidence,
} from './postEvidence.js';

describe('hasTaskRecordedEvidence / hasRecordedEvidence', () => {
  it('returns false for empty or zero-answer math, memory, LLM, and cognitive runs', () => {
    expect(hasRecordedEvidence([])).toBe(false);
    expect(hasTaskRecordedEvidence(null)).toBe(false);
    expect(hasTaskRecordedEvidence({
      type: 'multiplication',
      score: 0,
      answeredCount: 0,
      totalCount: 2,
      questions: [
        { prompt: '6 × 7', expected: 42, answered: null, correct: false, responseMs: 0 },
        { prompt: '3 × 4', expected: 12, answered: null, correct: false, responseMs: 0 },
      ],
    })).toBe(false);
    expect(hasTaskRecordedEvidence({
      type: 'memory-fill-blank',
      score: 0,
      questions: [{
        prompt: 'The ___',
        answered: [{ index: 0, value: null, expected: 'cat', correct: false }],
        correct: false,
        responseMs: 0,
      }],
    })).toBe(false);
    expect(hasTaskRecordedEvidence({
      type: 'word-association',
      score: 0,
      responses: [{ questionIndex: 0, prompt: 'ocean', response: '   ', items: [], answers: [], responseMs: 0 }],
    })).toBe(false);
    expect(hasTaskRecordedEvidence({
      type: 'schulte-table',
      score: 0,
      answeredCount: 0,
      attemptCount: 0,
      questions: [],
    })).toBe(false);
  });

  it('distinguishes unattended go-no-go timeouts from active presses and legitimate deliberate non-press runs', () => {
    // Unattended mixed go/no-go timeout: zero presses, go omissions > 0, score = 50.
    expect(hasTaskRecordedEvidence({
      type: 'go-no-go',
      score: 50,
      answeredCount: 0,
      hits: 0,
      omissions: 2,
      falseAlarms: 0,
      correctRejections: 1,
      questions: [
        { index: 0, expected: 'go', answered: null, correct: false, attempted: true, noGo: false, responseMs: 1400 },
        { index: 1, expected: 'withhold', answered: null, correct: true, attempted: true, noGo: true, responseMs: 1400 },
        { index: 2, expected: 'go', answered: null, correct: false, attempted: true, noGo: false, responseMs: 1400 },
      ],
    })).toBe(false);

    // Legitimate deliberate non-press: every attempted trial was a no-go lure (zero go omissions).
    expect(hasTaskRecordedEvidence({
      type: 'go-no-go',
      score: 75,
      answeredCount: 0,
      hits: 0,
      omissions: 0,
      falseAlarms: 0,
      correctRejections: 2,
      questions: [
        { index: 0, expected: 'withhold', answered: null, correct: true, attempted: true, noGo: true, responseMs: 1400 },
        { index: 1, expected: 'withhold', answered: null, correct: true, attempted: true, noGo: true, responseMs: 1400 },
      ],
    })).toBe(true);

    // Active press (hit or false alarm) counts as recorded evidence.
    expect(hasTaskRecordedEvidence({
      type: 'go-no-go',
      score: 50,
      answeredCount: 1,
      hits: 0,
      omissions: 1,
      falseAlarms: 1,
      correctRejections: 0,
      questions: [
        { index: 0, expected: 'withhold', answered: 'go', correct: false, attempted: true, noGo: true, responseMs: 320 },
        { index: 1, expected: 'go', answered: null, correct: false, attempted: true, noGo: false, responseMs: 1400 },
      ],
    })).toBe(true);
  });

  it('distinguishes unattended n-back timeouts (despite answeredCount > 0) from presses and all-no-match runs', () => {
    // scoreNBack sets answeredCount = recomputed.length even with zero presses.
    expect(hasTaskRecordedEvidence({
      type: 'n-back',
      score: 50,
      answeredCount: 3,
      hits: 0,
      misses: 1,
      falseAlarms: 0,
      correctRejections: 2,
      questions: [
        { index: 2, expected: 'no-match', answered: null, correct: true, responseMs: 0 },
        { index: 3, expected: 'match', answered: null, correct: false, responseMs: 0 },
        { index: 4, expected: 'no-match', answered: null, correct: true, responseMs: 0 },
      ],
    })).toBe(false);

    // All-no-match deliberate non-press run (zero missed targets).
    expect(hasTaskRecordedEvidence({
      type: 'n-back',
      score: 75,
      answeredCount: 2,
      hits: 0,
      misses: 0,
      falseAlarms: 0,
      correctRejections: 2,
      questions: [
        { index: 2, expected: 'no-match', answered: null, correct: true, responseMs: 0 },
        { index: 3, expected: 'no-match', answered: null, correct: true, responseMs: 0 },
      ],
    })).toBe(true);

    // Active match press counts as recorded evidence.
    expect(hasTaskRecordedEvidence({
      type: 'n-back',
      score: 100,
      answeredCount: 2,
      hits: 1,
      misses: 0,
      falseAlarms: 0,
      correctRejections: 1,
      questions: [
        { index: 2, expected: 'match', answered: 'match', correct: true, responseMs: 450 },
        { index: 3, expected: 'no-match', answered: null, correct: true, responseMs: 0 },
      ],
    })).toBe(true);
  });
});

describe('hasPostRecordEvidence', () => {
  it('preserves historical/minimal records without per-item detail while rejecting lapsed and zero-evidence runs', () => {
    expect(hasPostRecordEvidence({ id: 'legacy', date: '2026-07-09', score: 82 })).toBe(true);
    expect(hasPostRecordEvidence({ id: 'legacy-zero-score', date: '2026-07-09', score: 0 })).toBe(true);
    expect(hasPostRecordEvidence({ id: 'legacy-empty-tasks', date: '2026-07-09', score: 84, tasks: [] })).toBe(true);
    expect(hasPostRecordEvidence({
      id: 'legacy-compact-task',
      date: '2026-07-09',
      tasks: [{ module: 'mental-math', type: 'applied-numeracy', accuracy: 0.9, completion: 1, questions: [] }],
    })).toBe(true);
    expect(hasPostRecordEvidence({ id: 'legacy-tasks', date: '2026-07-09', tasks: [{ type: 'n-back' }] })).toBe(true);
    expect(hasPostRecordEvidence({ id: 'lapsed', date: '2026-07-10', status: 'lapsed', score: 80 })).toBe(false);
    expect(hasPostRecordEvidence({
      id: 'zero-on-time',
      date: '2026-07-10',
      score: 0,
      tasks: [{
        type: 'multiplication',
        score: 0,
        answeredCount: 0,
        questions: [{ prompt: '6 × 7', expected: 42, answered: null, correct: false, responseMs: 0 }],
      }],
    })).toBe(false);
    expect(hasPostRecordEvidence({
      id: 'zero-training-run',
      attempts: [{
        drillType: 'multiplication',
        answeredCount: 0,
        questions: [{ prompt: '6 × 7', expected: 42, answered: null, correct: false, responseMs: 0 }],
      }],
    })).toBe(false);
  });

  it('honors persisted activityEvidence marker on new records while preserving legacy fallback only when absent', () => {
    // Explicit persisted marker overrides compact-legacy heuristics (except lapsed always returns false).
    expect(hasPostRecordEvidence({
      id: 'new-empty-memory',
      date: '2026-07-10',
      score: 0,
      activityEvidence: false,
      tasks: [{ module: 'memory', type: 'memory-fill-blank', questions: [], responses: [], score: 0, totalMs: 60000 }],
    })).toBe(false);
    expect(hasPostRecordEvidence({
      id: 'new-evidenced-scrubbed',
      date: '2026-07-10',
      score: 0,
      activityEvidence: true,
      tasks: [{ module: 'memory', type: 'memory-fill-blank', questions: [], score: 0 }],
    })).toBe(true);
    expect(hasPostRecordEvidence({
      id: 'lapsed-beats-marker',
      date: '2026-07-10',
      status: 'lapsed',
      activityEvidence: true,
    })).toBe(false);

    // Strict creation predicate never falls back to compact-legacy assumptions.
    expect(hasStrictPostRecordEvidence({
      tasks: [{ module: 'memory', type: 'memory-fill-blank', questions: [], responses: [], score: 0, totalMs: 60000 }],
    })).toBe(false);
    expect(hasStrictPostRecordEvidence({
      tasks: [{ module: 'llm-drills', type: 'word-association', questions: [], responses: [], score: 0, totalMs: 60000 }],
    })).toBe(false);
    expect(hasStrictPostRecordEvidence({ tasks: [] })).toBe(false);
    expect(hasStrictPostRecordEvidence({ attempts: [] })).toBe(false);
    expect(hasStrictPostRecordEvidence({
      module: 'memory',
      drillType: 'memory-fill-blank',
      questionCount: 0,
      correctCount: 0,
      questions: [],
      score: null,
      totalMs: 60000,
    })).toBe(false);
    expect(hasStrictPostRecordEvidence({
      tasks: [{
        module: 'memory',
        type: 'memory-fill-blank',
        questions: [{ prompt: 'The ___', answered: [{ index: 0, value: 'cat', expected: 'cat', correct: true }], correct: true, responseMs: 1200 }],
        responses: [],
        score: 100,
        totalMs: 1200,
      }],
    })).toBe(true);

    // Compact standalone Morse copy/send wrong-answer submissions have real participation evidence
    // even when accuracy is 0% (correctCount === 0, score === 0).
    expect(hasStrictPostRecordEvidence({
      module: 'morse',
      drillType: 'morse-copy',
      questionCount: 1,
      correctCount: 0,
      score: 0,
      completion: 1,
      totalMs: 1000,
    })).toBe(true);
    expect(hasStrictPostRecordEvidence({
      module: 'morse',
      drillType: 'morse-send',
      questionCount: 1,
      correctCount: 0,
      score: 0,
      completion: 1,
      totalMs: 1000,
    })).toBe(true);
    // Explicit empty questions[] or completion:0 still indicate zero evidence.
    expect(hasStrictPostRecordEvidence({
      module: 'morse',
      drillType: 'morse-copy',
      questionCount: 1,
      correctCount: 0,
      score: 0,
      completion: 0,
      totalMs: 1000,
    })).toBe(false);
    expect(hasStrictPostRecordEvidence({
      module: 'memory',
      drillType: 'memory-fill-blank',
      questionCount: 1,
      correctCount: 0,
      questions: [],
      score: 0,
      totalMs: 60000,
    })).toBe(false);
  });
});
