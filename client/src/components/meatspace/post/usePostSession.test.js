import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('../../../services/apiMeatspace.js', () => ({
  generatePostDrill: vi.fn(),
  submitPostSession: vi.fn(),
  scorePostLlmDrill: vi.fn(),
  submitTrainingRun: vi.fn(),
}));
vi.mock('../../ui/Toast');

import {
  generatePostDrill,
  submitPostSession,
  scorePostLlmDrill,
  submitTrainingRun,
} from '../../../services/apiMeatspace.js';
import { usePostSession, hasRecordedEvidence } from './usePostSession';
import { __resetRenderPracticeOfferCache, readCachedPostStatus } from '../../../lib/postCompletionCache.js';
import { isMemoryDrillSelfPaced, scoreMemoryDrill } from '../../../../../server/lib/post/postMemoryText.js';

beforeEach(() => {
  localStorage.clear();
  __resetRenderPracticeOfferCache();
});

describe('usePostSession — Applied Numeracy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('restores a seeded unit drill and keeps equivalent-unit feedback correct', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'applied-numeracy',
      config: { seed: 4443, difficulty: 2, family: 'unit' },
      questions: [{
        prompt: 'Convert 1500 m to km.', expected: 1.5, answerDisplay: '1.5 km', unit: 'km',
        unitOptions: { m: 1, km: 1000 }, unitAliases: { kilometer: 'km', kilometers: 'km' },
        method: 'Divide meters by 1000 to get kilometers.',
      }],
    });

    const first = renderHook(() => usePostSession());
    await act(async () => {
      await first.result.current.startSession({ drills: [{ type: 'applied-numeracy', config: {}, timeLimitSec: 60 }] });
    });
    first.unmount();

    const second = renderHook(() => usePostSession());
    expect(second.result.current.currentDrill?.config.seed).toBe(4443);
    act(() => { second.result.current.submitAnswer('1500 m'); });

    const task = second.result.current.drillResults[0];
    expect(task.config).toMatchObject({ seed: 4443, difficulty: 2, family: 'unit' });
    expect(task.questions[0]).toMatchObject({ correct: true, expected: '1.5 km', method: 'Divide meters by 1000 to get kilometers.' });
  });

  it('records unanswered applied-numeracy questions when the timer expires', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'applied-numeracy', config: { seed: 44, difficulty: 1 },
      questions: [
        { prompt: 'Convert 2 km to m.', expected: 2000, answerDisplay: '2000 m' },
        { prompt: 'Convert 3 l to ml.', expected: 3000, answerDisplay: '3000 ml' },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'applied-numeracy', config: {}, timeLimitSec: 60 }] });
    });
    act(() => { result.current.timeExpired(); });

    expect(result.current.drillResults[0].questions).toEqual(expect.arrayContaining([
      expect.objectContaining({ answered: null, correct: false, expected: '2000 m' }),
      expect.objectContaining({ answered: null, correct: false, expected: '3000 ml' }),
    ]));
  });
});

// Covers issue #2010: a memory drill completed inside a POST session must
// carry its memoryItemId through to the submitted task (so the server can
// advance that item's spaced-repetition schedule) and use the `memory`
// module — not the `mental-math` module every drill result used to be
// tagged with regardless of type.

describe('usePostSession — memory drill task shape', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('carries memoryItemId and module="memory" through to the drill result for a memory-sequence drill', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'song-1',
      memoryItemTitle: 'Test Song',
      config: {},
      questions: [
        { prompt: 'line one', promptLabel: 'What comes next?', expected: 'line two', chunkId: null },
      ],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: {}, timeLimitSec: 60 }] });
    });

    act(() => {
      result.current.submitAnswer('line two');
    });

    expect(result.current.drillResults).toHaveLength(1);
    const task = result.current.drillResults[0];
    expect(task.type).toBe('memory-sequence');
    expect(task.module).toBe('memory');
    expect(task.memoryItemId).toBe('song-1');
  });

  it('does not attach memoryItemId to a math drill result, and keeps module="mental-math"', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain',
      config: { startValue: 2, steps: 1 },
      questions: [{ prompt: '2 x 2', expected: 4 }],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });

    act(() => {
      result.current.submitAnswer('4');
    });

    expect(result.current.drillResults).toHaveLength(1);
    const task = result.current.drillResults[0];
    expect(task.type).toBe('doubling-chain');
    expect(task.module).toBe('mental-math');
    expect(task.memoryItemId).toBeUndefined();
  });

  it('omits memoryItemId on a memory drill result when the generated drill carried none', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-element-flash',
      // No memoryItemId — shouldn't happen for a real generateMemoryDrill()
      // response, but the hook must not synthesize one.
      config: {},
      questions: [{ prompt: 'H', promptLabel: 'Element name?', expected: 'Hydrogen', element: 'H' }],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-element-flash', config: {}, timeLimitSec: 60 }] });
    });

    act(() => {
      result.current.submitAnswer('Hydrogen');
    });

    const task = result.current.drillResults[0];
    expect(task.module).toBe('memory');
    expect(task.memoryItemId).toBeUndefined();
  });

  it('passes memoryItemId through saveSession into the submitted payload', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'song-1',
      config: {},
      questions: [{ prompt: 'line one', expected: 'line two', chunkId: null }],
    });
    submitPostSession.mockResolvedValue({ id: 'session-1', score: 100 });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('line two');
    });
    await act(async () => {
      await result.current.saveSession({});
    });

    expect(submitPostSession).toHaveBeenCalledTimes(1);
    const payload = submitPostSession.mock.calls[0][0];
    expect(payload.tasks).toHaveLength(1);
    expect(payload.tasks[0].memoryItemId).toBe('song-1');
  });
});

// Covers issue #2016: a memory-sequence/memory-element-flash question's
// chunkId/element must survive into the submitted answer so the server can
// merge chunk/element mastery (mergeMasteryFromSession), not just advance the
// SR schedule. Deferred out of #2010 because the answer-building in
// submitAnswer used to strip the question down to a fixed field set.

describe('usePostSession — memory drill chunk/element attribution (#2016)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preserves chunkId onto the answer for a memory-sequence question', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'song-1',
      config: {},
      questions: [
        { prompt: 'line one', promptLabel: 'What comes next?', expected: 'line two', chunkId: 'verse-1' },
      ],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('line two');
    });

    const task = result.current.drillResults[0];
    expect(task.questions[0].chunkId).toBe('verse-1');
    expect(task.questions[0].element).toBeUndefined();
  });

  it('preserves element onto the answer for a memory-element-flash question', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-element-flash',
      memoryItemId: 'elements-song',
      config: {},
      questions: [{ prompt: 'H', promptLabel: 'Element name?', expected: 'Hydrogen', element: 'H' }],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-element-flash', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('Hydrogen');
    });

    const task = result.current.drillResults[0];
    expect(task.questions[0].element).toBe('H');
    expect(task.questions[0].chunkId).toBeUndefined();
  });

  it('does not attach chunkId/element to a math drill answer', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain',
      config: { startValue: 2, steps: 1 },
      questions: [{ prompt: '2 x 2', expected: 4 }],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('4');
    });

    const task = result.current.drillResults[0];
    expect(task.questions[0].chunkId).toBeUndefined();
    expect(task.questions[0].element).toBeUndefined();
  });

  it('omits chunkId when a question carries a null chunkId (no matching chunk found)', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'song-1',
      config: {},
      questions: [{ prompt: 'line one', expected: 'line two', chunkId: null }],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('line two');
    });

    const task = result.current.drillResults[0];
    expect(task.questions[0]).not.toHaveProperty('chunkId');
  });

  it('preserves chunkId on a timed-out (skipped) question via timeExpired', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'song-1',
      config: {},
      questions: [
        { prompt: 'line one', expected: 'line two', chunkId: 'verse-1' },
        { prompt: 'line two', expected: 'line three', chunkId: 'verse-1' },
      ],
    });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: {}, timeLimitSec: 60 }] });
    });
    // Time expires before any answer is submitted — both questions become
    // unanswered/incorrect but should still carry chunkId for mastery merge.
    act(() => {
      result.current.timeExpired();
    });

    const task = result.current.drillResults[0];
    expect(task.questions).toHaveLength(2);
    expect(task.questions[0].chunkId).toBe('verse-1');
    expect(task.questions[1].chunkId).toBe('verse-1');
    expect(task.questions[0].correct).toBe(false);
  });
});

// Covers issue #2116: generateFillBlank questions carry acceptable answers as
// `answers[]` OBJECTS ({ index, word, element }), not scalar strings.
// submitAnswer's fill-blank branch used to compare via `String(a)` on each
// object, which always stringifies to "[object Object]" — so a fill-blank
// answer could never be marked correct no matter what the user typed. It must
// now compare against each acceptable answer's `.word`.
describe('usePostSession — memory-fill-blank scoring (issue #2099/#2116)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function fillBlankDrill(answers) {
    return {
      type: 'memory-fill-blank',
      memoryItemId: 'song-1',
      config: {},
      questions: [{
        prompt: 'The ____ fox',
        fullText: 'The quick fox',
        expected: answers[0]?.word ?? null,
        answers,
        chunkId: 'verse-1',
      }],
    };
  }

  it('marks a single-blank answer correct and preserves its index', async () => {
    generatePostDrill.mockResolvedValue(
      fillBlankDrill([{ index: 1, word: 'quick', element: null }])
    );

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-fill-blank', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('quick');
    });

    const task = result.current.drillResults[0];
    expect(task.questions[0].correct).toBe(true);
    expect(task.questions[0].answered).toEqual([
      { index: 1, value: 'quick', expected: 'quick', correct: true },
    ]);
    expect(task.module).toBe('memory');
    expect(task.memoryItemId).toBe('song-1');
  });

  it('scores every generated blank instead of treating one matching word as full credit', async () => {
    generatePostDrill.mockResolvedValue(
      fillBlankDrill([
        { index: 1, word: 'quick', element: null },
        { index: 2, word: 'fox', element: null },
      ])
    );

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-fill-blank', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer([{ index: 2, value: '  FOX  ' }]);
    });

    const question = result.current.drillResults[0].questions[0];
    expect(question.correct).toBe(false);
    expect(question.answered).toEqual([
      { index: 1, value: null, expected: 'quick', correct: false },
      { index: 2, value: 'FOX', expected: 'fox', correct: true },
    ]);
  });

  it('marks a fill-blank answer incorrect when it matches none of the acceptable words', async () => {
    generatePostDrill.mockResolvedValue(
      fillBlankDrill([{ index: 1, word: 'quick', element: null }])
    );

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-fill-blank', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('slow');
    });

    expect(result.current.drillResults[0].questions[0].correct).toBe(false);
  });

  // Element attribution follows the indexed blank, while the question remains
  // partial until every generated answer is supplied.
  it('attributes indexed answer elements independently', async () => {
    generatePostDrill.mockResolvedValue(
      fillBlankDrill([
        { index: 1, word: 'hydrogen', element: 'H' },
        { index: 3, word: 'fox', element: null },
      ])
    );

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-fill-blank', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer([{ index: 1, value: 'hydrogen' }]);
    });

    const q = result.current.drillResults[0].questions[0];
    expect(q.correct).toBe(false);
    expect(q.element).toBeUndefined();
    expect(q.answered[0]).toMatchObject({ index: 1, value: 'hydrogen', expected: 'hydrogen', correct: true, element: 'H' });
    expect(q.answered[1]).toMatchObject({ index: 3, value: null, expected: 'fox', correct: false });
  });

  it('omits element on an incorrect match — which blank was intended is ambiguous', async () => {
    generatePostDrill.mockResolvedValue(
      fillBlankDrill([{ index: 1, word: 'hydrogen', element: 'H' }])
    );

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-fill-blank', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('nope');
    });

    const q = result.current.drillResults[0].questions[0];
    expect(q.correct).toBe(false);
    expect(q).not.toHaveProperty('element');
    expect(q.answered).toEqual([{ index: 1, value: 'nope', expected: 'hydrogen', correct: false }]);
  });

  it('omits element when the matched answer has none (a plain-word blank)', async () => {
    generatePostDrill.mockResolvedValue(
      fillBlankDrill([{ index: 1, word: 'quick', element: null }])
    );

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-fill-blank', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('quick');
    });

    const q = result.current.drillResults[0].questions[0];
    expect(q.correct).toBe(true);
    expect(q).not.toHaveProperty('element');
    expect(q.answered[0]).toEqual({ index: 1, value: 'quick', expected: 'quick', correct: true });
    // chunkId still comes through via memoryAttribution(q) regardless.
    expect(q.chunkId).toBe('verse-1');
  });
});

// Regression (codex review of issue #2099): saveSession's returned session
// score (now module-weighted server-side, see meatspacePost.js
// computeSessionScore) must replace the pre-save local estimate
// (computeSessionScoreFromResults — a plain per-domain average that never
// reads config.scoring.weights), or the results screen keeps showing the
// stale unweighted estimate even after the weighted score was toasted/saved.
describe('usePostSession — sessionScore syncs to the server score on save (issue #2099)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('replaces the local pre-save score estimate with the server-computed session.score', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain',
      config: { startValue: 2, steps: 1 },
      questions: [{ prompt: '2 x 2', expected: 4 }],
    });
    // Server's weighted score (e.g. a de-emphasized module) diverges from
    // whatever the client's local per-domain estimate computed pre-save.
    submitPostSession.mockResolvedValue({ id: 'session-1', score: 37 });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });
    act(() => {
      result.current.submitAnswer('4');
    });

    expect(result.current.sessionScore).not.toBe(37); // the local estimate, pre-save

    await act(async () => {
      await result.current.saveSession({});
    });

    expect(result.current.sessionScore).toBe(37);
  });
});

describe('usePostSession — LLM training-log correctCount (issue #2097)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Regression: completeLlmDrill stores the scored responses under
  // `responses` (with an `llmScore` field), never under `questions` (with a
  // boolean `correct`) — but saveSession's training-mode branch used to read
  // `r.questions?.filter(q => q.correct)`, which is always undefined for an
  // LLM drill. Every LLM training entry (including wordplay) therefore
  // silently logged correctCount=0 no matter how well the user actually did.
  it('derives correctCount from the scored llmScore, not from the always-undefined r.questions', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'compound-chain', config: {}, challenges: [{ rootWord: 'fire' }],
    });
    scorePostLlmDrill.mockResolvedValue({
      score: 90,
      questions: [{ questionIndex: 0, items: ['firehouse'], llmScore: 90 }],
      evaluation: { overallScore: 90, scores: [{ score: 90 }] },
    });
    submitTrainingRun.mockResolvedValue({ id: 'training-run' });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'compound-chain', config: {}, timeLimitSec: 120 }], training: true });
    });

    await act(async () => {
      await result.current.completeLlmDrill({
        module: 'llm-drills',
        type: 'compound-chain',
        config: {},
        drillData: {},
        responses: [{ questionIndex: 0, items: ['firehouse'], responseMs: 500 }],
        totalMs: 5000,
      });
    });

    await act(async () => {
      await result.current.saveSession({});
    });

    expect(submitTrainingRun.mock.calls[0][0].attempts[0]).toEqual(expect.objectContaining({
      module: 'llm-drills',
      drillType: 'compound-chain',
      questionCount: 1,
      correctCount: 1,
      latencyMs: 5000,
      inputMode: 'text',
      scorerProvenance: 'server-llm',
    }));
  });

  it('reuses immediate training scores instead of calling the scorer again at completion', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'compound-chain', config: {}, challenges: [{ rootWord: 'fire' }],
    });
    const evaluation = {
      overallScore: 90,
      scores: [{ score: 90, feedback: 'Validated' }],
      summary: 'Validated',
      provenance: {
        generator: { schemaVersion: '1', promptVersion: '1', providerId: 'provider-a', model: 'model-a' },
        scorer: { kind: 'hybrid', rubricVersion: '1', providerId: 'provider-a', model: 'model-a' },
      },
    };

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'compound-chain', config: {}, timeLimitSec: 120 }], training: true });
    });
    await act(async () => {
      await result.current.completeLlmDrill({
        module: 'llm-drills',
        type: 'compound-chain',
        config: {},
        drillData: {},
        score: 90,
        evaluation,
        responses: [{ questionIndex: 0, items: ['firehouse'], responseMs: 500, llmScore: 90, llmFeedback: 'Validated' }],
        totalMs: 5000,
      });
    });

    expect(scorePostLlmDrill).not.toHaveBeenCalled();
    expect(result.current.drillResults[0]).toMatchObject({ score: 90, evaluation });
  });

  it('scores a non-training response set in one completion batch', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'word-association', config: {}, questions: [{ prompt: 'ocean' }, { prompt: 'forest' }],
    });
    scorePostLlmDrill.mockResolvedValue({
      score: 75,
      questions: [
        { questionIndex: 0, response: 'wave', llmScore: 80 },
        { questionIndex: 1, response: 'trees', llmScore: 70 },
      ],
      evaluation: { overallScore: 75, scores: [{ score: 80 }, { score: 70 }] },
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'word-association', config: {}, timeLimitSec: 120 }], training: false });
    });
    await act(async () => {
      await result.current.completeLlmDrill({
        module: 'llm-drills', type: 'word-association', drillData: result.current.currentDrill,
        responses: [
          { questionIndex: 0, response: 'wave', responseMs: 500 },
          { questionIndex: 1, response: 'trees', responseMs: 500 },
        ],
        totalMs: 1000,
      });
    });

    expect(scorePostLlmDrill).toHaveBeenCalledTimes(1);
    expect(scorePostLlmDrill.mock.calls[0][2]).toHaveLength(2);
  });

  it('logs correctCount=0 when the llmScore is below the correct threshold', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'bridge-word', config: {}, puzzles: [{ clues: ['a', 'b'] }],
    });
    scorePostLlmDrill.mockResolvedValue({
      score: 20,
      questions: [{ questionIndex: 0, response: 'wrong', llmScore: 20 }],
      evaluation: { overallScore: 20, scores: [{ score: 20 }] },
    });
    submitTrainingRun.mockResolvedValue({ id: 'training-run' });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'bridge-word', config: {}, timeLimitSec: 120 }], training: true });
    });

    await act(async () => {
      await result.current.completeLlmDrill({
        module: 'llm-drills',
        type: 'bridge-word',
        config: {},
        drillData: {},
        responses: [{ questionIndex: 0, response: 'wrong', responseMs: 500 }],
        totalMs: 4000,
      });
    });

    await act(async () => {
      await result.current.saveSession({});
    });

    expect(submitTrainingRun.mock.calls[0][0].attempts[0]).toEqual(expect.objectContaining({
      drillType: 'bridge-word', questionCount: 1, correctCount: 0,
    }));
  });
});

describe('usePostSession — atomic training-run save (#4441)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('keeps a failed save retryable and reuses the same run and attempt ids', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain', config: { steps: 1 },
      questions: [{ prompt: '2 x 2', expected: 4 }],
    });
    submitTrainingRun
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ id: 'saved-training-run', attemptCount: 1 });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }], training: true });
    });
    act(() => { result.current.submitAnswer('4'); });
    act(() => { result.current.acknowledgeAnswer(); });

    let first;
    await act(async () => { first = await result.current.saveSession({}); });
    expect(first).toBeNull();
    expect(result.current.state).toBe('complete');
    const firstPayload = submitTrainingRun.mock.calls[0][0];
    expect(firstPayload.attempts[0].inputMode).toBe('numeric');

    await act(async () => { await result.current.saveSession({}); });
    expect(result.current.state).toBe('saved');
    const retryPayload = submitTrainingRun.mock.calls[1][0];
    expect(retryPayload.id).toBe(firstPayload.id);
    expect(retryPayload.attempts.map((attempt) => attempt.id))
      .toEqual(firstPayload.attempts.map((attempt) => attempt.id));
  });

  it('sends deterministic drill data and executive metrics for server-authoritative training rescoring', async () => {
    const drillData = {
      type: 'flanker',
      config: { seed: 'client-flanker', responseDeadlineMs: 1500 },
      trials: [{ target: 'right', flanker: 'left', congruent: false }],
    };
    generatePostDrill.mockResolvedValue(drillData);
    submitTrainingRun.mockResolvedValue({ id: 'training-run', attemptCount: 1 });
    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'flanker', config: {} }], training: true });
    });
    act(() => {
      result.current.completeCognitiveDrill({
        module: 'cognitive',
        type: 'flanker',
        config: drillData.config,
        drillData,
        questions: [{ index: 0, answered: 'right', correct: true, responseMs: 400, congruent: false }],
        score: 100,
        accuracy: 1,
        completion: 1,
        congruencyCostMs: null,
        incongruentAccuracy: 1,
        omissions: 0,
        commissionErrors: 0,
        latencyDistributionMs: [400],
        totalMs: 400,
      });
    });
    await act(async () => { await result.current.saveSession({}); });

    expect(submitTrainingRun.mock.calls[0][0].attempts[0]).toEqual(expect.objectContaining({
      drillType: 'flanker',
      drillData,
      accuracy: 1,
      congruencyCostMs: null,
      incongruentAccuracy: 1,
      omissions: 0,
      commissionErrors: 0,
      latencyDistributionMs: [400],
      scorerProvenance: 'client-deterministic',
    }));
  });
});

describe('usePostSession — LLM training-log per-question breakdown (issue #2114)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Follow-up to #2097: the standalone Wordplay tab already threads a
  // per-question breakdown through submitTrainingEntry (WordplayTrainer.jsx).
  // The in-session runner completes the same four drill types through
  // completeLlmDrill/saveSession here, and must populate the same field so a
  // completed in-session wordplay round isn't missing the breakdown.
  it('threads a per-question breakdown for a completed in-session wordplay drill', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'compound-chain', config: {}, challenges: [{ rootWord: 'fire' }],
    });
    scorePostLlmDrill.mockResolvedValue({
      score: 90,
      questions: [{ questionIndex: 0, prompt: 'fire', items: ['firehouse'], responseMs: 500, llmScore: 90, llmFeedback: 'Nice!' }],
      evaluation: { overallScore: 90, scores: [{ score: 90, feedback: 'Nice!' }] },
    });
    submitTrainingRun.mockResolvedValue({ id: 'training-run' });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'compound-chain', config: {}, timeLimitSec: 120 }], training: true });
    });

    await act(async () => {
      await result.current.completeLlmDrill({
        module: 'llm-drills',
        type: 'compound-chain',
        config: {},
        drillData: {},
        responses: [{ questionIndex: 0, prompt: 'fire', items: ['firehouse'], responseMs: 500 }],
        totalMs: 5000,
      });
    });

    await act(async () => {
      await result.current.saveSession({});
    });

    expect(submitTrainingRun.mock.calls[0][0].attempts[0]).toEqual(expect.objectContaining({
      drillType: 'compound-chain',
      questions: [expect.objectContaining({
        prompt: 'fire', items: ['firehouse'], score: 90, feedback: 'Nice!', correct: true,
      })],
    }));
  });

  // Non-wordplay LLM drill types (word-association, story-recall, etc.) have
  // no dashboard use case yet and their `r.responses` shape isn't guaranteed
  // to carry a renderable prompt — scope the breakdown to WORDPLAY_LLM_DRILL_TYPES
  // only, same as the standalone tab.
  it('omits the questions field for a non-wordplay LLM drill type', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'word-association', config: {}, prompts: ['x'],
    });
    scorePostLlmDrill.mockResolvedValue({
      score: 80,
      questions: [{ questionIndex: 0, response: 'y', llmScore: 80 }],
      evaluation: { overallScore: 80, scores: [{ score: 80 }] },
    });
    submitTrainingRun.mockResolvedValue({ id: 'training-run' });

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'word-association', config: {}, timeLimitSec: 120 }], training: true });
    });

    await act(async () => {
      await result.current.completeLlmDrill({
        module: 'llm-drills',
        type: 'word-association',
        config: {},
        drillData: {},
        responses: [{ questionIndex: 0, response: 'y', responseMs: 500 }],
        totalMs: 3000,
      });
    });

    await act(async () => {
      await result.current.saveSession({});
    });

    const entry = submitTrainingRun.mock.calls[0][0].attempts[0];
    expect(entry).not.toHaveProperty('questions');
  });
});

describe('usePostSession — refresh-safe run + idempotent submit (issue #2098)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Unstub FIRST: one case below replaces localStorage with a throwing stub,
    // and a failure there would otherwise leave it installed for every test after.
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('generates a client run id and submits it as the session id (idempotent upsert key)', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain', config: { startValue: 2, steps: 1 }, questions: [{ prompt: '2 x 2', expected: 4 }],
    });
    submitPostSession.mockResolvedValue({ id: 'srv', score: 100 });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });
    const runId = result.current.runId;
    expect(runId).toMatch(/^[0-9a-f-]{36}$/i);

    act(() => { result.current.submitAnswer('4'); });
    await act(async () => { await result.current.saveSession({}); });

    const payload = submitPostSession.mock.calls[0][0];
    expect(payload.id).toBe(runId); // same id the run started with → retry-safe
  });

  it('persists the in-progress run to localStorage with savedAt and restores it on a fresh mount (refresh/reopen)', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain', config: { startValue: 2, steps: 3 },
      questions: [
        { prompt: '2 x 2', expected: 4 },
        { prompt: '4 x 2', expected: 8 },
        { prompt: '8 x 2', expected: 16 },
      ],
    });

    const first = renderHook(() => usePostSession());
    await act(async () => {
      await first.result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });
    act(() => { first.result.current.submitAnswer('4'); }); // answer q1, mid-drill
    const runId = first.result.current.runId;
    expect(first.result.current.state).toBe('drilling');
    const savedSnap = JSON.parse(localStorage.getItem('post.activeRun'));
    expect(typeof savedSnap.savedAt).toBe('number');

    // Simulate reopening in a new tab: a brand-new hook instance reads localStorage.
    first.unmount();
    const second = renderHook(() => usePostSession());
    expect(second.result.current.runId).toBe(runId);
    expect(second.result.current.state).toBe('drilling');
    expect(second.result.current.currentDrill?.questions).toHaveLength(3);
    expect(second.result.current.answers).toHaveLength(1); // the mid-drill answer survived
  });

  it('ignores and clears localStorage snapshots older than 24 hours', () => {
    const expiredAt = Date.now() - (24 * 60 * 60 * 1000) - 1000;
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: '44444444-4444-4444-8444-444444444444',
      state: 'drilling',
      drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }],
      currentDrillIndex: 0,
      currentDrill: { type: 'doubling-chain', questions: [{ prompt: '2 x 2', expected: 4 }], timeLimitSec: 60 },
      currentQuestionIndex: 0,
      answers: [],
      drillResults: [],
      savedAt: expiredAt,
    }));

    const { result } = renderHook(() => usePostSession());
    expect(result.current.state).toBe('idle');
    expect(result.current.runId).toBeNull();
    expect(localStorage.getItem('post.activeRun')).toBeNull();
  });

  it('keeps completed results in the snapshot during next-drill generation (does not drop the run on refresh)', async () => {
    generatePostDrill
      .mockResolvedValueOnce({ type: 'doubling-chain', config: {}, questions: [{ prompt: '2 x 2', expected: 4 }] })
      .mockImplementationOnce(() => new Promise(() => {})); // drill 2 generation hangs (mid-refresh)

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [
        { type: 'doubling-chain', config: {}, timeLimitSec: 60 },
        { type: 'doubling-chain', config: {}, timeLimitSec: 60 },
      ] });
    });
    act(() => { result.current.submitAnswer('4'); }); // finish drill 1 → between-drills
    expect(result.current.state).toBe('between-drills');

    act(() => { result.current.nextDrill(); }); // drill 2 generation starts and hangs → loading
    expect(result.current.state).toBe('loading');

    // The 'loading' state must NOT have overwritten the stable between-drills
    // snapshot — drill 1's completed result must survive a refresh here.
    const snap = JSON.parse(localStorage.getItem('post.activeRun'));
    expect(snap.state).toBe('between-drills');
    expect(snap.drillResults).toHaveLength(1);
  });

  it('keeps finished drills when the next drill fails to generate, and retries the same drill', async () => {
    const q = { type: 'doubling-chain', config: {}, questions: [{ prompt: '2 x 2', expected: 4 }] };
    generatePostDrill
      .mockResolvedValueOnce(q).mockResolvedValueOnce(q)
      .mockRejectedValueOnce(new Error('provider down'))
      .mockResolvedValueOnce(q);
    submitPostSession.mockResolvedValue({ id: 'saved' });

    const { result } = renderHook(() => usePostSession());
    const cfg = { type: 'doubling-chain', config: {}, timeLimitSec: 60 };
    await act(async () => { await result.current.startSession({ drills: [cfg, cfg, cfg] }); });
    act(() => { result.current.submitAnswer('4'); });
    await act(async () => { await result.current.nextDrill(); });
    act(() => { result.current.submitAnswer('4'); });
    expect(result.current.drillResults).toHaveLength(2);

    await act(async () => { await result.current.nextDrill(); }); // drill 3 rejects
    expect(result.current.state).toBe('between-drills');
    expect(result.current.currentDrillIndex).toBe(1);
    expect(result.current.drillError).toBe('provider down');
    expect(result.current.drillResults).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem('post.activeRun')).drillResults).toHaveLength(2);

    await act(async () => { await result.current.nextDrill(); }); // retry drill 3
    expect(generatePostDrill).toHaveBeenCalledTimes(4);
    expect(result.current.drillError).toBeNull();
    act(() => { result.current.submitAnswer('4'); });
    expect(result.current.state).toBe('complete');
    await act(async () => { await result.current.saveSession(); });
    expect(result.current.drillResults).toHaveLength(3);
    expect(submitPostSession).toHaveBeenCalledTimes(1);
  });

  it('exposes the restored drill start time so the countdown resumes', async () => {
    generatePostDrill.mockResolvedValue({ type: 'doubling-chain', config: {}, questions: [{ prompt: '2 x 2', expected: 4 }] });
    const first = renderHook(() => usePostSession());
    await act(async () => { await first.result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 120 }] }); });
    const started = first.result.current.drillStartedAt;
    first.unmount();
    const second = renderHook(() => usePostSession());
    expect(second.result.current.drillStartedAt).toBe(started);
  });

  it('keeps a training run alive when localStorage.setItem throws (private mode)', async () => {
    // Safari private browsing: `localStorage` EXISTS, so the old
    // `typeof localStorage === 'undefined'` half-guard passed and the very
    // next setItem threw. That write runs in an effect on every drill-state
    // change, so the throw killed the run mid-session (#5689).
    const store = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: () => { throw new DOMException('QuotaExceededError', 'QuotaExceededError'); },
      removeItem: (k) => store.delete(k),
      // The shared afterEach clears storage before this stub is removed.
      clear: () => store.clear(),
    });
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain', config: { startValue: 2, steps: 2 },
      questions: [{ prompt: '2 x 2', expected: 4 }, { prompt: '4 x 2', expected: 8 }],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });
    act(() => { result.current.submitAnswer('4'); });
    act(() => { result.current.submitAnswer('8'); });

    // The run advanced to the end despite every snapshot write failing; only
    // refresh-resume is lost, which is exactly what an unwritable storage costs.
    expect(result.current.state).toBe('complete');
    expect(result.current.answers).toHaveLength(2);
  });

  it('restores a training run persisted mid-save for an idempotent retry', () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: '11111111-1111-4111-8111-111111111111', state: 'saving', isTraining: true,
      drills: [{ type: 'compound-chain' }], currentDrillIndex: 0, currentDrill: null,
      currentQuestionIndex: 0, answers: [],
      drillResults: [{ module: 'llm-drills', type: 'compound-chain', score: 90 }],
      sessionScore: 90, conditions: {},
    }));
    const { result } = renderHook(() => usePostSession());
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
  });

  it('preserves legacy free-text tags from a run resumed after an app upgrade (issue #4442 codex review)', async () => {
    // A snapshot written by a PRE-upgrade build still has the old free-text
    // `tags` shape and no `conditions` key at all — e.g. a mid-session
    // refresh spanning a deploy. Those values must ride through to the
    // submitted payload's legacy `tags` field, not be silently dropped.
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: '22222222-2222-4222-8222-222222222222', state: 'complete', isTraining: false,
      drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }],
      currentDrillIndex: 0, currentDrill: null, currentQuestionIndex: 0, answers: [],
      drillResults: [{ module: 'mental-math', type: 'doubling-chain', score: 80 }],
      sessionScore: 80,
      tags: { sleep: 'good', caffeine: '1 cup' },
    }));
    submitPostSession.mockResolvedValue({ id: 'session-legacy', score: 80 });

    const { result } = renderHook(() => usePostSession());
    expect(result.current.state).toBe('complete');

    await act(async () => {
      await result.current.saveSession({});
    });

    const payload = submitPostSession.mock.calls[0][0];
    expect(payload.tags).toEqual({ sleep: 'good', caffeine: '1 cup' });
    expect(payload.conditions).toEqual({});
  });

  it('does NOT resurrect legacy tags for a run resumed from a snapshot that already has conditions', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: '33333333-3333-4333-8333-333333333333', state: 'complete', isTraining: false,
      drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }],
      currentDrillIndex: 0, currentDrill: null, currentQuestionIndex: 0, answers: [],
      drillResults: [{ module: 'mental-math', type: 'doubling-chain', score: 80 }],
      sessionScore: 80,
      // Both keys present (shouldn't normally happen, but conditions being
      // set at all is the signal this is a post-upgrade snapshot) — tags
      // must not be treated as the legacy carrier here.
      tags: { sleep: 'good' },
      conditions: { sleepQuality: 'good' },
    }));
    submitPostSession.mockResolvedValue({ id: 'session-new', score: 80 });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.saveSession({});
    });

    const payload = submitPostSession.mock.calls[0][0];
    expect(payload.tags).toBeUndefined();
    expect(payload.conditions).toEqual({ sleepQuality: 'good' });
  });

  it('clears the persisted run on reset (no stale run resumes next mount)', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain', config: { startValue: 2, steps: 1 }, questions: [{ prompt: '2 x 2', expected: 4 }],
    });
    const { result, unmount } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });
    act(() => { result.current.reset(); });
    unmount();

    const next = renderHook(() => usePostSession());
    expect(next.result.current.state).toBe('idle');
    expect(next.result.current.runId).toBeNull();
  });
});

describe('usePostSession — authoritative saved drill results (#9459)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    generatePostDrill.mockResolvedValue({ type: 'stroop', config: { seed: 'example' }, trials: [] });
  });

  async function completeRun(training = false, count = 1) {
    const hook = renderHook(() => usePostSession());
    await act(async () => {
      await hook.result.current.startSession({ drills: Array.from({ length: count }, () => ({ type: 'stroop', config: {} })), training });
    });
    act(() => hook.result.current.completeCognitiveDrill({
      module: 'cognitive', type: 'stroop', config: { seed: 'example' },
      score: 100, accuracy: 1, avgResponseMs: 100, completion: 1,
      questions: [{ prompt: 'RED', answered: 'red', correct: true, responseMs: 100 }],
      totalMs: 100,
    }));
    return hook;
  }

  it('adopts the entire scored task bundle together with the saved overall score', async () => {
    const tasks = [{ type: 'stroop', module: 'cognitive', score: 80, avgResponseMs: 1500,
      questions: [{ prompt: 'RED', answered: 'blue', correct: false, responseMs: 1500 }] }];
    submitPostSession.mockResolvedValue({ id: 'example-session', score: 80, tasks });
    const { result } = await completeRun();
    await act(async () => { await result.current.saveSession({}); });
    expect(result.current.state).toBe('saved');
    expect(result.current.sessionScore).toBe(80);
    expect(result.current.drillResults).toEqual(tasks);
  });

  it('matches training acknowledgements by stable identity while retaining execution order and presentation context', async () => {
    const { result } = await completeRun(true, 2);
    await act(async () => { await result.current.nextDrill(); });
    act(() => result.current.completeCognitiveDrill({
      module: 'cognitive', type: 'stroop', config: { seed: 'second' },
      score: 100, questions: [], totalMs: 500,
    }));
    submitTrainingRun.mockImplementation(async input => ({
      id: input.id,
      attempts: input.attempts.map((attempt, index) => ({
        ...attempt, difficulty: { seed: `saved-${index}` }, score: 80 - index,
        totalMs: 1500, avgResponseMs: 1500,
        questions: [{ prompt: `Saved ${index}`, correct: false }],
        scorerProvenance: 'server-deterministic',
      })).reverse(),
    }));
    await act(async () => { await result.current.saveSession({}); });
    const submitted = submitTrainingRun.mock.calls[0][0].attempts;
    expect(result.current.drillResults.map(result => result.id)).toEqual(submitted.map(attempt => attempt.id));
    expect(result.current.drillResults[0]).toMatchObject({
      type: 'stroop', config: { seed: 'saved-0' }, score: 80, avgResponseMs: 1500,
      totalMs: 1500, questions: [{ prompt: 'Saved 0', correct: false }],
      scorerProvenance: 'server-deterministic',
    });
    expect(result.current.drillResults[1].score).toBe(79);
  });

  it.each([false, true])('applies an explicitly empty saved bundle (training=%s)', async training => {
    const submit = training ? submitTrainingRun : submitPostSession;
    submit.mockResolvedValue({ id: 'example-saved', score: 0, [training ? 'attempts' : 'tasks']: [] });
    const { result } = await completeRun(training);
    await act(async () => { await result.current.saveSession({}); });
    expect(result.current.drillResults).toEqual([]);
  });

  it.each([false, true])('keeps results retryable on rejection and intact on a minimal acknowledgement (training=%s)', async training => {
    const submit = training ? submitTrainingRun : submitPostSession;
    submit.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ id: 'example-saved', score: 80 });
    const { result } = await completeRun(training);
    const local = result.current.drillResults;
    await act(async () => { await result.current.saveSession({}); });
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toEqual(local);
    await act(async () => { await result.current.saveSession({}); });
    expect(result.current.state).toBe('saved');
    expect(result.current.drillResults).toEqual(local);
  });
});

describe('usePostSession — Learn cards', () => {
  const learnDrill = {
    type: 'learn-cards', config: { count: 2 }, selfPaced: true,
    questions: [
      { prompt: 'Prompt one', expected: 'To speak', cardId: 'card-1' },
      { prompt: 'Prompt two', expected: 'Beta', cardId: 'card-2' },
    ],
  };
  const start = async (hook, options = {}) => act(async () => {
    await hook.result.current.startSession({ drills: [{ type: 'learn-cards', config: { count: 2 } }], ...options });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    generatePostDrill.mockResolvedValue(learnDrill);
  });

  it('shows the answer after each card in a scored session and submits card ids under the learn module', async () => {
    submitPostSession.mockResolvedValue({ id: 'example', score: 50, tasks: [] });
    const hook = renderHook(() => usePostSession());
    await start(hook);
    act(() => { hook.result.current.submitAnswer('to  speak.'); });
    expect(hook.result.current.lastAnswer).toMatchObject({ correct: true, expected: 'To speak' });
    expect(hook.result.current.currentQuestionIndex).toBe(0);
    act(() => { hook.result.current.acknowledgeAnswer(); });
    act(() => { hook.result.current.skipQuestion(); });
    act(() => { hook.result.current.acknowledgeAnswer(); });
    await act(async () => { await hook.result.current.saveSession(); });

    const [task] = submitPostSession.mock.calls[0][0].tasks;
    expect(task).toMatchObject({ module: 'learn', type: 'learn-cards', score: 50 });
    expect(task.questions.map(({ cardId, answered, correct }) => ({ cardId, answered, correct }))).toEqual([
      { cardId: 'card-1', answered: 'to  speak.', correct: true },
      { cardId: 'card-2', answered: null, correct: false },
    ]);
  });

  it('accepts another right spelling and submits the swatch', async () => {
    generatePostDrill.mockResolvedValue({ ...learnDrill, questions: [{ prompt: 'Name this color', expected: 'slate gray', accept: ['slate grey'], color: '#708090', cardId: 'card-1' }] });
    submitPostSession.mockResolvedValue({ id: 'example', score: 100, tasks: [] });
    const hook = renderHook(() => usePostSession());
    await start(hook);
    act(() => { hook.result.current.submitAnswer('Slate grey'); });
    act(() => { hook.result.current.acknowledgeAnswer(); });
    await act(async () => { await hook.result.current.saveSession(); });
    expect(submitPostSession.mock.calls[0][0].tasks[0].questions).toEqual([expect.objectContaining({ correct: true, color: '#708090' })]);
  });

  it('carries extraPractice through on both training and scored Learn submissions', async () => {
    const extraDrill = { ...learnDrill, extraPractice: true, questions: [learnDrill.questions[0]] };
    generatePostDrill.mockResolvedValue(extraDrill);

    submitTrainingRun.mockResolvedValue({ id: 'train-extra', attempts: [] });
    const trainHook = renderHook(() => usePostSession());
    await start(trainHook, { training: true });
    act(() => { trainHook.result.current.submitAnswer('To speak'); });
    act(() => { trainHook.result.current.acknowledgeAnswer(); });
    await act(async () => { await trainHook.result.current.saveSession(); });
    expect(submitTrainingRun.mock.calls[0][0].attempts[0].extraPractice).toBe(true);

    submitPostSession.mockResolvedValue({ id: 'session-extra', score: 100, tasks: [] });
    const scoredHook = renderHook(() => usePostSession());
    await start(scoredHook);
    act(() => { scoredHook.result.current.submitAnswer('To speak'); });
    act(() => { scoredHook.result.current.acknowledgeAnswer(); });
    await act(async () => { await scoredHook.result.current.saveSession(); });
    expect(submitPostSession.mock.calls[0][0].tasks[0].extraPractice).toBe(true);
  });

  it('does not offer a card again when the page reloads on its answer', async () => {
    submitTrainingRun.mockResolvedValue({ id: 'example' });
    const first = renderHook(() => usePostSession());
    await start(first, { training: true });
    act(() => { first.result.current.submitAnswer('wrong'); });
    first.unmount();

    const second = renderHook(() => usePostSession());
    expect(second.result.current.lastAnswer).toMatchObject({ prompt: 'Prompt one', correct: false });
    act(() => { second.result.current.acknowledgeAnswer(); });
    act(() => { second.result.current.submitAnswer('Beta'); });
    act(() => { second.result.current.acknowledgeAnswer(); });
    await act(async () => { await second.result.current.saveSession(); });
    const [attempt] = submitTrainingRun.mock.calls[0][0].attempts;
    expect(attempt).toMatchObject({ module: 'learn', questionCount: 2, correctCount: 1, inputMode: 'text' });
    expect(attempt.questions.map(question => question.cardId)).toEqual(['card-1', 'card-2']);
  });
});

describe('usePostSession — stale composed dueOnly memory drills', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('skips a stale composed memory drill during nextDrill and advances to the following drill', async () => {
    const staleErr = Object.assign(new Error('No due memory items remain for this drill'), {
      status: 409,
      code: 'MEMORY_NO_DUE_ITEMS',
    });
    generatePostDrill
      .mockResolvedValueOnce({
        type: 'doubling-chain',
        config: { startValue: 2, steps: 1 },
        questions: [{ prompt: '2 x 2', expected: 4 }],
      })
      .mockRejectedValueOnce(staleErr)
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1 },
        questions: [{ prompt: '3 x 4', expected: 12 }],
      });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'doubling-chain', config: { steps: 1 }, timeLimitSec: 60 },
          { type: 'memory-sequence', config: { count: 3, memoryItemId: 'stale-item', dueOnly: true }, timeLimitSec: 90 },
          { type: 'multiplication', config: { count: 1 }, timeLimitSec: 60 },
        ],
      });
    });

    act(() => { result.current.submitAnswer('4'); });
    expect(result.current.state).toBe('between-drills');

    await act(async () => { await result.current.nextDrill(); });
    expect(result.current.state).toBe('drilling');
    expect(result.current.currentDrill?.type).toBe('multiplication');
    expect(result.current.drills).toHaveLength(2);
    expect(result.current.drillError).toBeNull();
  });

  it('completes cleanly when the last remaining drill is a stale composed memory drill', async () => {
    const staleErr = Object.assign(new Error('No due memory items remain for this drill'), {
      status: 409,
      code: 'MEMORY_NO_DUE_ITEMS',
    });
    generatePostDrill
      .mockResolvedValueOnce({
        type: 'doubling-chain',
        config: { startValue: 2, steps: 1 },
        questions: [{ prompt: '2 x 2', expected: 4 }],
      })
      .mockRejectedValueOnce(staleErr);

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'doubling-chain', config: { steps: 1 }, timeLimitSec: 60 },
          { type: 'memory-sequence', config: { count: 3, memoryItemId: 'stale-item', dueOnly: true }, timeLimitSec: 90 },
        ],
      });
    });

    act(() => { result.current.submitAnswer('4'); });
    await act(async () => { await result.current.nextDrill(); });
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
    expect(result.current.sessionScore).toBeGreaterThan(0);
  });

  it('skips a stale leading composed memory drill in startSession and starts the next drill', async () => {
    const staleErr = Object.assign(new Error('No due memory items remain for this drill'), {
      status: 409,
      code: 'MEMORY_NO_DUE_ITEMS',
    });
    generatePostDrill
      .mockRejectedValueOnce(staleErr)
      .mockResolvedValueOnce({
        type: 'doubling-chain',
        config: { startValue: 2, steps: 1 },
        questions: [{ prompt: '2 x 2', expected: 4 }],
      });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'memory-sequence', config: { count: 3, memoryItemId: 'stale-item', dueOnly: true }, timeLimitSec: 90 },
          { type: 'doubling-chain', config: { steps: 1 }, timeLimitSec: 60 },
        ],
      });
    });

    expect(result.current.state).toBe('drilling');
    expect(result.current.currentDrill?.type).toBe('doubling-chain');
    expect(result.current.drills).toHaveLength(1);
  });
});

describe('usePostSession — run-generation guard for deferred saves', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  const makeMathDrill = (prompt, expected) => ({
    type: 'multiplication',
    config: { count: 1 },
    questions: [{ prompt, expected }],
  });

  it.each([
    ['resolves', (resolve) => resolve({
      id: 'session-a',
      score: 99,
      tasks: [{ type: 'multiplication', module: 'mental-math', score: 99, questions: [] }],
    })],
    ['rejects', (_resolve, reject) => reject(new Error('network timeout'))],
  ])('keeps session B and its snapshot intact when session A scored save %s late', async (_outcome, settleA) => {
    generatePostDrill
      .mockResolvedValueOnce(makeMathDrill('2 × 3', 6))
      .mockResolvedValueOnce(makeMathDrill('9 × 9', 81));

    let resolveSaveA;
    let rejectSaveA;
    submitPostSession.mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveSaveA = resolve;
      rejectSaveA = reject;
    }));

    const { result } = renderHook(() => usePostSession());

    // Complete session A and start its deferred save.
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }] });
    });
    act(() => { result.current.submitAnswer('6'); });
    expect(result.current.state).toBe('complete');

    let savePromiseA;
    act(() => {
      savePromiseA = result.current.saveSession();
    });
    expect(result.current.state).toBe('saving');
    expect(submitPostSession).toHaveBeenCalledTimes(1);

    // Start session B before session A's save settles.
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }] });
    });
    const runIdB = result.current.runId;
    expect(result.current.state).toBe('drilling');
    expect(result.current.currentDrill.questions[0].prompt).toBe('9 × 9');
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });

    // Now settle session A's deferred request; session B must remain completely intact.
    await act(async () => {
      settleA(resolveSaveA, rejectSaveA);
      await savePromiseA;
    });

    expect(result.current.runId).toBe(runIdB);
    expect(result.current.state).toBe('drilling');
    expect(result.current.drillResults).toEqual([]);
    expect(result.current.savedSession).toBeNull();
    expect(result.current.currentDrill.questions[0].prompt).toBe('9 × 9');
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });
  });

  it.each([
    ['resolves', (resolve) => resolve({ id: 'training-a', attempts: [] })],
    ['rejects', (_resolve, reject) => reject(new Error('offline'))],
  ])('keeps session B and its snapshot intact when session A training save %s late', async (_outcome, settleA) => {
    generatePostDrill
      .mockResolvedValueOnce(makeMathDrill('4 × 5', 20))
      .mockResolvedValueOnce(makeMathDrill('8 × 7', 56));

    let resolveSaveA;
    let rejectSaveA;
    submitTrainingRun.mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveSaveA = resolve;
      rejectSaveA = reject;
    }));

    const { result } = renderHook(() => usePostSession());

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }], training: true });
    });
    act(() => { result.current.submitAnswer('20'); });
    act(() => { result.current.acknowledgeAnswer(); });
    expect(result.current.state).toBe('complete');

    let savePromiseA;
    act(() => {
      savePromiseA = result.current.saveSession();
    });
    expect(result.current.state).toBe('saving');

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }] });
    });
    const runIdB = result.current.runId;
    expect(result.current.state).toBe('drilling');

    await act(async () => {
      settleA(resolveSaveA, rejectSaveA);
      await savePromiseA;
    });

    expect(result.current.runId).toBe(runIdB);
    expect(result.current.state).toBe('drilling');
    expect(result.current.drillResults).toEqual([]);
    expect(result.current.savedSession).toBeNull();
    expect(result.current.isTraining).toBe(false);
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });
  });

  it('ignores reset() when called with a stale run generation', async () => {
    generatePostDrill
      .mockResolvedValueOnce(makeMathDrill('2 × 2', 4))
      .mockResolvedValueOnce(makeMathDrill('3 × 3', 9));

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }] });
    });
    const genA = result.current.runGeneration;

    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }] });
    });
    const runIdB = result.current.runId;

    act(() => { result.current.reset(genA); });

    expect(result.current.state).toBe('drilling');
    expect(result.current.runId).toBe(runIdB);
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });
  });
});

describe('usePostSession — finishEarly()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  const twoDrills = [
    { type: 'multiplication', config: {}, timeLimitSec: 60 },
    { type: 'powers', config: {}, timeLimitSec: 60 },
  ];

  it('transitions a between-drills scored run with completed drills to complete, computes score, and saves only completed drills', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: {},
      questions: [{ prompt: '6 × 7', expected: 42 }],
    });
    submitPostSession.mockResolvedValueOnce({ id: 'partial-scored', score: 95, tasks: [{ type: 'multiplication', score: 95 }] });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: twoDrills });
    });
    act(() => { result.current.submitAnswer('42'); });
    expect(result.current.state).toBe('between-drills');
    expect(result.current.drillResults).toHaveLength(1);

    let finished;
    act(() => { finished = result.current.finishEarly(); });

    expect(finished).toBe(true);
    expect(result.current.state).toBe('complete');
    expect(result.current.sessionScore).toBeGreaterThan(0);

    const snapshot = JSON.parse(localStorage.getItem('post.activeRun'));
    expect(snapshot.state).toBe('complete');
    expect(snapshot.runCompletedAt).toBeTruthy();
    expect(snapshot.drillResults).toHaveLength(1);

    await act(async () => {
      await result.current.saveSession({});
    });
    expect(submitPostSession).toHaveBeenCalledTimes(1);
    expect(submitPostSession.mock.calls[0][0].tasks).toHaveLength(1);
    expect(submitPostSession.mock.calls[0][0].tasks[0].type).toBe('multiplication');
    expect(result.current.state).toBe('saved');
  });

  it('transitions a between-drills training run to complete and submits only completed attempts', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: {},
      questions: [{ prompt: '3 × 9', expected: 27 }],
    });
    submitTrainingRun.mockResolvedValueOnce({ id: 'partial-training', attempts: [] });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: twoDrills, training: true });
    });
    act(() => { result.current.submitAnswer('27'); });
    act(() => { result.current.acknowledgeAnswer(); });
    expect(result.current.state).toBe('between-drills');

    let finished;
    act(() => { finished = result.current.finishEarly(); });
    expect(finished).toBe(true);
    expect(result.current.state).toBe('complete');

    await act(async () => {
      await result.current.saveSession({});
    });
    expect(submitTrainingRun).toHaveBeenCalledTimes(1);
    expect(submitTrainingRun.mock.calls[0][0].attempts).toHaveLength(1);
    expect(submitTrainingRun.mock.calls[0][0].completedAt).toBeTruthy();
  });

  it('is a no-op for fixed benchmark runs', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: {},
      questions: [{ prompt: '4 × 4', expected: 16 }],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: twoDrills,
        benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, scorerVersion: 'v1', formId: 'a' },
      });
    });
    act(() => { result.current.submitAnswer('16'); });
    expect(result.current.state).toBe('between-drills');

    let finished;
    act(() => { finished = result.current.finishEarly(); });
    expect(finished).toBe(false);
    expect(result.current.state).toBe('between-drills');
  });

  it('is a no-op when not in between-drills or when no drills are completed', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: {},
      questions: [{ prompt: '5 × 5', expected: 25 }],
    });

    const { result } = renderHook(() => usePostSession());
    // idle
    let finished;
    act(() => { finished = result.current.finishEarly(); });
    expect(finished).toBe(false);

    // drilling (0 answered questions)
    await act(async () => {
      await result.current.startSession({ drills: twoDrills });
    });
    act(() => { finished = result.current.finishEarly(); });
    expect(finished).toBe(false);
    expect(result.current.state).toBe('drilling');
  });

  it('pads remaining questions as unanswered when finishing drill 1 early so persisted completion reflects partial work', async () => {
    const eightQuestions = [
      { prompt: '6 x 7', expected: 42 },
      { prompt: '8 x 9', expected: 72 },
      { prompt: '5 x 5', expected: 25 },
      { prompt: '4 x 8', expected: 32 },
      { prompt: '7 x 7', expected: 49 },
      { prompt: '9 x 6', expected: 54 },
      { prompt: '3 x 9', expected: 27 },
      { prompt: '8 x 8', expected: 64 },
    ];
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 8 },
      questions: eightQuestions,
    });
    submitPostSession.mockImplementationOnce(async (body) => ({
      id: 'partial-drill-1',
      score: 28,
      tasks: body.tasks,
    }));

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: twoDrills });
    });
    act(() => { result.current.submitAnswer('42'); });
    expect(result.current.state).toBe('drilling');
    expect(result.current.answers).toHaveLength(1);

    let finished;
    act(() => { finished = result.current.finishEarly(); });

    expect(finished).toBe(true);
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
    const partialTask = result.current.drillResults[0];
    expect(partialTask.questions).toHaveLength(8);
    expect(partialTask.questions[0]).toMatchObject({ prompt: '6 x 7', answered: 42, correct: true });
    expect(partialTask.questions.slice(1)).toEqual(
      eightQuestions.slice(1).map((q) => ({
        prompt: q.prompt,
        expected: q.expected,
        answered: null,
        correct: false,
        responseMs: 0,
        unseen: true,
      }))
    );

    await act(async () => {
      await result.current.saveSession({});
    });
    expect(submitPostSession).toHaveBeenCalledTimes(1);
    const submittedTask = submitPostSession.mock.calls[0][0].tasks[0];
    expect(submittedTask.questions).toHaveLength(8);
    expect(submittedTask.questions.filter(q => q.answered != null)).toHaveLength(1);
    expect(submittedTask.questions.filter(q => q.answered === null)).toHaveLength(7);
    expect(submittedTask.questions.filter(q => q.unseen === true)).toHaveLength(7);
    expect(localStorage.getItem('post.activeRun')).toBeNull();
  });

  it('stamps unseen: true only on finishEarly padded rows, never on skipQuestion or timeExpired rows', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'learn-cards',
      config: {},
      questions: [
        { prompt: 'Card 1', expected: 'Alpha', cardId: 'card-1' },
        { prompt: 'Card 2', expected: 'Beta', cardId: 'card-2' },
        { prompt: 'Card 3', expected: 'Gamma', cardId: 'card-3' },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'learn-cards', config: {}, timeLimitSec: 60 }] });
    });
    // Answer card 1, deliberately skip visible card 2, then finish early before card 3 appears.
    act(() => { result.current.submitAnswer('Alpha'); });
    act(() => { result.current.skipQuestion(); });
    act(() => { result.current.finishEarly(); });

    const learnQuestions = result.current.drillResults[0].questions;
    expect(learnQuestions).toHaveLength(3);
    expect(learnQuestions[0]).toMatchObject({ cardId: 'card-1', answered: 'Alpha', correct: true });
    expect(learnQuestions[0]).not.toHaveProperty('unseen');
    expect(learnQuestions[1]).toMatchObject({ cardId: 'card-2', answered: null, correct: false });
    expect(learnQuestions[1]).not.toHaveProperty('unseen');
    expect(learnQuestions[2]).toMatchObject({ cardId: 'card-3', answered: null, correct: false, unseen: true });

    // Contrast with timeExpired: padded remaining rows must NOT carry unseen: true.
    generatePostDrill.mockResolvedValueOnce({
      type: 'memory-fill-blank',
      memoryItemId: 'song-1',
      config: {},
      questions: [
        {
          prompt: 'The ____ fox',
          expected: 'quick',
          answers: [{ index: 1, word: 'quick', element: 'H' }],
          chunkId: 'verse-1',
        },
        {
          prompt: 'Jumps ____ the ____',
          expected: 'over',
          answers: [
            { index: 1, word: 'over', element: 'He' },
            { index: 2, word: 'dog', element: 'Li' },
          ],
          chunkId: 'verse-2',
        },
      ],
    });

    const timedOut = renderHook(() => usePostSession());
    await act(async () => {
      await timedOut.result.current.startSession({ drills: [{ type: 'memory-fill-blank', config: {}, timeLimitSec: 60 }] });
    });
    act(() => { timedOut.result.current.submitAnswer('quick'); });
    act(() => { timedOut.result.current.timeExpired(); });

    const timedOutQuestions = timedOut.result.current.drillResults[0].questions;
    expect(timedOutQuestions).toHaveLength(2);
    expect(timedOutQuestions[0]).not.toHaveProperty('unseen');
    expect(timedOutQuestions[1]).not.toHaveProperty('unseen');
  });

  it('pads remaining questions without duplicating the feedback question when finishing a training drill early', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 4 },
      questions: [
        { prompt: '6 × 7', expected: 42 },
        { prompt: '8 × 9', expected: 72 },
        { prompt: '5 × 5', expected: 25 },
        { prompt: '4 × 8', expected: 32 },
      ],
    });
    submitTrainingRun.mockResolvedValueOnce({ id: 'partial-train-1', attempts: [] });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: twoDrills, training: true });
    });
    // In training mode, submitAnswer pauses on feedback (lastAnswer set, currentQuestionIndex still 0).
    act(() => { result.current.submitAnswer('42'); });
    expect(result.current.lastAnswer).toMatchObject({ prompt: '6 × 7', answered: 42, correct: true });
    expect(result.current.currentQuestionIndex).toBe(0);

    let finished;
    act(() => { finished = result.current.finishEarly(); });
    expect(finished).toBe(true);
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults[0].questions).toHaveLength(4);
    expect(result.current.drillResults[0].questions.map(q => q.prompt)).toEqual(['6 × 7', '8 × 9', '5 × 5', '4 × 8']);

    await act(async () => {
      await result.current.saveSession({});
    });
    expect(submitTrainingRun).toHaveBeenCalledTimes(1);
    const attempt = submitTrainingRun.mock.calls[0][0].attempts[0];
    expect(attempt.questionCount).toBe(4);
    expect(attempt.correctCount).toBe(1);
    expect(attempt.completion).toBeCloseTo(0.25, 5);
  });

  it('rejects mid-drill finishEarly() for fixed benchmark runs even after answering questions', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 2 },
      questions: [
        { prompt: '4 × 4', expected: 16 },
        { prompt: '5 × 5', expected: 25 },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: twoDrills,
        benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, scorerVersion: 'v1', formId: 'a' },
      });
    });
    act(() => { result.current.submitAnswer('16'); });
    expect(result.current.state).toBe('drilling');
    expect(result.current.answers).toHaveLength(1);

    let finished;
    act(() => { finished = result.current.finishEarly(); });
    expect(finished).toBe(false);
    expect(result.current.state).toBe('drilling');
    expect(result.current.drillResults).toHaveLength(0);
  });
});

describe('usePostSession — multi-tab localStorage run ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  const makeDrill = (prompt, expected) => ({
    type: 'multiplication',
    config: { count: 2 },
    questions: [
      { prompt, expected },
      { prompt: '9 × 9', expected: 81 },
    ],
  });

  it('prevents an idle or stale tab from clearing or overwriting a different live run without explicit overwrite', async () => {
    generatePostDrill
      .mockResolvedValueOnce(makeDrill('2 × 3', 6))
      .mockResolvedValueOnce(makeDrill('4 × 5', 20));

    const tabA = renderHook(() => usePostSession());
    const tabB = renderHook(() => usePostSession());

    // Tab B starts a live run.
    await act(async () => {
      await tabB.result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }] });
    });
    const runIdB = tabB.result.current.runId;
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });

    // Idle Tab A calling reset() must NOT clear Tab B's snapshot.
    act(() => { tabA.result.current.reset(); });
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });

    // Idle Tab A calling startSession() without overwrite must be blocked.
    let blockedStart;
    await act(async () => {
      blockedStart = await tabA.result.current.startSession({
        drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }],
      });
    });
    expect(blockedStart).toBeNull();
    expect(generatePostDrill).toHaveBeenCalledTimes(1);
    expect(tabA.result.current.state).toBe('idle');
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });

    // Tab A explicitly overwriting replaces Tab B's snapshot.
    await act(async () => {
      await tabA.result.current.startSession({
        drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }],
        overwrite: true,
      });
    });
    const runIdA = tabA.result.current.runId;
    expect(runIdA).not.toBe(runIdB);
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdA,
      state: 'drilling',
    });

    // Now stale Tab B answering, finishing early, or resetting must NOT overwrite or clear Tab A's newer run.
    act(() => { tabB.result.current.submitAnswer('6'); });
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdA,
      state: 'drilling',
    });

    act(() => { tabB.result.current.finishEarly(); });
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdA,
      state: 'drilling',
    });

    act(() => { tabB.result.current.reset(); });
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdA,
      state: 'drilling',
    });
  });

  it.each([
    ['resolves', (resolve) => resolve({ id: 'saved-tab-a', score: 90, tasks: [] })],
    ['rejects', (_resolve, reject) => reject(new Error('network error'))],
  ])('keeps Tab B snapshot intact when Tab A stale save %s after Tab B starts a new run', async (_outcome, settleA) => {
    generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1 },
        questions: [{ prompt: '3 × 4', expected: 12 }],
      })
      .mockResolvedValueOnce(makeDrill('7 × 8', 56));

    let resolveSaveA;
    let rejectSaveA;
    submitPostSession.mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveSaveA = resolve;
      rejectSaveA = reject;
    }));

    const tabA = renderHook(() => usePostSession());
    const tabB = renderHook(() => usePostSession());

    // Tab A completes Run A and begins saving.
    await act(async () => {
      await tabA.result.current.startSession({ drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }] });
    });
    const runIdA = tabA.result.current.runId;
    act(() => { tabA.result.current.submitAnswer('12'); });
    expect(tabA.result.current.state).toBe('complete');

    let savePromiseA;
    act(() => { savePromiseA = tabA.result.current.saveSession(); });
    expect(tabA.result.current.state).toBe('saving');
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdA,
      state: 'saving',
    });

    // Tab B starts Run B with explicit overwrite while Tab A's save is still in flight.
    await act(async () => {
      await tabB.result.current.startSession({
        drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }],
        overwrite: true,
      });
    });
    const runIdB = tabB.result.current.runId;
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });

    // Tab A's stale save settles and Tab A resets (as PostTab.handleSaved does).
    await act(async () => {
      settleA(resolveSaveA, rejectSaveA);
      await savePromiseA;
    });
    act(() => { tabA.result.current.reset(); });

    // Tab B's live run snapshot must remain untouched.
    expect(JSON.parse(localStorage.getItem('post.activeRun'))).toMatchObject({
      runId: runIdB,
      state: 'drilling',
    });
    expect(tabB.result.current.runId).toBe(runIdB);
    expect(tabB.result.current.state).toBe('drilling');
  });
});

describe('usePostSession — benchmark drill descriptor forwarding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  const benchmarkMeta = {
    protocolId: 'post-foundation-battery',
    protocolVersion: 1,
    scorerVersion: 'post-deterministic-v2',
    formId: 'a',
  };

  const benchmarkDrills = [
    { type: 'doubling-chain', config: { startValue: 5, steps: 8 }, timeLimitSec: 60 },
    { type: 'task-switching', config: { seed: 'post-foundation-a', count: 12 }, timeLimitSec: 60 },
  ];

  it('forwards benchmark descriptor with taskIndex 0 on startSession and taskIndex 1 on nextDrill after a refresh', async () => {
    generatePostDrill
      .mockResolvedValueOnce({
        type: 'doubling-chain',
        config: { startValue: 5, steps: 8 },
        questions: [{ prompt: '5 x 2', expected: 10 }],
      })
      .mockResolvedValueOnce({
        type: 'task-switching',
        config: { seed: 'post-foundation-a', count: 12 },
        trials: [],
      });
    submitPostSession.mockResolvedValueOnce({ id: 'bench-saved', score: 85, tasks: [] });

    const firstMount = renderHook(() => usePostSession());
    await act(async () => {
      await firstMount.result.current.startSession({
        drills: benchmarkDrills,
        benchmark: benchmarkMeta,
      });
    });

    expect(generatePostDrill).toHaveBeenNthCalledWith(
      1,
      'doubling-chain',
      { startValue: 5, steps: 8 },
      undefined,
      undefined,
      {
        silent: true,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          formId: 'a',
          taskIndex: 0,
        },
      },
    );

    act(() => { firstMount.result.current.submitAnswer('10'); });
    expect(firstMount.result.current.state).toBe('between-drills');
    firstMount.unmount();

    // Simulate a browser refresh before the second benchmark drill.
    const resumed = renderHook(() => usePostSession());
    expect(resumed.result.current.state).toBe('between-drills');
    expect(resumed.result.current.benchmark).toEqual(benchmarkMeta);

    await act(async () => {
      await resumed.result.current.nextDrill();
    });

    expect(generatePostDrill).toHaveBeenNthCalledWith(
      2,
      'task-switching',
      { seed: 'post-foundation-a', count: 12 },
      undefined,
      undefined,
      {
        silent: true,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          formId: 'a',
          taskIndex: 1,
        },
      },
    );

    act(() => {
      resumed.result.current.completeCognitiveDrill({
        module: 'cognitive',
        type: 'task-switching',
        config: { seed: 'post-foundation-a', count: 12 },
        drillData: { type: 'task-switching', trials: [] },
        questions: [],
        score: 70,
        totalMs: 1000,
      });
    });
    expect(resumed.result.current.state).toBe('complete');

    await act(async () => {
      await resumed.result.current.saveSession({});
    });
    expect(submitPostSession).toHaveBeenCalledTimes(1);
    expect(submitPostSession.mock.calls[0][0].benchmark).toEqual(benchmarkMeta);
  });

  it('omits benchmark from generatePostDrill options for non-benchmark sessions', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'doubling-chain',
      config: { startValue: 5, steps: 8 },
      questions: [{ prompt: '5 x 2', expected: 10 }],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [benchmarkDrills[0]] });
    });

    expect(generatePostDrill).toHaveBeenCalledWith(
      'doubling-chain',
      { startValue: 5, steps: 8 },
      undefined,
      undefined,
      { silent: true },
    );
  });
});

describe('usePostSession — memory-sequence word credit, hints, and element attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('awards proportional word credit for a minor omission, 0 for empty/skipped, and preserves elements', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      config: { count: 2 },
      questions: [
        {
          prompt: "There's antimony, arsenic, aluminum, selenium,",
          promptLabel: 'What comes next?',
          expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
          chunkId: 'verse-1',
          elements: ['H', 'O', 'N', 'Re'],
          hintLevel: 0,
        },
        {
          prompt: 'And hydrogen and oxygen and nitrogen and rhenium,',
          promptLabel: 'What comes next?',
          expected: 'And nickel, neodymium, neptunium, germanium,',
          chunkId: 'verse-1',
          elements: ['Ni', 'Nd', 'Np', 'Ge'],
          hintLevel: 0,
        },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: { count: 2 }, timeLimitSec: 90 }] });
    });

    act(() => {
      result.current.submitAnswer('And hydrogen and oxygen and nitrogen and');
    });
    act(() => {
      result.current.skipQuestion();
    });

    const task = result.current.drillResults[0];
    expect(task.questions[0].wordCredit).toBeCloseTo(0.875, 4);
    expect(task.questions[0].correct).toBe(false);
    expect(task.questions[0].elements).toEqual(['H', 'O', 'N', 'Re']);
    expect(task.questions[1].wordCredit).toBe(0);
    expect(task.questions[1].correct).toBe(false);
    expect(task.questions[1].elements).toEqual(['Ni', 'Nd', 'Np', 'Ge']);
    expect(task.accuracy).toBeCloseTo(0.4375, 4);
    expect(task.score).toBeGreaterThan(0);
    expect(task.config.timeLimitSec).toBe(90);
  });

  it('scores 0 when all memory-sequence questions are skipped or empty', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      config: { count: 2 },
      questions: [
        { prompt: 'Line 1', expected: 'Line 2', chunkId: 'verse-1' },
        { prompt: 'Line 2', expected: 'Line 3', chunkId: 'verse-1' },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: { count: 2 }, timeLimitSec: 90 }] });
    });

    act(() => {
      result.current.skipQuestion();
    });
    act(() => {
      result.current.submitAnswer('   ');
    });

    const task = result.current.drillResults[0];
    expect(task.score).toBe(0);
    expect(task.accuracy).toBe(0);
  });

  it('records hintUsed and caps credit when submitting a hinted memory-sequence answer', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      config: { count: 1 },
      questions: [
        {
          prompt: "There's antimony, arsenic, aluminum, selenium,",
          expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
          chunkId: 'verse-1',
          elements: ['H', 'O', 'N', 'Re'],
        },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: { count: 1 }, timeLimitSec: 90 }] });
    });

    act(() => {
      result.current.submitAnswer('And hydrogen and oxygen and nitrogen and rhenium,', { hintUsed: true });
    });

    const task = result.current.drillResults[0];
    expect(task.questions[0].hintUsed).toBe(true);
    expect(task.questions[0].wordCredit).toBe(0.5);
    expect(task.questions[0].correct).toBe(false);
    expect(task.score).toBeLessThanOrEqual(50);
  });

  it('pauses for per-line feedback on self-paced memory-sequence in Test mode and scores on pure word-credit accuracy', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      config: { count: 2, selfPaced: true },
      selfPaced: true,
      spotCheckDue: false,
      questions: [
        {
          prompt: "There's antimony, arsenic, aluminum, selenium,",
          promptLabel: 'What comes next?',
          expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
          chunkId: 'verse-1',
        },
        {
          prompt: 'And hydrogen and oxygen and nitrogen and rhenium,',
          promptLabel: 'What comes next?',
          expected: 'And nickel, neodymium, neptunium, germanium,',
          chunkId: 'verse-1',
        },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: { count: 2 }, timeLimitSec: 90 }] });
    });

    act(() => {
      result.current.submitAnswer('And hydrogen and oxygen and nitrogen and');
    });
    // Self-paced Test mode pauses on lastAnswer before advancing.
    expect(result.current.lastAnswer).toMatchObject({
      correct: false,
      wordCredit: 0.875,
    });
    expect(result.current.currentQuestionIndex).toBe(0);

    act(() => {
      result.current.acknowledgeAnswer();
    });
    expect(result.current.lastAnswer).toBeNull();
    expect(result.current.currentQuestionIndex).toBe(1);

    act(() => {
      result.current.submitAnswer('And nickel, neodymium, neptunium, germanium,', { hintUsed: true });
    });
    expect(result.current.lastAnswer).toMatchObject({
      correct: false,
      hintUsed: true,
      wordCredit: 0.5,
    });

    act(() => {
      result.current.acknowledgeAnswer();
    });
    expect(result.current.state).toBe('complete');
    const task = result.current.drillResults[0];
    expect(task.accuracy).toBeCloseTo(0.6875, 4);
    expect(task.score).toBe(69);
    expect(task.config.selfPaced).toBe(true);
  });

  it('restores a pre-upgrade active memory-sequence snapshot as legacy timed through completion and save', async () => {
    const now = Date.now();
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: '11111111-1111-4111-8111-111111111111',
      state: 'drilling',
      isTraining: false,
      drills: [{ type: 'memory-sequence', config: { count: 1 }, timeLimitSec: 90 }],
      currentDrillIndex: 0,
      currentDrill: {
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        config: { count: 1 },
        timeLimitSec: 90,
        questions: [{
          prompt: "There's antimony, arsenic, aluminum, selenium,",
          expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
          chunkId: 'verse-1',
        }],
      },
      currentQuestionIndex: 0,
      answers: [],
      drillResults: [],
      sessionScore: 0,
      conditions: {},
      savedAt: now,
      questionStartedAt: now - 180000,
      drillStartedAt: now - 180000,
      runStartedAt: new Date(now - 180000).toISOString(),
    }));
    submitPostSession.mockImplementation(async (payload) => ({
      ...payload,
      score: payload.tasks[0].score,
    }));

    const { result } = renderHook(() => usePostSession());
    expect(result.current.state).toBe('drilling');

    act(() => {
      result.current.submitAnswer('And hydrogen and oxygen and nitrogen and');
    });
    // Pre-upgrade active run stays timed: no lastAnswer pause, completes immediately with timed score (70).
    expect(result.current.lastAnswer).toBeNull();
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults[0].score).toBe(70);
    expect(result.current.drillResults[0].config).toEqual({ count: 1, timeLimitSec: 90 });

    await act(async () => {
      await result.current.saveSession();
    });
    expect(submitPostSession).toHaveBeenCalledTimes(1);
    const savedTask = submitPostSession.mock.calls[0][0].tasks[0];
    expect(savedTask.config).toEqual({ count: 1, timeLimitSec: 90 });
    expect(savedTask.score).toBe(70);
  });

  it('preserves legacy timed mode when saving a restored pre-upgrade complete-unsaved memory-sequence snapshot', async () => {
    const now = Date.now();
    const legacyResult = {
      id: 'legacy-seq-task-1',
      module: 'memory',
      type: 'memory-sequence',
      memoryItemId: 'elements-song',
      config: { count: 1, timeLimitSec: 90 },
      questions: [{
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: 'And hydrogen and oxygen and nitrogen and',
        correct: false,
        wordCredit: 0.875,
        responseMs: 180000,
        chunkId: 'verse-1',
      }],
      score: 70,
      accuracy: 0.875,
      completion: 1,
      totalMs: 180000,
    };

    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: '22222222-2222-4222-8222-222222222222',
      state: 'complete',
      isTraining: false,
      drills: [{ type: 'memory-sequence', config: { count: 1 }, timeLimitSec: 90 }],
      currentDrillIndex: 0,
      currentDrill: null,
      currentQuestionIndex: 0,
      answers: [],
      drillResults: [legacyResult],
      sessionScore: 70,
      conditions: {},
      savedAt: now,
      runStartedAt: new Date(now - 180000).toISOString(),
      runCompletedAt: new Date(now).toISOString(),
    }));
    submitPostSession.mockImplementation(async (payload) => ({
      ...payload,
      score: payload.tasks[0].score,
    }));

    const { result } = renderHook(() => usePostSession());
    expect(result.current.state).toBe('complete');
    expect(result.current.sessionScore).toBe(70);

    await act(async () => {
      await result.current.saveSession();
    });
    expect(submitPostSession).toHaveBeenCalledTimes(1);
    const savedTask = submitPostSession.mock.calls[0][0].tasks[0];
    expect(savedTask.config.selfPaced).toBeUndefined();
    expect(savedTask.score).toBe(70);
  });

  it('persists explicit selfPaced true/false markers on both scored-session and training save payloads', async () => {
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-12-29T12:00:00.000Z');
      vi.setSystemTime(baseTime);

      const question = {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        chunkId: 'verse-1',
      };

      // 1. Explicit selfPaced: true in Test mode -> untimed score 88 + config.selfPaced = true
      generatePostDrill.mockResolvedValue({
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        config: { count: 1, selfPaced: true },
        selfPaced: true,
        questions: [question],
      });
      submitPostSession.mockImplementation(async (payload) => ({
        ...payload,
        score: payload.tasks[0].score,
      }));

      const { result: testTrue } = renderHook(() => usePostSession());
      await act(async () => {
        await testTrue.current.startSession({ drills: [{ type: 'memory-sequence', config: { count: 1 }, timeLimitSec: 90 }] });
      });
      vi.advanceTimersByTime(180000);
      act(() => {
        testTrue.current.submitAnswer('And hydrogen and oxygen and nitrogen and');
      });
      act(() => {
        testTrue.current.acknowledgeAnswer();
      });
      await act(async () => {
        await testTrue.current.saveSession();
      });
      expect(submitPostSession.mock.calls[0][0].tasks[0]).toMatchObject({
        score: 88,
        config: { count: 1, selfPaced: true, timeLimitSec: 90 },
      });

      // 2. Explicit selfPaced: false in Test mode -> timed score 70 + config.selfPaced = false
      localStorage.clear();
      generatePostDrill.mockResolvedValue({
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        config: { count: 1 },
        selfPaced: false,
        questions: [question],
      });
      const { result: testFalse } = renderHook(() => usePostSession());
      await act(async () => {
        await testFalse.current.startSession({ drills: [{ type: 'memory-sequence', config: { count: 1 }, timeLimitSec: 90 }] });
      });
      vi.advanceTimersByTime(180000);
      act(() => {
        testFalse.current.submitAnswer('And hydrogen and oxygen and nitrogen and');
      });
      await act(async () => {
        await testFalse.current.saveSession();
      });
      expect(submitPostSession.mock.calls[1][0].tasks[0]).toMatchObject({
        score: 70,
        config: { count: 1, selfPaced: false, timeLimitSec: 90 },
      });

      // 3. Explicit selfPaced: true and false in Training mode -> difficulty.selfPaced carried to submitTrainingRun
      localStorage.clear();
      submitTrainingRun.mockImplementation(async (payload) => payload);
      generatePostDrill.mockResolvedValue({
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        config: { count: 1, selfPaced: true },
        selfPaced: true,
        questions: [question],
      });
      const { result: trainTrue } = renderHook(() => usePostSession());
      await act(async () => {
        await trainTrue.current.startSession({
          training: true,
          drills: [{ type: 'memory-sequence', config: { count: 1 }, timeLimitSec: 90 }],
        });
      });
      vi.advanceTimersByTime(180000);
      act(() => {
        trainTrue.current.submitAnswer('And hydrogen and oxygen and nitrogen and');
      });
      act(() => {
        trainTrue.current.acknowledgeAnswer();
      });
      await act(async () => {
        await trainTrue.current.saveSession();
      });
      expect(submitTrainingRun.mock.calls[0][0].attempts[0]).toMatchObject({
        score: 88,
        difficulty: { count: 1, selfPaced: true, timeLimitSec: 90 },
      });

      localStorage.clear();
      generatePostDrill.mockResolvedValue({
        type: 'memory-sequence',
        memoryItemId: 'elements-song',
        config: { count: 1 },
        selfPaced: false,
        questions: [question],
      });
      const { result: trainFalse } = renderHook(() => usePostSession());
      await act(async () => {
        await trainFalse.current.startSession({
          training: true,
          drills: [{ type: 'memory-sequence', config: { count: 1 }, timeLimitSec: 90 }],
        });
      });
      vi.advanceTimersByTime(180000);
      act(() => {
        trainFalse.current.submitAnswer('And hydrogen and oxygen and nitrogen and');
      });
      act(() => {
        trainFalse.current.acknowledgeAnswer();
      });
      await act(async () => {
        await trainFalse.current.saveSession();
      });
      expect(submitTrainingRun.mock.calls[1][0].attempts[0]).toMatchObject({
        score: 70,
        difficulty: { count: 1, selfPaced: false, timeLimitSec: 90 },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('usePostSession — self-paced Element Flash and memory scoring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('pauses for feedback on self-paced memory-element-flash and scores by pure accuracy', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-element-flash',
      memoryItemId: 'elements-song',
      config: { count: 2 },
      selfPaced: true,
      questions: [
        { prompt: 'Hydrogen', promptLabel: 'Symbol?', expected: 'H', element: 'H', direction: 'name-to-symbol' },
        { prompt: 'He (2)', promptLabel: 'Element name?', expected: 'Helium', element: 'He', direction: 'symbol-to-name' },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-element-flash', config: { count: 2 }, timeLimitSec: 90 }] });
    });

    act(() => { result.current.submitAnswer('H'); });
    expect(result.current.lastAnswer).toMatchObject({ correct: true, expected: 'H', element: 'H' });
    expect(result.current.currentQuestionIndex).toBe(0);

    act(() => { result.current.acknowledgeAnswer(); });
    expect(result.current.lastAnswer).toBeNull();
    expect(result.current.currentQuestionIndex).toBe(1);

    act(() => { result.current.submitAnswer('Wrong'); });
    expect(result.current.lastAnswer).toMatchObject({ correct: false, expected: 'Helium', element: 'He' });

    act(() => { result.current.acknowledgeAnswer(); });
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
    expect(result.current.drillResults[0].score).toBe(50);
  });

  it('scores 0 when all answers are missed on self-paced memory-element-flash', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-element-flash',
      memoryItemId: 'elements-song',
      config: { count: 2 },
      selfPaced: true,
      questions: [
        { prompt: 'Hydrogen', promptLabel: 'Symbol?', expected: 'H', element: 'H', direction: 'name-to-symbol' },
        { prompt: 'Helium', promptLabel: 'Symbol?', expected: 'He', element: 'He', direction: 'name-to-symbol' },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-element-flash', config: { count: 2 }, timeLimitSec: 90 }] });
    });

    act(() => { result.current.submitAnswer('X'); });
    act(() => { result.current.acknowledgeAnswer(); });
    act(() => { result.current.submitAnswer('Y'); });
    act(() => { result.current.acknowledgeAnswer(); });

    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults[0].score).toBe(0);
  });

  it('scores 0 on 0% accuracy for timed memory drills without awarding speed points', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'memory-sequence',
      memoryItemId: 'song-1',
      config: { count: 2 },
      questions: [
        { prompt: 'line one', expected: 'line two', chunkId: 'verse-1' },
        { prompt: 'line two', expected: 'line three', chunkId: 'verse-1' },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'memory-sequence', config: { count: 2 }, timeLimitSec: 90 }] });
    });

    // Immediate wrong answers would previously earn ~20 speed bonus points.
    act(() => { result.current.submitAnswer('wrong'); });
    act(() => { result.current.submitAnswer('still wrong'); });

    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults[0].score).toBe(0);
  });

  it('preserves existing timed scoring for non-memory drills', async () => {
    generatePostDrill.mockResolvedValue({
      type: 'doubling-chain',
      config: { startValue: 2, steps: 1 },
      questions: [{ prompt: '2 x 2', expected: 4 }],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({ drills: [{ type: 'doubling-chain', config: {}, timeLimitSec: 60 }] });
    });

    act(() => { result.current.submitAnswer('999'); });
    expect(result.current.state).toBe('complete');
    // Non-memory timed drills retain the speed bonus term.
    expect(result.current.drillResults[0].score).toBeGreaterThan(0);
  });
});

describe('usePostSession — mid-drill finishEarly for cognitive and LLM runners', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('accepts a partial cognitive drill result mid-drill and transitions directly to complete', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'stroop',
      config: { count: 3 },
      trials: [
        { word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' },
        { word: 'BLUE', inkColor: 'red', inkHex: '#ef4444' },
        { word: 'GREEN', inkColor: 'yellow', inkHex: '#eab308' },
      ],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'stroop', config: { count: 3 }, timeLimitSec: 60 },
          { type: 'multiplication', config: { count: 5 }, timeLimitSec: 60 },
        ],
      });
    });
    expect(result.current.state).toBe('drilling');
    expect(result.current.answers).toHaveLength(0);

    let finished;
    act(() => {
      finished = result.current.finishEarly({
        module: 'cognitive',
        type: 'stroop',
        config: { count: 3 },
        drillData: result.current.currentDrill,
        questions: [
          { prompt: 'RED', index: 0, expected: 'blue', answered: 'blue', correct: true, responseMs: 420 },
          { prompt: 'BLUE', index: 1, expected: 'red', answered: null, correct: false, responseMs: 0 },
          { prompt: 'GREEN', index: 2, expected: 'yellow', answered: null, correct: false, responseMs: 0 },
        ],
        score: 33,
        totalMs: 420,
      });
    });

    expect(finished).toBe(true);
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
    expect(result.current.drillResults[0]).toMatchObject({
      module: 'cognitive',
      type: 'stroop',
      score: 33,
    });
    expect(result.current.drillResults[0].id).toBeTruthy();
    expect(result.current.sessionScore).toBe(33);
  });

  it('scores a partial LLM drill result through completeLlmDrill and transitions directly to complete', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'word-association',
      config: { count: 2 },
      questions: [{ prompt: 'ocean' }, { prompt: 'forest' }],
    });
    scorePostLlmDrill.mockResolvedValueOnce({
      score: 45,
      questions: [
        { questionIndex: 0, response: 'wave, salt', llmScore: 90 },
        { questionIndex: 1, response: '', llmScore: 0 },
      ],
      evaluation: { overallScore: 45, scores: [{ score: 90 }, { score: 0 }] },
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'word-association', config: { count: 2 }, timeLimitSec: 120 },
          { type: 'multiplication', config: { count: 5 }, timeLimitSec: 60 },
        ],
      });
    });

    let scored;
    await act(async () => {
      scored = await result.current.finishEarly({
        module: 'llm-drills',
        type: 'word-association',
        config: { count: 2 },
        drillData: result.current.currentDrill,
        responses: [
          { questionIndex: 0, prompt: 'ocean', response: 'wave, salt', responseMs: 600 },
          { questionIndex: 1, prompt: 'forest', response: '', responseMs: 0 },
        ],
        totalMs: 600,
      });
    });

    expect(scorePostLlmDrill).toHaveBeenCalledTimes(1);
    expect(scored).toMatchObject({ type: 'word-association', score: 45 });
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
    expect(result.current.sessionScore).toBe(45);
  });

  it('rejects mid-drill finishEarly with a partial result during benchmark sessions', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'stroop',
      config: { count: 2 },
      trials: [{ word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' }],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [{ type: 'stroop', config: { count: 2 }, timeLimitSec: 60 }],
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v2',
          formId: 'a',
        },
      });
    });

    let finished;
    act(() => {
      finished = result.current.finishEarly({
        module: 'cognitive',
        type: 'stroop',
        config: { count: 2 },
        drillData: result.current.currentDrill,
        questions: [],
        score: 50,
        totalMs: 500,
      });
    });

    expect(finished).toBe(false);
    expect(result.current.state).toBe('drilling');
    expect(result.current.drillResults).toHaveLength(0);
  });

  it('ignores non-drill event objects passed to finishEarly while drilling with zero hook answers', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'stroop',
      config: { count: 2 },
      trials: [{ word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' }],
    });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [{ type: 'stroop', config: { count: 2 }, timeLimitSec: 60 }],
      });
    });

    let finished;
    act(() => {
      finished = result.current.finishEarly({ type: 'click' });
    });

    expect(finished).toBe(false);
    expect(result.current.state).toBe('drilling');
  });

  it('completes with only prior completed drills when finishEarly() is called in STATES.DRILLING on drill 2+ with zero answers', async () => {
    generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: {},
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockResolvedValueOnce({
        type: 'powers',
        config: {},
        questions: [{ prompt: '2^8', expected: 256 }],
      });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'multiplication', config: {}, timeLimitSec: 60 },
          { type: 'powers', config: {}, timeLimitSec: 60 },
        ],
      });
    });
    act(() => { result.current.submitAnswer('42'); });
    expect(result.current.state).toBe('between-drills');
    expect(result.current.drillResults).toHaveLength(1);

    await act(async () => {
      await result.current.nextDrill();
    });
    expect(result.current.state).toBe('drilling');
    expect(result.current.currentDrill.type).toBe('powers');
    expect(result.current.answers).toHaveLength(0);

    let finished;
    act(() => { finished = result.current.finishEarly(); });

    expect(finished).toBe(true);
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
    expect(result.current.drillResults[0].type).toBe('multiplication');
    expect(result.current.sessionScore).toBeGreaterThan(0);
  });

  it('allows finishEarly() during STATES.LOADING when drillResults.length > 0 and ignores late drill generation responses', async () => {
    let resolveSecondDrill;
    const secondDrillPromise = new Promise((resolve) => { resolveSecondDrill = resolve; });

    generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: {},
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockReturnValueOnce(secondDrillPromise);

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'multiplication', config: {}, timeLimitSec: 60 },
          { type: 'powers', config: {}, timeLimitSec: 60 },
        ],
      });
    });
    act(() => { result.current.submitAnswer('42'); });
    expect(result.current.state).toBe('between-drills');

    let nextDrillPromise;
    act(() => {
      nextDrillPromise = result.current.nextDrill();
    });
    expect(result.current.state).toBe('loading');

    let finished;
    act(() => { finished = result.current.finishEarly(); });

    expect(finished).toBe(true);
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
    expect(result.current.drillResults[0].type).toBe('multiplication');

    // Resolve the in-flight second drill late — runGenerationRef must prevent it from overwriting COMPLETE.
    let nextResult;
    await act(async () => {
      resolveSecondDrill({
        type: 'powers',
        config: {},
        questions: [{ prompt: '2^8', expected: 256 }],
      });
      nextResult = await nextDrillPromise;
    });

    expect(nextResult).toBe(false);
    expect(result.current.state).toBe('complete');
    expect(result.current.drillResults).toHaveLength(1);
  });

  it('rejects finishEarly() during STATES.LOADING when no drills are completed or during benchmark runs', async () => {
    let resolveSecondDrill;
    const secondDrillPromise = new Promise((resolve) => { resolveSecondDrill = resolve; });

    generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: {},
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockReturnValueOnce(secondDrillPromise);

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [
          { type: 'multiplication', config: {}, timeLimitSec: 60 },
          { type: 'powers', config: {}, timeLimitSec: 60 },
        ],
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v2',
          formId: 'a',
        },
      });
    });
    act(() => { result.current.submitAnswer('42'); });

    let nextDrillPromise;
    act(() => {
      nextDrillPromise = result.current.nextDrill();
    });
    expect(result.current.state).toBe('loading');

    let finished;
    act(() => { finished = result.current.finishEarly(); });
    expect(finished).toBe(false);
    expect(result.current.state).toBe('loading');

    await act(async () => {
      resolveSecondDrill({
        type: 'powers',
        config: {},
        questions: [{ prompt: '2^8', expected: 256 }],
      });
      await nextDrillPromise;
    });
    expect(result.current.state).toBe('drilling');
  });
});

describe('usePostSession — lapsed status persistence and evidence detection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('detects whether drillResults contain recorded user evidence', () => {
    expect(hasRecordedEvidence([])).toBe(false);
    expect(hasRecordedEvidence([{
      type: 'multiplication',
      questions: [{ prompt: '6 × 7', expected: 42, answered: null, correct: false, responseMs: 0 }],
    }])).toBe(false);
    expect(hasRecordedEvidence([{
      type: 'word-association',
      responses: [{ questionIndex: 0, prompt: 'ocean', response: '', responseMs: 0 }],
    }])).toBe(false);
    expect(hasRecordedEvidence([{
      type: 'multiplication',
      questions: [
        { prompt: '6 × 7', expected: 42, answered: 42, correct: true, responseMs: 900 },
        { prompt: '3 × 4', expected: 12, answered: null, correct: false, responseMs: 0 },
      ],
    }])).toBe(true);
    expect(hasRecordedEvidence([{
      type: 'word-association',
      responses: [{ questionIndex: 0, prompt: 'ocean', response: 'wave', responseMs: 1200 }],
    }])).toBe(true);
    expect(hasRecordedEvidence([{
      type: 'schulte-table',
      answeredCount: 1,
      questions: [],
    }])).toBe(true);
    expect(hasRecordedEvidence([{
      type: 'go-no-go',
      score: 50,
      answeredCount: 0,
      hits: 0,
      omissions: 2,
      falseAlarms: 0,
      correctRejections: 1,
      questions: [
        { index: 0, expected: 'go', answered: null, correct: false, noGo: false },
        { index: 1, expected: 'withhold', answered: null, correct: true, noGo: true },
      ],
    }])).toBe(false);
    expect(hasRecordedEvidence([{
      type: 'go-no-go',
      score: 75,
      answeredCount: 0,
      hits: 0,
      omissions: 0,
      falseAlarms: 0,
      correctRejections: 2,
      questions: [
        { index: 0, expected: 'withhold', answered: null, correct: true, noGo: true },
        { index: 1, expected: 'withhold', answered: null, correct: true, noGo: true },
      ],
    }])).toBe(true);
    expect(hasRecordedEvidence([{
      type: 'n-back',
      score: 50,
      answeredCount: 3,
      hits: 0,
      misses: 1,
      falseAlarms: 0,
      correctRejections: 2,
      questions: [
        { index: 2, expected: 'match', answered: null, correct: false },
        { index: 3, expected: 'no-match', answered: null, correct: true },
      ],
    }])).toBe(false);
  });

  it('does not cache completedToday when saving an on-time zero-evidence expiry', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 2 },
      questions: [
        { prompt: '6 × 7', expected: 42 },
        { prompt: '3 × 4', expected: 12 },
      ],
    });
    submitPostSession.mockResolvedValueOnce({ id: 'on-time-zero', score: 0, tasks: [] });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 2 }, timeLimitSec: 60 }],
      });
    });
    act(() => { result.current.timeExpired(); });
    expect(result.current.lapsed).toBe(false);
    expect(hasRecordedEvidence(result.current.drillResults)).toBe(false);

    await act(async () => { await result.current.saveSession({}); });
    expect(readCachedPostStatus()).toBeNull();
  });

  it('treats server-returned activityEvidence:false as authoritative instead of writing optimistic completedToday', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 1 },
      questions: [{ prompt: '6 × 7', expected: 42 }],
    });
    submitPostSession.mockResolvedValueOnce({
      id: 'server-no-evidence-scored',
      score: 0,
      activityEvidence: false,
      tasks: [],
    });

    const scored = renderHook(() => usePostSession());
    await act(async () => {
      await scored.result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 1 }, timeLimitSec: 60 }],
      });
    });
    act(() => { scored.result.current.submitAnswer('42'); });
    expect(hasRecordedEvidence(scored.result.current.drillResults)).toBe(true);

    await act(async () => { await scored.result.current.saveSession({}); });
    expect(readCachedPostStatus()).toBeNull();

    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 1 },
      questions: [{ prompt: '3 × 4', expected: 12 }],
    });
    submitTrainingRun.mockResolvedValueOnce({
      id: 'server-no-evidence-training',
      activityEvidence: false,
      attempts: [],
    });

    const training = renderHook(() => usePostSession());
    await act(async () => {
      await training.result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 1 }, timeLimitSec: 60 }],
        training: true,
      });
    });
    act(() => { training.result.current.submitAnswer('12'); });
    act(() => { training.result.current.acknowledgeAnswer(); });
    expect(hasRecordedEvidence(training.result.current.drillResults)).toBe(true);

    await act(async () => { await training.result.current.saveSession({}); });
    expect(readCachedPostStatus()).toBeNull();
  });

  it('persists status: lapsed on submitPostSession when a scored session lapses', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 2 },
      questions: [
        { prompt: '6 × 7', expected: 42 },
        { prompt: '3 × 4', expected: 12 },
      ],
    });
    submitPostSession.mockResolvedValueOnce({ id: 'lapsed-scored', score: 40, status: 'lapsed', tasks: [] });

    const { result, unmount } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 2 }, timeLimitSec: 60 }],
      });
    });
    act(() => { result.current.submitAnswer('42'); });
    unmount();

    const snap = JSON.parse(localStorage.getItem('post.activeRun'));
    localStorage.setItem('post.activeRun', JSON.stringify({ ...snap, drillStartedAt: Date.now() - 3600000 }));

    const restored = renderHook(() => usePostSession());
    act(() => { restored.result.current.timeExpired(); });
    expect(restored.result.current.lapsed).toBe(true);

    await act(async () => { await restored.result.current.saveSession({}); });
    expect(submitPostSession).toHaveBeenCalledTimes(1);
    expect(submitPostSession.mock.calls[0][0]).toMatchObject({ status: 'lapsed' });
    expect(readCachedPostStatus()).toBeNull();
  });

  it('persists status: lapsed on submitTrainingRun when a training session lapses', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 2 },
      questions: [
        { prompt: '6 × 7', expected: 42 },
        { prompt: '3 × 4', expected: 12 },
      ],
    });
    submitTrainingRun.mockResolvedValueOnce({ id: 'lapsed-train', status: 'lapsed', attempts: [] });

    const { result, unmount } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 2 }, timeLimitSec: 60 }],
        training: true,
      });
    });
    act(() => { result.current.submitAnswer('42'); });
    unmount();

    const snap = JSON.parse(localStorage.getItem('post.activeRun'));
    localStorage.setItem('post.activeRun', JSON.stringify({ ...snap, drillStartedAt: Date.now() - 3600000 }));

    const restored = renderHook(() => usePostSession());
    act(() => { restored.result.current.timeExpired(); });
    expect(restored.result.current.lapsed).toBe(true);

    await act(async () => { await restored.result.current.saveSession({}); });
    expect(submitTrainingRun).toHaveBeenCalledTimes(1);
    expect(submitTrainingRun.mock.calls[0][0]).toMatchObject({ status: 'lapsed' });
    expect(readCachedPostStatus()).toBeNull();
  });

  it('does not mark POST completed today when the server authoritatively returns status: lapsed', async () => {
    generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1 },
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1 },
        questions: [{ prompt: '6 × 7', expected: 42 }],
      });
    submitPostSession.mockResolvedValueOnce({ id: 'srv-lapsed-scored', score: 100, status: 'lapsed', tasks: [] });
    submitTrainingRun.mockResolvedValueOnce({ id: 'srv-lapsed-train', status: 'lapsed', attempts: [] });

    const scored = renderHook(() => usePostSession());
    await act(async () => {
      await scored.result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 1 }, timeLimitSec: 60 }],
      });
    });
    act(() => { scored.result.current.submitAnswer('42'); });
    await act(async () => { await scored.result.current.saveSession({}); });
    expect(readCachedPostStatus()).toBeNull();

    const training = renderHook(() => usePostSession());
    await act(async () => {
      await training.result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 1 }, timeLimitSec: 60 }],
        training: true,
      });
    });
    act(() => { training.result.current.submitAnswer('42'); });
    act(() => { training.result.current.acknowledgeAnswer(); });
    await act(async () => { await training.result.current.saveSession({}); });
    expect(readCachedPostStatus()).toBeNull();
  });

  it('marks POST completed today for ordinary completed scored and training saves', async () => {
    generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1 },
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1 },
        questions: [{ prompt: '6 × 7', expected: 42 }],
      });
    submitPostSession.mockResolvedValueOnce({ id: 'ok-scored', score: 100, tasks: [] });
    submitTrainingRun.mockResolvedValueOnce({ id: 'ok-train', attempts: [] });

    const scored = renderHook(() => usePostSession());
    await act(async () => {
      await scored.result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 1 }, timeLimitSec: 60 }],
      });
    });
    act(() => { scored.result.current.submitAnswer('42'); });
    await act(async () => { await scored.result.current.saveSession({}); });
    expect(readCachedPostStatus()).toBe(true);

    __resetRenderPracticeOfferCache();
    expect(readCachedPostStatus()).toBeNull();

    const training = renderHook(() => usePostSession());
    await act(async () => {
      await training.result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 1 }, timeLimitSec: 60 }],
        training: true,
      });
    });
    act(() => { training.result.current.submitAnswer('42'); });
    act(() => { training.result.current.acknowledgeAnswer(); });
    await act(async () => { await training.result.current.saveSession({}); });
    expect(readCachedPostStatus()).toBe(true);
  });
});

describe('usePostSession — Train-mode math answered-only accuracy metrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('emits and forwards answered-only accuracy and completion for partial Train-mode math runs', async () => {
    const questions = Array.from({ length: 10 }, (_, idx) => ({
      prompt: `${idx + 1} x 2`,
      expected: (idx + 1) * 2,
    }));
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 10, level: 3 },
      questions,
    });
    submitTrainingRun.mockResolvedValueOnce({ id: 'partial-math-train', attempts: [] });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 10, level: 3 }, timeLimitSec: 120 }],
        training: true,
      });
    });

    // Answer 8 of 10 questions: 7 correct, 1 wrong; then expire timer on remaining 2.
    for (let i = 0; i < 7; i++) {
      act(() => { result.current.submitAnswer(String((i + 1) * 2)); });
      act(() => { result.current.acknowledgeAnswer(); });
    }
    act(() => { result.current.submitAnswer('999'); });
    act(() => { result.current.acknowledgeAnswer(); });
    act(() => { result.current.timeExpired(); });

    const drillResult = result.current.drillResults[0];
    expect(drillResult.accuracy).toBe(0.875);
    expect(drillResult.completion).toBe(0.8);
    expect(drillResult.answeredCount).toBe(8);
    expect(drillResult.totalCount).toBe(10);
    expect(typeof drillResult.avgResponseMs).toBe('number');

    await act(async () => {
      await result.current.saveSession({});
    });

    expect(submitTrainingRun).toHaveBeenCalledTimes(1);
    const attempt = submitTrainingRun.mock.calls[0][0].attempts[0];
    expect(attempt).toMatchObject({
      module: 'mental-math',
      drillType: 'multiplication',
      questionCount: 10,
      correctCount: 7,
      accuracy: 0.875,
      completion: 0.8,
      answeredCount: 8,
      totalCount: 10,
    });
    expect(typeof attempt.avgResponseMs).toBe('number');
  });

  it('emits null accuracy and avgResponseMs when zero math questions are answered', async () => {
    generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 2, level: 3 },
      questions: [
        { prompt: '2 x 3', expected: 6 },
        { prompt: '3 x 4', expected: 12 },
      ],
    });
    submitTrainingRun.mockResolvedValueOnce({ id: 'zero-answered-train', attempts: [] });

    const { result } = renderHook(() => usePostSession());
    await act(async () => {
      await result.current.startSession({
        drills: [{ type: 'multiplication', config: { count: 2, level: 3 }, timeLimitSec: 60 }],
        training: true,
      });
    });

    act(() => { result.current.timeExpired(); });

    const drillResult = result.current.drillResults[0];
    expect(drillResult.accuracy).toBeNull();
    expect(drillResult.completion).toBe(0);
    expect(drillResult.avgResponseMs).toBeNull();
    expect(drillResult.answeredCount).toBe(0);
    expect(drillResult.totalCount).toBe(2);

    await act(async () => {
      await result.current.saveSession({});
    });

    expect(submitTrainingRun).toHaveBeenCalledTimes(1);
    const attempt = submitTrainingRun.mock.calls[0][0].attempts[0];
    expect(attempt).toMatchObject({
      accuracy: null,
      completion: 0,
      avgResponseMs: null,
      answeredCount: 0,
      totalCount: 2,
    });
  });

  const mathDrillFixtures = [
    {
      type: 'doubling-chain',
      config: { startValue: 3, steps: 1 },
      questions: [{ prompt: '3 x 2', expected: 6 }],
      correctAnswer: '6',
      wrongAnswer: '99',
    },
    {
      type: 'serial-subtraction',
      config: { startValue: 100, subtrahend: 7, steps: 1 },
      questions: [{ prompt: '100 - 7', expected: 93 }],
      correctAnswer: '93',
      wrongAnswer: '1',
    },
    {
      type: 'multiplication',
      config: { count: 1, maxDigits: 2 },
      questions: [{ prompt: '12 x 4', expected: 48 }],
      correctAnswer: '48',
      wrongAnswer: '1',
    },
    {
      type: 'powers',
      config: { count: 1, bases: [2], maxExponent: 5 },
      questions: [{ prompt: '2^5', expected: 32 }],
      correctAnswer: '32',
      wrongAnswer: '1',
    },
    {
      type: 'estimation',
      config: { count: 1, tolerancePct: 10 },
      questions: [{ prompt: '500 + 300', expected: 800 }],
      correctAnswer: '820',
      wrongAnswer: '100',
    },
    {
      type: 'applied-numeracy',
      config: { seed: 4443, difficulty: 1, family: 'unit', count: 1 },
      questions: [{
        prompt: 'Convert 1500 m to km.',
        expected: 1.5,
        answerDisplay: '1.5 km',
        unit: 'km',
        unitOptions: { m: 1, km: 1000 },
        unitAliases: { kilometer: 'km', kilometers: 'km' },
      }],
      correctAnswer: '1.5 km',
      wrongAnswer: '999 km',
    },
  ];

  it.each(mathDrillFixtures)('scores untimed Train $type by pure accuracy (100 slow accurate, 0 fast wrong)', async (fixture) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));

      // Slow 100% accurate Train run -> score 100 (no speed penalty)
      generatePostDrill.mockResolvedValueOnce({
        type: fixture.type,
        config: fixture.config,
        questions: fixture.questions,
      });
      const slowHook = renderHook(() => usePostSession());
      await act(async () => {
        await slowHook.result.current.startSession({
          drills: [{ type: fixture.type, config: fixture.config, timeLimitSec: 60 }],
          training: true,
        });
      });
      vi.advanceTimersByTime(120000);
      act(() => { slowHook.result.current.submitAnswer(fixture.correctAnswer); });
      act(() => { slowHook.result.current.acknowledgeAnswer(); });

      expect(slowHook.result.current.drillResults[0].score).toBe(100);
      expect(slowHook.result.current.sessionScore).toBe(100);
      slowHook.unmount();
      localStorage.clear();

      // Fast 0% accurate Train run -> score 0 (no speed bonus)
      generatePostDrill.mockResolvedValueOnce({
        type: fixture.type,
        config: fixture.config,
        questions: fixture.questions,
      });
      const fastHook = renderHook(() => usePostSession());
      await act(async () => {
        await fastHook.result.current.startSession({
          drills: [{ type: fixture.type, config: fixture.config, timeLimitSec: 60 }],
          training: true,
        });
      });
      vi.advanceTimersByTime(50);
      act(() => { fastHook.result.current.submitAnswer(fixture.wrongAnswer); });
      act(() => { fastHook.result.current.acknowledgeAnswer(); });

      expect(fastHook.result.current.drillResults[0].score).toBe(0);
      expect(fastHook.result.current.sessionScore).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps timed 80/20 speed-blended scoring for non-training math sessions', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
      generatePostDrill.mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1, maxDigits: 2 },
        questions: [{ prompt: '12 x 4', expected: 48 }],
      });
      const slowTimed = renderHook(() => usePostSession());
      await act(async () => {
        await slowTimed.result.current.startSession({
          drills: [{ type: 'multiplication', config: {}, timeLimitSec: 60 }],
          training: false,
        });
      });
      vi.advanceTimersByTime(60000);
      act(() => { slowTimed.result.current.submitAnswer('48'); });

      expect(slowTimed.result.current.drillResults[0].score).toBe(80);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('usePostSession — client-server memory score parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it('matches server scoreMemoryDrill for memory-fill-blank across multi-blank, partial blank, skipped, and legacy scalar prompts', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
      generatePostDrill.mockResolvedValueOnce({
        type: 'memory-fill-blank',
        memoryItemId: 'song-1',
        config: { count: 4 },
        questions: [
          {
            prompt: 'The ____ ____ jumps',
            expected: 'quick',
            answers: [
              { index: 1, word: 'quick', element: null },
              { index: 2, word: 'fox', element: null },
            ],
            chunkId: 'verse-1',
          },
          {
            prompt: 'Over ____ ____ dog',
            expected: 'the',
            answers: [
              { index: 1, word: 'the', element: null },
              { index: 2, word: 'lazy', element: null },
            ],
            chunkId: 'verse-1',
          },
          {
            prompt: 'Under ____ moon',
            expected: 'bright',
            answers: [{ index: 1, word: 'bright', element: null }],
            chunkId: 'verse-1',
          },
          {
            prompt: 'Legacy ____ line',
            expected: 'scalar',
            chunkId: 'verse-1',
          },
        ],
      });

      const { result } = renderHook(() => usePostSession());
      await act(async () => {
        await result.current.startSession({
          drills: [{ type: 'memory-fill-blank', config: { count: 4 }, timeLimitSec: 90 }],
          training: false,
        });
      });

      // Q1: multi-blank all correct
      vi.advanceTimersByTime(4000);
      act(() => {
        result.current.submitAnswer([
          { index: 1, value: 'QUICK' },
          { index: 2, value: 'fox' },
        ]);
      });
      // Q2: partial blank (1 of 2 correct)
      vi.advanceTimersByTime(6000);
      act(() => {
        result.current.submitAnswer([
          { index: 1, value: 'the' },
          { index: 2, value: 'sleepy' },
        ]);
      });
      // Q3: skipped
      vi.advanceTimersByTime(2000);
      act(() => {
        result.current.skipQuestion();
      });
      // Q4: legacy scalar correct
      vi.advanceTimersByTime(5000);
      act(() => {
        result.current.submitAnswer('Scalar');
      });

      const clientTask = result.current.drillResults[0];
      const serverScored = scoreMemoryDrill(
        clientTask.type,
        clientTask.questions,
        (clientTask.config?.timeLimitSec ?? 120) * 1000,
        { selfPaced: isMemoryDrillSelfPaced(clientTask.type, clientTask) },
      );

      expect(clientTask.config?.timeLimitSec).toBe(90);
      expect(clientTask.score).toBe(serverScored.score);
      expect(clientTask.accuracy).toBe(serverScored.accuracy);
      expect(clientTask.completion).toBe(serverScored.completion);
      expect(clientTask.avgResponseMs).toBe(serverScored.avgResponseMs);
      expect(clientTask.answeredCount).toBe(serverScored.answeredCount);
      expect(clientTask.totalCount).toBe(serverScored.totalCount);
      expect(clientTask.questions).toEqual(serverScored.questions);
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches server scoreMemoryDrill for memory-element-flash across correct, incorrect, skipped, and case-insensitive answers', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
      generatePostDrill.mockResolvedValueOnce({
        type: 'memory-element-flash',
        memoryItemId: 'elements-song',
        config: { count: 4 },
        selfPaced: true,
        questions: [
          { prompt: 'Hydrogen', promptLabel: 'Symbol?', expected: 'H', element: 'H', direction: 'name-to-symbol' },
          { prompt: 'He (2)', promptLabel: 'Element name?', expected: 'Helium', element: 'He', direction: 'symbol-to-name' },
          { prompt: 'Lithium', promptLabel: 'Symbol?', expected: 'Li', element: 'Li', direction: 'name-to-symbol' },
          { prompt: 'Beryllium', promptLabel: 'Symbol?', expected: 'Be', element: 'Be', direction: 'name-to-symbol' },
        ],
      });

      const { result } = renderHook(() => usePostSession());
      await act(async () => {
        await result.current.startSession({
          drills: [{ type: 'memory-element-flash', config: { count: 4 }, timeLimitSec: 90 }],
          training: false,
        });
      });

      // Q1: case-insensitive match
      vi.advanceTimersByTime(1500);
      act(() => { result.current.submitAnswer('h'); });
      act(() => { result.current.acknowledgeAnswer(); });

      // Q2: exact match with surrounding whitespace
      vi.advanceTimersByTime(2500);
      act(() => { result.current.submitAnswer('  helium  '); });
      act(() => { result.current.acknowledgeAnswer(); });

      // Q3: incorrect
      vi.advanceTimersByTime(3000);
      act(() => { result.current.submitAnswer('Na'); });
      act(() => { result.current.acknowledgeAnswer(); });

      // Q4: skipped
      vi.advanceTimersByTime(1000);
      act(() => { result.current.skipQuestion(); });
      act(() => { result.current.acknowledgeAnswer(); });

      const clientTask = result.current.drillResults[0];
      const serverScored = scoreMemoryDrill(
        clientTask.type,
        clientTask.questions,
        (clientTask.config?.timeLimitSec ?? 120) * 1000,
        { selfPaced: isMemoryDrillSelfPaced(clientTask.type, clientTask) },
      );

      expect(clientTask.score).toBe(50);
      expect(clientTask.score).toBe(serverScored.score);
      expect(clientTask.accuracy).toBe(serverScored.accuracy);
      expect(clientTask.completion).toBe(serverScored.completion);
      expect(clientTask.avgResponseMs).toBe(serverScored.avgResponseMs);
      expect(clientTask.answeredCount).toBe(serverScored.answeredCount);
      expect(clientTask.totalCount).toBe(serverScored.totalCount);
      expect(clientTask.questions).toEqual(serverScored.questions);
    } finally {
      vi.useRealTimers();
    }
  });
});
