import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { installVoiceHotkeySpy } from '../../../test/voiceHotkeySpy';
import PostCognitiveDrillRunner, {
  localAccuracyScore,
  localSchulteMetrics,
  buildCognitiveResult,
  buildNBackQuestions,
  buildNBackInkSequence,
  NBACK_INK_COLORS,
  scoreDigitSpanRecall,
  scoreStroopTrial,
  scoreMentalRotationTrial,
  scoreSchulteClick,
  scoreTaskSwitchTrial,
  scoreGoNoGoTrial,
  scoreFlankerTrial,
  localTaskSwitchMetrics,
  localGoNoGoMetrics,
  localFlankerMetrics,
} from './PostCognitiveDrillRunner';
// The how-to card itself is covered by CognitiveDrillTutorial.test.jsx; the
// runner suite reaches for it only to drive (and assert) its first-run gate.
import { hasSeenDrillTutorial, markDrillTutorialSeen, buildNBackExample } from './CognitiveDrillTutorial';

// Result-assembly tests for PostCognitiveDrillRunner's `finish()` builders.
// The server rescores each drill deterministically from `drillData`/`questions`
// (server/services/meatspace/meatspacePostCognitive.js), so the `index`/`answered`/
// `responseMs` shape these functions produce is load-bearing — a regression
// here (n-back off-by-one, digit-span reversed-answer comparison, stroop
// ink-vs-word grading) would pass silently in the interactive UI.

describe('localAccuracyScore', () => {
  it('returns 0 for an empty question list', () => {
    expect(localAccuracyScore([])).toBe(0);
  });

  it('rounds the percentage of correct answers', () => {
    expect(localAccuracyScore([{ correct: true }, { correct: true }, { correct: false }])).toBe(67);
  });

  it('returns 100 when every question is correct', () => {
    expect(localAccuracyScore([{ correct: true }, { correct: true }])).toBe(100);
  });
});

describe('buildCognitiveResult', () => {
  it('assembles the full onComplete payload shape (stroop keeps raw accuracy)', () => {
    const drill = { type: 'stroop', config: { count: 2 }, trials: [] };
    const questions = [{ correct: true }, { correct: false }];
    const result = buildCognitiveResult({ type: 'stroop', drill, questions, totalMs: 4200 });
    expect(result).toEqual({
      module: 'cognitive',
      type: 'stroop',
      config: { count: 2 },
      drillData: drill,
      questions,
      score: 50,
      totalMs: 4200,
    });
  });

  it('n-back pre-save score mirrors the server SDT balanced accuracy (issue #2094)', () => {
    // A B A C A with n=2 → indices 2,4 are targets, 3 is a non-target.
    const drill = { type: 'n-back', config: { n: 2 }, sequence: ['A', 'B', 'A', 'C', 'A'] };
    // Never pressing: hitRate 0, correct-rejection rate 1 → balanced 50, not ~67.
    const silent = [
      { index: 2, answered: null, correct: false, responseMs: 0 },
      { index: 3, answered: null, correct: true, responseMs: 0 },
      { index: 4, answered: null, correct: false, responseMs: 0 },
    ];
    expect(buildCognitiveResult({ type: 'n-back', drill, questions: silent, totalMs: 1 }).score).toBe(50);
    // Perfect run → 100.
    const perfect = [
      { index: 2, answered: 'match', correct: true, responseMs: 300 },
      { index: 3, answered: null, correct: true, responseMs: 0 },
      { index: 4, answered: 'match', correct: true, responseMs: 300 },
    ];
    expect(buildCognitiveResult({ type: 'n-back', drill, questions: perfect, totalMs: 1 }).score).toBe(100);
  });

  it('reaction-time pre-save score mirrors the server latency scoring (issue #2094)', () => {
    const drill = { type: 'reaction-time', config: { mode: 'simple' }, trials: [] };
    // All valid at 240ms median → round(100*(600-240)/400) = 90 (matches server).
    const clean = [
      { correct: true, falseStart: false, responseMs: 200 },
      { correct: true, falseStart: false, responseMs: 240 },
      { correct: true, falseStart: false, responseMs: 260 },
    ];
    expect(buildCognitiveResult({ type: 'reaction-time', drill, questions: clean, totalMs: 1 }).score).toBe(90);
    // One perfect press among 3 false starts → 100 × 1/4 = 25 (valid-rate scaling).
    const sloppy = [
      { correct: true, falseStart: false, responseMs: 200 },
      { correct: false, falseStart: true, responseMs: 0 },
      { correct: false, falseStart: true, responseMs: 0 },
      { correct: false, falseStart: true, responseMs: 0 },
    ];
    expect(buildCognitiveResult({ type: 'reaction-time', drill, questions: sloppy, totalMs: 1 }).score).toBe(25);
    // A clean-but-very-slow run no longer shows a pre-save 100.
    const slow = [{ correct: true, falseStart: false, responseMs: 580 }];
    expect(buildCognitiveResult({ type: 'reaction-time', drill, questions: slow, totalMs: 1 }).score).toBe(5);
  });

  it('schulte pre-save metrics include wrong clicks and completion', () => {
    const drill = { type: 'schulte-table', config: { size: 2 }, cells: [2, 1] };
    const questions = [
      scoreSchulteClick({ target: 1, value: 2, responseMs: 100 }),
      scoreSchulteClick({ target: 1, value: 1, responseMs: 400 }),
      scoreSchulteClick({ target: 2, value: 2, responseMs: 500 }),
    ];
    const result = buildCognitiveResult({ type: 'schulte-table', drill, questions, totalMs: 1000 });
    expect(result).toMatchObject({
      accuracy: 2 / 3,
      completion: 1,
      answeredCount: 2,
      totalCount: 2,
      attemptCount: 3,
      errorCount: 1,
    });
    expect(result.score).toBeLessThan(100);
    expect(localSchulteMetrics(drill, questions).score).toBe(result.score);
  });
});

describe('buildNBackQuestions', () => {
  const seq = ['A', 'B', 'A', 'C', 'B'];
  const n = 2;

  it('excludes the first n letters — no target is defined before position n', () => {
    const answers = seq.map(() => ({ answered: null, responseMs: 0 }));
    const questions = buildNBackQuestions(seq, n, answers);
    expect(questions).toHaveLength(seq.length - n);
    expect(questions.map(q => q.index)).toEqual([2, 3, 4]);
  });

  it('includes the boundary position i === n (off-by-one guard)', () => {
    const answers = seq.map(() => ({ answered: null, responseMs: 0 }));
    const questions = buildNBackQuestions(seq, n, answers);
    // Position n=2 (seq[2]='A') IS a valid decision point (compares against seq[0]='A').
    expect(questions[0].index).toBe(2);
    expect(questions[0].prompt).toBe('A');
  });

  it('marks a true target correctly answered "match" as correct', () => {
    // i=2: seq[2]='A' === seq[0]='A' -> isTarget=true. Answered 'match' -> correct.
    const answers = seq.map(() => ({ answered: null, responseMs: 0 }));
    answers[2] = { answered: 'match', responseMs: 300 };
    const questions = buildNBackQuestions(seq, n, answers);
    const q = questions.find(q => q.index === 2);
    expect(q.correct).toBe(true);
    expect(q.answered).toBe('match');
    expect(q.responseMs).toBe(300);
  });

  it('marks a true target left unanswered as incorrect', () => {
    // i=2 is a target; no press recorded.
    const answers = seq.map(() => ({ answered: null, responseMs: 0 }));
    const questions = buildNBackQuestions(seq, n, answers);
    const q = questions.find(q => q.index === 2);
    expect(q.correct).toBe(false);
    expect(q.answered).toBeNull();
  });

  it('marks a false-alarm press (non-target answered "match") as incorrect', () => {
    // i=3: seq[3]='C' !== seq[1]='B' -> isTarget=false. Pressed match anyway -> incorrect.
    const answers = seq.map(() => ({ answered: null, responseMs: 0 }));
    answers[3] = { answered: 'match', responseMs: 250 };
    const questions = buildNBackQuestions(seq, n, answers);
    const q = questions.find(q => q.index === 3);
    expect(q.correct).toBe(false);
  });

  it('marks a correct rejection (non-target left unanswered) as correct', () => {
    // i=4: seq[4]='B' === seq[2]='A'? no -> isTarget=false. No press -> correct rejection.
    const answers = seq.map(() => ({ answered: null, responseMs: 0 }));
    const questions = buildNBackQuestions(seq, n, answers);
    const q = questions.find(q => q.index === 4);
    expect(q.correct).toBe(true);
  });

  it('slices to reached decision trials when maxIndex is provided', () => {
    const answers = seq.map(() => ({ answered: null, responseMs: 0 }));
    answers[2] = { answered: 'match', responseMs: 280 };
    const partial = buildNBackQuestions(seq, n, answers, 3);
    expect(partial.map(q => q.index)).toEqual([2, 3]);
    expect(partial[0]).toMatchObject({ index: 2, answered: 'match', correct: true });
    expect(partial[1]).toMatchObject({ index: 3, answered: null, correct: true });
    // Before first decision index: returns empty array.
    expect(buildNBackQuestions(seq, n, answers, n - 1)).toEqual([]);
  });
});

describe('scoreDigitSpanRecall', () => {
  it('scores a forward recall correct when digits match in shown order', () => {
    const { question, expected } = scoreDigitSpanRecall({
      digits: [1, 2, 3],
      direction: 'forward',
      index: 0,
      answeredStr: '123',
      responseMs: 1500,
    });
    expect(expected).toBe('123');
    expect(question).toEqual({
      prompt: '3-digit (forward)',
      index: 0,
      expected: '123',
      answered: '123',
      correct: true,
      responseMs: 1500,
      length: 3,
    });
  });

  it('scores a backward recall correct only when digits are reversed', () => {
    const { question, expected } = scoreDigitSpanRecall({
      digits: [1, 2, 3],
      direction: 'backward',
      index: 0,
      answeredStr: '321',
      responseMs: 900,
    });
    expect(expected).toBe('321');
    expect(question.correct).toBe(true);
  });

  it('scores a backward recall submitted in forward order as incorrect', () => {
    // Guards the exact bug class named in the issue: comparing against the
    // wrong ordering for backward digit-span.
    const { question } = scoreDigitSpanRecall({
      digits: [1, 2, 3],
      direction: 'backward',
      index: 0,
      answeredStr: '123',
      responseMs: 900,
    });
    expect(question.correct).toBe(false);
  });

  it('treats an empty answer as unanswered (null), not empty-string-correct', () => {
    const { question } = scoreDigitSpanRecall({
      digits: [4, 5],
      direction: 'forward',
      index: 1,
      answeredStr: '',
      responseMs: 0,
    });
    expect(question.answered).toBeNull();
    expect(question.correct).toBe(false);
  });

  it('strips non-digit characters before comparing', () => {
    const { question } = scoreDigitSpanRecall({
      digits: [7, 8, 9],
      direction: 'forward',
      index: 0,
      answeredStr: '7-8-9',
      responseMs: 500,
    });
    expect(question.answered).toBe('789');
    expect(question.correct).toBe(true);
  });
});

describe('scoreStroopTrial', () => {
  it('grades correct when the picked color matches the INK color, not the word', () => {
    // Classic Stroop conflict: word says "RED" but ink is rendered blue.
    const trial = { word: 'RED', inkColor: 'blue' };
    const question = scoreStroopTrial({ trial, index: 0, colorName: 'blue', responseMs: 800 });
    expect(question).toEqual({
      prompt: 'RED',
      index: 0,
      expected: 'blue',
      answered: 'blue',
      correct: true,
      responseMs: 800,
    });
  });

  it('grades incorrect when the picked color matches the word text instead of the ink', () => {
    // Guards the exact bug class named in the issue: accidentally grading
    // against the word rather than the ink color.
    const trial = { word: 'RED', inkColor: 'blue' };
    const question = scoreStroopTrial({ trial, index: 0, colorName: 'red', responseMs: 800 });
    expect(question.correct).toBe(false);
  });

  it('grades correct on a congruent trial where word and ink agree', () => {
    const trial = { word: 'GREEN', inkColor: 'green' };
    const question = scoreStroopTrial({ trial, index: 2, colorName: 'green', responseMs: 400 });
    expect(question.correct).toBe(true);
  });
});

describe('scoreMentalRotationTrial', () => {
  it('grades correct when the picked option is the rotated (non-mirrored) match', () => {
    const trial = { shape: 'L', correctIndex: 1 };
    const question = scoreMentalRotationTrial({ trial, index: 0, optionIndex: 1, responseMs: 650 });
    expect(question).toEqual({
      prompt: 'shape L',
      index: 0,
      expected: 1,
      answered: 1,
      correct: true,
      responseMs: 650,
    });
  });

  it('grades incorrect when the picked option is a distractor/mirror', () => {
    const trial = { shape: 'L', correctIndex: 1 };
    const question = scoreMentalRotationTrial({ trial, index: 0, optionIndex: 0, responseMs: 650 });
    expect(question.correct).toBe(false);
  });
});

describe('scoreSchulteClick', () => {
  it('records the selected value against the current target without hiding an error', () => {
    expect(scoreSchulteClick({ target: 3, value: 7, responseMs: 850 })).toEqual({
      prompt: '3',
      index: 2,
      expected: 3,
      answered: 7,
      correct: false,
      responseMs: 850,
    });
  });
});

describe('executive-control result builders', () => {
  it('task switching grades by the active rule and records switch cost', () => {
    const repeat = scoreTaskSwitchTrial({
      trial: { rule: 'color', stimulus: { color: 'blue', shape: 'triangle' }, switched: false, incongruent: true },
      index: 0,
      answer: 'left',
      responseMs: 300,
    });
    const switched = scoreTaskSwitchTrial({
      trial: { rule: 'shape', stimulus: { color: 'blue', shape: 'triangle' }, switched: true, incongruent: true },
      index: 1,
      answer: 'right',
      responseMs: 700,
    });
    expect(repeat.correct).toBe(true);
    expect(switched.correct).toBe(true);
    expect(localTaskSwitchMetrics([repeat, switched])).toMatchObject({
      accuracy: 1,
      switchCostMs: 400,
      switchAccuracy: 1,
      repeatAccuracy: 1,
      omissions: 0,
    });
  });

  it('go/no-go distinguishes omissions from false alarms', () => {
    const hit = scoreGoNoGoTrial({ trial: { kind: 'go', symbol: '●' }, index: 0, pressed: true, responseMs: 250 });
    const omission = scoreGoNoGoTrial({ trial: { kind: 'go', symbol: '●' }, index: 1, pressed: false, responseMs: 1000 });
    const falseAlarm = scoreGoNoGoTrial({ trial: { kind: 'no-go', symbol: '■' }, index: 2, pressed: true, responseMs: 200 });
    const rejection = scoreGoNoGoTrial({ trial: { kind: 'no-go', symbol: '■' }, index: 3, pressed: false, responseMs: 1000 });
    expect(localGoNoGoMetrics([hit, omission, falseAlarm, rejection])).toMatchObject({
      accuracy: 0.5,
      hits: 1,
      omissions: 1,
      falseAlarms: 1,
      commissionErrors: 1,
      correctRejections: 1,
      falseAlarmRate: 0.5,
    });
  });

  it('flanker grades the center arrow and records congruency cost', () => {
    const congruent = scoreFlankerTrial({ trial: { target: 'left', flanker: 'left', congruent: true }, index: 0, answer: 'left', responseMs: 300 });
    const incongruent = scoreFlankerTrial({ trial: { target: 'right', flanker: 'left', congruent: false }, index: 1, answer: 'right', responseMs: 650 });
    expect(localFlankerMetrics([congruent, incongruent])).toMatchObject({ accuracy: 1, congruencyCostMs: 350, congruentAccuracy: 1, incongruentAccuracy: 1 });
  });

  it('buildCognitiveResult carries task-specific measures into the unified result', () => {
    const questions = [
      scoreFlankerTrial({ trial: { target: 'left', flanker: 'left', congruent: true }, index: 0, answer: 'left', responseMs: 300 }),
      scoreFlankerTrial({ trial: { target: 'right', flanker: 'left', congruent: false }, index: 1, answer: 'right', responseMs: 600 }),
    ];
    const result = buildCognitiveResult({ type: 'flanker', drill: { type: 'flanker', config: {} }, questions, totalMs: 900 });
    expect(result).toMatchObject({ module: 'cognitive', type: 'flanker', accuracy: 1, congruencyCostMs: 300, totalMs: 900 });
    expect(result.latencyDistributionMs).toEqual([300, 600]);
  });

  it('keeps a partial executive result completion-aware', () => {
    const question = scoreFlankerTrial({
      trial: { target: 'left', flanker: 'right', congruent: false },
      index: 0,
      answer: 'left',
      responseMs: 300,
    });
    const result = buildCognitiveResult({
      type: 'flanker',
      drill: { type: 'flanker', config: { responseDeadlineMs: 1500 }, trials: Array.from({ length: 4 }, () => ({})) },
      questions: [question],
      totalMs: 300,
    });
    expect(result).toMatchObject({ accuracy: 1, completion: 0.25, totalCount: 4 });
    expect(result.score).toBeLessThan(25);
  });
});

describe('SchulteTableRunner error recording', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    markDrillTutorialSeen('schulte-table');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('persists a wrong tap before the successful sequence and does not advance its target', () => {
    const onComplete = vi.fn();
    const drill = { type: 'schulte-table', config: { size: 2 }, cells: [2, 1] };
    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    expect(screen.getByText('Find:').parentElement).toHaveTextContent('1');
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    expect(screen.getByText('Find:').parentElement).toHaveTextContent('2');
    fireEvent.click(screen.getByRole('button', { name: '2' }));

    expect(onComplete).toHaveBeenCalledTimes(1);
    const result = onComplete.mock.calls[0][0];
    expect(result.questions.map(q => [q.expected, q.answered, q.correct])).toEqual([
      [1, 2, false],
      [1, 1, true],
      [2, 2, true],
    ]);
    expect(result.errorCount).toBe(1);
  });
});

describe('NBackRunner stimulus timeouts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    markDrillTutorialSeen('n-back');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('persists a missed target when its stimulus window expires without a press', () => {
    const onComplete = vi.fn();
    const drill = {
      type: 'n-back',
      config: { n: 1, stimulusMs: 1000 },
      sequence: ['A', 'A', 'B'],
    };
    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(3800); // 800ms pre-roll + all three stimulus windows
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].questions).toEqual([
      expect.objectContaining({ index: 1, expected: 'match', answered: null, correct: false }),
      expect.objectContaining({ index: 2, expected: 'no-match', answered: null, correct: true }),
    ]);
  });
});

// The n-back letter used to sit in one slot for the whole stream with no blank
// between stimuli, so a back-to-back repeat ("A G T T") redrew an identical
// glyph in place: the second T looked like the first one still sitting there,
// and the one event the drill scores went unseen. The gap is the guarantee;
// the per-letter ink color reinforces it.
describe('n-back stimulus onset is visible on a repeated letter', () => {
  const REPEAT_DRILL = { type: 'n-back', config: { n: 1, stimulusMs: 1000 }, sequence: ['T', 'T'] };
  // stimulusMs 1000 → 200ms gap, 800ms visible.
  const renderRepeat = () => render(
    <PostCognitiveDrillRunner drill={REPEAT_DRILL} drillIndex={0} drillCount={1} onComplete={vi.fn()} isTraining={false} />,
  );
  const glyph = () => screen.getByText('T');
  const inkOf = (el) => NBACK_INK_COLORS.find(c => el.className.split(' ').includes(c));

  beforeEach(() => {
    vi.useFakeTimers();
    markDrillTutorialSeen('n-back');
  });

  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
  });

  it('blanks the slot between the two letters, then brings the second one back', () => {
    renderRepeat();

    act(() => { vi.advanceTimersByTime(900); }); // 800ms pre-roll + 100ms into letter 1
    expect(glyph().className).not.toContain('invisible');
    act(() => { vi.advanceTimersByTime(750); }); // 850ms in — past the 800ms show window
    expect(glyph().className).toContain('invisible');
    act(() => { vi.advanceTimersByTime(250); }); // 1100ms in — 100ms into letter 2
    expect(glyph().className).not.toContain('invisible');
  });

  it('gives the repeated letter a different ink color than the one before it', () => {
    renderRepeat();

    act(() => { vi.advanceTimersByTime(900); }); // into letter 1
    const first = inkOf(glyph());
    act(() => { vi.advanceTimersByTime(1000); }); // into letter 2 — same letter
    const second = inkOf(glyph());

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  // Registering a Match used to recolor the glyph itself, which would repaint
  // the very stimulus whose onset the ink is meant to reinforce. The press is
  // acknowledged around the letter instead.
  it('keeps the press acknowledgement off the glyph ink', () => {
    renderRepeat();

    act(() => { vi.advanceTimersByTime(1900); }); // into letter 2, so Match is live
    const before = glyph().className;
    act(() => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }); });

    expect(glyph().className).toBe(before);
    expect(glyph().parentElement.className).toContain('border-port-success/70');
  });

  // The gap is carved out of the stimulus window rather than added to it, so a
  // stream's total running time — and every recorded responseMs — is unchanged.
  it('keeps the whole stream inside the unchanged per-stimulus cadence', () => {
    const onComplete = vi.fn();
    render(
      <PostCognitiveDrillRunner
        drill={{ type: 'n-back', config: { n: 1, stimulusMs: 1000 }, sequence: ['A', 'A', 'B'] }}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    act(() => { vi.advanceTimersByTime(3799); }); // 800ms pre-roll + 3 windows, one tick short
    expect(onComplete).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});

describe('buildNBackInkSequence', () => {
  // Adjacency is structural (the predecessor is filtered out of every draw), so
  // a deterministic sweep over the rng's buckets — including both ends, where an
  // unclamped index would fall off the palette and emit undefined — covers the
  // state space that random sampling only visits by luck.
  it('emits a palette color at every position and never repeats one back to back', () => {
    for (const random of [Math.random, () => 0, () => 1, () => 0.999999, () => 0.5]) {
      const colors = buildNBackInkSequence(40, random);
      const bad = colors.filter((c, i) => !NBACK_INK_COLORS.includes(c) || (i > 0 && c === colors[i - 1]));
      expect(bad).toEqual([]);
      expect(colors).toHaveLength(40);
    }
  });
});

describe('DigitSpanRunner recall focus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    markDrillTutorialSeen('digit-span');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // The recall input appears on its own timer (after the digits finish
  // flashing), not from a user action — so nothing else would land focus on
  // it. A user who has just watched the sequence and looked up to type
  // shouldn't have to click the field first.
  it('auto-focuses the recall input once the digit sequence finishes flashing', () => {
    const drill = {
      type: 'digit-span',
      config: { direction: 'forward', showMs: 400 },
      sequences: [{ digits: [7], length: 1 }],
    };
    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={vi.fn()}
        isTraining={false}
      />,
    );

    expect(screen.queryByRole('textbox', { name: 'Your answer' })).not.toBeInTheDocument();

    // 600ms pre-roll + 400ms shown + 200ms gap before the recall phase arms.
    act(() => {
      vi.advanceTimersByTime(1200);
    });

    const input = screen.getByRole('textbox', { name: 'Your answer' });
    expect(input).toHaveFocus();
  });
});

// Regression coverage for the reaction-time runner's timer/re-entrancy guards
// (dual armTimeoutRef/advanceTimeoutRef + advancingRef). These are documented
// in-code as deliberate race-condition mitigations but had no test coverage:
// a future edit that collapses the two timer refs back into one, or drops
// the advancingRef guard, would silently reintroduce a stale setPhase('go')
// leak or a double-recorded trial.

function makeSimpleDrill({ count = 1, delayMs = 1000 } = {}) {
  return {
    type: 'reaction-time',
    config: { mode: 'simple', count, minDelayMs: delayMs, maxDelayMs: delayMs, choices: 1 },
    trials: Array.from({ length: count }, () => ({ delayMs })),
  };
}

describe('ReactionTimeRunner race-condition guards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // These tests exercise the runner directly, so skip the first-run tutorial
    // gate (which would otherwise hold the runner behind a how-to card).
    markDrillTutorialSeen('reaction-time');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes the active choice with visible text and an accessible name', () => {
    const onComplete = vi.fn();
    const drill = {
      type: 'reaction-time',
      config: { mode: 'choice', choices: 3 },
      trials: [{ delayMs: 100, target: 1 }],
    };
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );

    expect(screen.queryByRole('button', { name: /target/i })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole('status')).toHaveTextContent('Target 2 — Go');
    const target = screen.getByRole('button', { name: 'Target 2 — Go' });
    expect(within(target).getByText('GO')).toBeVisible();
    for (const number of [1, 3]) {
      const distractor = screen.getByRole('button', { name: `Choice ${number}` });
      expect(within(distractor).queryByText('GO')).not.toBeInTheDocument();
    }

    act(() => vi.advanceTimersByTime(200));
    fireEvent.keyDown(window, { key: '2' });
    act(() => vi.advanceTimersByTime(500));
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      questions: [expect.objectContaining({ answered: 1, correct: true, responseMs: 200 })],
    }));
  });

  it('cancels the reveal timer on a false start so it cannot leak a stale GO into a later trial', () => {
    const onComplete = vi.fn();
    const drill = makeSimpleDrill({ count: 1, delayMs: 1000 });
    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    // Respond before the stimulus is revealed — a false start.
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /wait for the signal/i }));
    });
    expect(screen.getByText('Too soon!')).toBeInTheDocument();

    // The non-training advance delay is 500ms; this is the only trial, so it
    // finishes (calls onComplete) rather than arming a new trial.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    const result = onComplete.mock.calls[0][0];
    expect(result.questions).toHaveLength(1);
    expect(result.questions[0]).toMatchObject({ falseStart: true, correct: false, answered: null });

    // Advance past the ORIGINAL 1000ms reveal delay. If the reveal timer had
    // not been cancelled on the false start, its stale callback would fire
    // here and flip phase back to 'go' (rendering the GO! button) even
    // though the drill already completed.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole('button', { name: 'GO!' })).not.toBeInTheDocument();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('does not double-record a response when GO is clicked twice in rapid succession', () => {
    const onComplete = vi.fn();
    const drill = makeSimpleDrill({ count: 1, delayMs: 100 });
    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    // Let the stimulus reveal (phase -> 'go').
    act(() => {
      vi.advanceTimersByTime(100);
    });
    const goButton = screen.getByRole('button', { name: 'GO!' });

    // Fire two clicks back-to-back within the same synchronous block, before
    // React re-renders in response to the first. The advancingRef guard
    // (checked synchronously, not via state) must reject the second.
    act(() => {
      fireEvent.click(goButton);
      fireEvent.click(goButton);
    });

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].questions).toHaveLength(1);
  });

  it('ignores a keydown response once the result phase has already recorded an answer', () => {
    const onComplete = vi.fn();
    const drill = makeSimpleDrill({ count: 1, delayMs: 100 });
    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(100);
    });
    const goButton = screen.getByRole('button', { name: 'GO!' });

    act(() => {
      fireEvent.click(goButton);
      // A keyboard response racing in immediately after the click, before
      // the 'result' phase has rendered, must not record a second answer.
      fireEvent.keyDown(window, { code: 'Space', key: ' ' });
    });

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].questions).toHaveLength(1);
  });
});

// First-run tutorial gate: the timed cognitive drills flash a stimulus the
// instant they mount, so the first encounter of each type is held behind a
// how-to card and the runner (and its timers) only start on "Start drill".
describe('first-run tutorial gate', () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => window.localStorage.clear());

  const drill = makeSimpleDrill({ count: 1, delayMs: 1000 });

  it('shows the how-to card on the first encounter and does not mount the runner', () => {
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={vi.fn()} isTraining={false} />,
    );
    expect(screen.getByRole('button', { name: /start drill/i })).toBeInTheDocument();
    // Runner is held — its "Wait…" button is absent until Start is tapped.
    expect(screen.queryByRole('button', { name: /wait for the signal/i })).not.toBeInTheDocument();
    expect(hasSeenDrillTutorial('reaction-time')).toBe(false);
  });

  it('mounts the runner and marks the type seen after tapping Start', () => {
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={vi.fn()} isTraining={false} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /start drill/i }));
    expect(screen.getByRole('button', { name: /wait for the signal/i })).toBeInTheDocument();
    expect(hasSeenDrillTutorial('reaction-time')).toBe(true);
  });

  it('skips the card on later encounters of an already-seen type', () => {
    markDrillTutorialSeen('reaction-time');
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={vi.fn()} isTraining={false} />,
    );
    expect(screen.queryByRole('button', { name: /start drill/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /wait for the signal/i })).toBeInTheDocument();
  });
});

describe('executive-control runners', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    markDrillTutorialSeen('task-switching');
    markDrillTutorialSeen('go-no-go');
    markDrillTutorialSeen('flanker');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('task switching supports keyboard answers, visible instructions, and accessible live state', () => {
    const onComplete = vi.fn();
    render(<PostCognitiveDrillRunner
      drill={{
        type: 'task-switching',
        config: { cueStimulusIntervalMs: 100, responseDeadlineMs: 1000 },
        rules: [{ id: 'color', values: ['blue', 'orange'] }, { id: 'shape', values: ['circle', 'triangle'] }],
        trials: [{ rule: 'color', stimulus: { color: 'blue', shape: 'triangle' }, switched: false, incongruent: true }],
      }}
      drillIndex={0}
      drillCount={1}
      onComplete={onComplete}
      isTraining={false}
    />);
    expect(screen.getByText(/cued rule/i)).toBeInTheDocument();
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByLabelText('blue triangle')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    act(() => vi.advanceTimersByTime(250));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ type: 'task-switching', accuracy: 1, omissions: 0 });
  });

  it.each([
    ['Command+A', { key: 'a', metaKey: true }],
    ['Control+A', { key: 'a', ctrlKey: true }],
    ['Alt+Left', { key: 'ArrowLeft', altKey: true }],
    ['an auto-repeat', { key: 'd', repeat: true }],
    ['typing in a text field', { key: 'a' }, 'input'],
    ['an arrow in a modal dialog', { key: 'ArrowLeft' }, 'dialog'],
  ])('leaves %s alone during a binary-choice stimulus', (_label, event, targetType) => {
    const onComplete = vi.fn();
    const drill = {
      type: 'flanker',
      config: { responseDeadlineMs: 800 },
      trials: [{ target: 'right', flanker: 'left', congruent: false }],
    };
    render(
      <>
        <input aria-label="Other input" />
        {targetType === 'dialog' && <div role="dialog" aria-modal="true">Other dialog</div>}
        <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />
      </>,
    );

    const dispatchTarget = targetType === 'input' ? screen.getByRole('textbox') : window;
    expect(fireEvent.keyDown(dispatchTarget, event)).toBe(true);
    expect(screen.getByRole('button', { name: /right/i })).toBeEnabled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('go/no-go supports touch, advances withheld trials at the deadline, and records errors separately', () => {
    const onComplete = vi.fn();
    render(<PostCognitiveDrillRunner
      drill={{
        type: 'go-no-go',
        config: { stimulusMs: 100, responseDeadlineMs: 500 },
        trials: [{ kind: 'go', symbol: '●', tone: 'green' }, { kind: 'no-go', symbol: '■', tone: 'red' }],
      }}
      drillIndex={0}
      drillCount={1}
      onComplete={onComplete}
      isTraining={false}
    />);
    fireEvent.click(screen.getByRole('button', { name: 'filled circle' }));
    act(() => vi.advanceTimersByTime(251));
    expect(screen.getByRole('button', { name: 'filled square' })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(501));
    act(() => vi.advanceTimersByTime(251));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ hits: 1, correctRejections: 1, falseAlarms: 0, omissions: 0, accuracy: 1 });
  });

  it('flanker supports touch controls and ignores the distractor direction', () => {
    const onComplete = vi.fn();
    render(<PostCognitiveDrillRunner
      drill={{ type: 'flanker', config: { responseDeadlineMs: 800, flankerDistance: 1, flankerStrength: 3 }, trials: [{ target: 'right', flanker: 'left', congruent: false }] }}
      drillIndex={0}
      drillCount={1}
      onComplete={onComplete}
      isTraining={false}
    />);
    fireEvent.click(screen.getByRole('button', { name: /right/i }));
    act(() => vi.advanceTimersByTime(250));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ type: 'flanker', accuracy: 1, incongruentAccuracy: 1 });
  });

  it('cleans timers on early exit and can restart the same drill cleanly on resume', () => {
    const drill = { type: 'go-no-go', config: { stimulusMs: 200, responseDeadlineMs: 800 }, trials: [{ kind: 'go', symbol: '●', tone: 'green' }] };
    const abandoned = vi.fn();
    const first = render(<PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={abandoned} isTraining={false} />);
    first.unmount();
    act(() => vi.advanceTimersByTime(2000));
    expect(abandoned).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const resumed = vi.fn();
    render(<PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={resumed} isTraining={false} />);
    fireEvent.keyDown(window, { code: 'Space', key: ' ' });
    act(() => vi.advanceTimersByTime(250));
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(resumed.mock.calls[0][0].questions).toHaveLength(1);
  });
});

describe('n-back tutorial card', () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => window.localStorage.clear());

  it('renders the worked example stream with the match called out', () => {
    const drill = { type: 'n-back', config: { n: 2, stimulusMs: 1000 }, sequence: ['A', 'B', 'A'] };
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={vi.fn()} isTraining={false} />,
    );
    const { sequence } = buildNBackExample(2);
    expect(screen.getByText(/example — 2-back/i)).toBeInTheDocument();
    expect(screen.getByText('Match!')).toBeInTheDocument();
    expect(screen.getByText('2 steps back')).toBeInTheDocument();
    // Every example letter is on screen, in order.
    const strip = within(screen.getByRole('list', { name: /example letter stream/i }));
    const chips = strip.getAllByRole('listitem').map(li => li.textContent);
    expect(chips.map(text => text[0])).toEqual(sequence);
  });
});

// The voice widget binds a GLOBAL push-to-talk hotkey that defaults to Space —
// the same key these drills use to respond. Each Space-driven runner claims the
// key in the capture phase so the mic never opens mid-drill. Stand in for the
// widget with a bubble-phase window listener and assert it stays silent.
describe('Space-driven drills do not leak the key to the global voice hotkey', () => {
  const voiceHotkey = installVoiceHotkeySpy();

  beforeEach(() => {
    vi.useFakeTimers();
    markDrillTutorialSeen('n-back');
    markDrillTutorialSeen('go-no-go');
    markDrillTutorialSeen('reaction-time');
  });

  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
  });

  it('n-back swallows Space and still records the match', () => {
    const onComplete = vi.fn();
    const drill = { type: 'n-back', config: { n: 1, stimulusMs: 1000 }, sequence: ['A', 'A'] };
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );
    act(() => { vi.advanceTimersByTime(1900); }); // 800ms pre-roll + into the 2nd stimulus
    act(() => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }); });
    act(() => { vi.advanceTimersByTime(1000); });

    expect(voiceHotkey()).not.toHaveBeenCalled();
    expect(onComplete.mock.calls[0][0].questions).toEqual([
      expect.objectContaining({ index: 1, answered: 'match', correct: true }),
    ]);
  });

  it('go-no-go swallows Space and still records the go press', () => {
    const onComplete = vi.fn();
    const drill = {
      type: 'go-no-go',
      config: { stimulusMs: 200, responseDeadlineMs: 800 },
      trials: [{ kind: 'go', symbol: '●', tone: 'green' }],
    };
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );
    act(() => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }); });
    act(() => { vi.advanceTimersByTime(250); });

    expect(voiceHotkey()).not.toHaveBeenCalled();
    expect(onComplete.mock.calls[0][0].questions).toHaveLength(1);
  });

  it('simple reaction-time swallows Space and still records the response', () => {
    const onComplete = vi.fn();
    const drill = makeSimpleDrill({ count: 1, delayMs: 100 });
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );
    act(() => { vi.advanceTimersByTime(100); });
    act(() => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }); });
    act(() => { vi.advanceTimersByTime(500); });

    expect(voiceHotkey()).not.toHaveBeenCalled();
    expect(onComplete.mock.calls[0][0].questions).toHaveLength(1);
  });

  it('reaction-time keeps claiming Space through the between-trials result phase', () => {
    const onComplete = vi.fn();
    const drill = makeSimpleDrill({ count: 2, delayMs: 100 });
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={2} onComplete={onComplete} isTraining={false} />,
    );
    act(() => { vi.advanceTimersByTime(100); });
    act(() => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }); }); // records trial 1
    // Now in the 500ms result phase: a second press must NOT record anything,
    // and must NOT reach the voice hotkey either.
    act(() => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }); });
    expect(voiceHotkey()).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(600); });
    act(() => { fireEvent.keyDown(document.body, { code: 'Space', key: ' ' }); });
    act(() => { vi.advanceTimersByTime(600); });
    expect(voiceHotkey()).not.toHaveBeenCalled();
    expect(onComplete.mock.calls[0][0].questions).toHaveLength(2);
  });

  // Space on a focused button belongs to the browser (#4748), so a mouse click
  // that parked focus on the on-screen response button would take the drill's
  // key over — and native activation fires on keyUP, inflating a scored
  // reaction time. The runner therefore refuses pointer focus for every button
  // on the surface. jsdom doesn't implement click-to-focus, so the cancelled
  // mousedown (which is what suppresses the focus in a real browser) is the
  // observable here.
  it('refuses pointer focus on the on-screen Match button, so Space stays the scored path', () => {
    const drill = { type: 'n-back', config: { n: 1, stimulusMs: 1000 }, sequence: ['A', 'A'] };
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={vi.fn()} isTraining={false} />,
    );
    act(() => { vi.advanceTimersByTime(1900); }); // into the 2nd stimulus, so Match is enabled
    const match = screen.getByRole('button', { name: 'Match' });
    expect(match).toBeEnabled();

    // fireEvent returns false when the event was canceled.
    expect(fireEvent.mouseDown(match)).toBe(false);
  });

  it('lets an unrelated key through — this is not a blanket keyboard trap', () => {
    const drill = { type: 'n-back', config: { n: 1, stimulusMs: 1000 }, sequence: ['A', 'A'] };
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={vi.fn()} isTraining={false} />,
    );
    act(() => { fireEvent.keyDown(document.body, { code: 'KeyJ', key: 'j' }); });
    expect(voiceHotkey()).toHaveBeenCalledTimes(1);
  });
});

describe('MultipleChoiceRunner (stroop and mental-rotation)', () => {
  const STROOP_OPTIONS = [
    { name: 'red', hex: '#ef4444' },
    { name: 'blue', hex: '#3b82f6' },
    { name: 'green', hex: '#22c55e' },
  ];

  const makeStroopDrill = (overrides = {}) => ({
    type: 'stroop',
    config: { count: 2 },
    options: STROOP_OPTIONS,
    trials: [
      { word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' },
      { word: 'BLUE', inkColor: 'green', inkHex: '#22c55e' },
    ],
    ...overrides,
  });

  const makeRotationDrill = (overrides = {}) => ({
    type: 'mental-rotation',
    config: { gridSize: 4, count: 2 },
    trials: [
      {
        shape: 'L',
        target: [[0, 0], [0, 1], [1, 1]],
        options: [
          [[1, 0], [1, 1], [0, 1]],
          [[0, 1], [1, 1], [1, 0]],
        ],
        correctIndex: 1,
      },
      {
        shape: 'T',
        target: [[0, 0], [1, 0], [2, 0], [1, 1]],
        options: [
          [[0, 0], [0, 1], [0, 2], [1, 1]],
          [[1, 0], [1, 1], [1, 2], [0, 1]],
        ],
        correctIndex: 0,
      },
    ],
    ...overrides,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    markDrillTutorialSeen('stroop');
    markDrillTutorialSeen('mental-rotation');
  });

  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
  });

  it('stroop completes via click answers with exact onComplete payload and progress label', () => {
    const onComplete = vi.fn();
    const drill = makeStroopDrill();
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );

    expect(screen.getByRole('progressbar', { name: 'Stroop trial progress' })).toBeInTheDocument();
    expect(screen.getByText('RED')).toBeInTheDocument();

    vi.advanceTimersByTime(300);
    fireEvent.click(screen.getByRole('button', { name: /blue/i }));
    expect(screen.getByText('BLUE')).toBeInTheDocument();

    vi.advanceTimersByTime(500);
    fireEvent.click(screen.getByRole('button', { name: /red/i }));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({
      module: 'cognitive',
      type: 'stroop',
      config: drill.config,
      drillData: drill,
      questions: [
        { prompt: 'RED', index: 0, expected: 'blue', answered: 'blue', correct: true, responseMs: 300 },
        { prompt: 'BLUE', index: 1, expected: 'green', answered: 'red', correct: false, responseMs: 500 },
      ],
      score: 50,
      totalMs: 800,
    });
  });

  it('stroop supports number keys 1..N and ignores modified or text-input keys', () => {
    const onComplete = vi.fn();
    const drill = makeStroopDrill();
    render(
      <>
        <input aria-label="Other input" />
        <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />
      </>,
    );

    // Ignored global keys must not submit an answer.
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: '2' });
    expect(screen.getByText('RED')).toBeInTheDocument();
    expect(onComplete).not.toHaveBeenCalled();

    // Valid number keys pick options 2 (blue) and 3 (green).
    vi.advanceTimersByTime(200);
    fireEvent.keyDown(window, { key: '2' });
    expect(screen.getByText('BLUE')).toBeInTheDocument();

    vi.advanceTimersByTime(250);
    fireEvent.keyDown(window, { key: '3' });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({
      type: 'stroop',
      score: 100,
      questions: [
        expect.objectContaining({ index: 0, answered: 'blue', correct: true }),
        expect.objectContaining({ index: 1, answered: 'green', correct: true }),
      ],
    });
  });

  it('stroop training mode shows ink feedback and advances on Enter acknowledgement', () => {
    const onComplete = vi.fn();
    const drill = makeStroopDrill();
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining />,
    );

    // Pick wrong color (red instead of blue) on trial 1.
    fireEvent.click(screen.getByRole('button', { name: /red/i }));
    expect(screen.getByRole('status')).toHaveTextContent('Ink was blue');
    expect(screen.queryByRole('group', { name: 'Answers' })).not.toBeInTheDocument();
    expect(onComplete).not.toHaveBeenCalled();

    // Number keys are ignored while feedback is shown; Enter acknowledges.
    fireEvent.keyDown(window, { key: '2' });
    expect(screen.getByRole('status')).toHaveTextContent('Ink was blue');
    fireEvent.keyDown(window, { key: 'Enter' });

    // Pick right color (green) on trial 2.
    expect(screen.getByText('BLUE')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: '3' });
    expect(screen.getByRole('status')).toHaveTextContent('Correct');
    expect(onComplete).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].score).toBe(50);
  });

  it('mental rotation completes via clicks and number keys with exact onComplete payload and progress label', () => {
    const onComplete = vi.fn();
    const drill = makeRotationDrill();
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );

    expect(screen.getByRole('progressbar', { name: 'Mental rotation trial progress' })).toBeInTheDocument();
    const buttons = within(screen.getByRole('group', { name: 'Answers' })).getAllByRole('button');
    expect(buttons).toHaveLength(2);

    vi.advanceTimersByTime(400);
    fireEvent.click(buttons[1]); // correctIndex 1

    vi.advanceTimersByTime(350);
    fireEvent.keyDown(window, { key: '1' }); // correctIndex 0

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({
      module: 'cognitive',
      type: 'mental-rotation',
      config: drill.config,
      drillData: drill,
      questions: [
        { prompt: 'shape L', index: 0, expected: 1, answered: 1, correct: true, responseMs: 400 },
        { prompt: 'shape T', index: 1, expected: 0, answered: 0, correct: true, responseMs: 350 },
      ],
      score: 100,
      totalMs: 750,
    });
  });

  it('mental rotation training mode shows option feedback and advances on Enter acknowledgement', () => {
    const onComplete = vi.fn();
    const drill = makeRotationDrill();
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining />,
    );

    // Pick wrong option (index 0 instead of 1) on trial 1.
    fireEvent.keyDown(window, { key: '1' });
    expect(screen.getByRole('status')).toHaveTextContent('Option 2 was the match');
    expect(onComplete).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Enter' });

    // Pick right option (index 0) on trial 2.
    fireEvent.keyDown(window, { key: '1' });
    expect(screen.getByRole('status')).toHaveTextContent('Correct');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].score).toBe(50);
  });

  it('guards against synchronous double-submission on rapid clicks', () => {
    const onComplete = vi.fn();
    const drill = makeStroopDrill({
      trials: [{ word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' }],
    });
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );

    const blueBtn = screen.getByRole('button', { name: /blue/i });
    act(() => {
      fireEvent.click(blueBtn);
      fireEvent.click(blueBtn);
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].questions).toHaveLength(1);
  });

  it.each([
    ['stroop', makeStroopDrill({ trials: [] })],
    ['mental-rotation', makeRotationDrill({ trials: [] })],
  ])('hides answer buttons and ignores keydown when %s has empty trials', (_type, drill) => {
    const onComplete = vi.fn();
    render(
      <PostCognitiveDrillRunner drill={drill} drillIndex={0} drillCount={1} onComplete={onComplete} isTraining={false} />,
    );

    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Answers' })).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);

    expect(() => fireEvent.keyDown(window, { key: '1' })).not.toThrow();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('handles empty options arrays without throwing on keydown', () => {
    const onComplete = vi.fn();
    render(
      <PostCognitiveDrillRunner
        drill={makeStroopDrill({ options: [] })}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    expect(within(screen.getByRole('group', { name: 'Answers' })).queryAllByRole('button')).toHaveLength(0);
    expect(() => fireEvent.keyDown(window, { key: '1' })).not.toThrow();
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe('PostCognitiveDrillRunner — mid-drill Finish & save', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    for (const type of ['stroop', 'schulte-table', 'digit-span', 'reaction-time', 'flanker', 'go-no-go']) {
      markDrillTutorialSeen(type);
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stroop: hides Finish & save before trial 1, then pads remaining trials as unanswered on click', () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'stroop',
      config: { count: 3 },
      options: [
        { name: 'red', hex: '#ef4444' },
        { name: 'blue', hex: '#3b82f6' },
      ],
      trials: [
        { word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' },
        { word: 'BLUE', inkColor: 'red', inkHex: '#ef4444' },
        { word: 'RED', inkColor: 'red', inkHex: '#ef4444' },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={2}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /blue/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    const result = onFinishEarly.mock.calls[0][0];
    expect(result).toMatchObject({ module: 'cognitive', type: 'stroop' });
    expect(result.questions).toHaveLength(3);
    expect(result.questions[0]).toMatchObject({ index: 0, answered: 'blue', correct: true });
    expect(result.questions[1]).toMatchObject({ index: 1, answered: null, correct: false, responseMs: 0 });
    expect(result.questions[2]).toMatchObject({ index: 2, answered: null, correct: false, responseMs: 0 });
  });

  it('schulte-table: reveals Finish & save after finding 1 and emits partial click stream without fake errors', () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'schulte-table',
      config: { size: 2 },
      cells: [2, 1, 4, 3],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly.mock.calls[0][0]).toMatchObject({
      module: 'cognitive',
      type: 'schulte-table',
      answeredCount: 1,
      totalCount: 4,
      errorCount: 0,
      completion: 0.25,
    });
  });

  it('reaction-time: pads remaining trials as unanswered and cancels pending advance timers', () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'reaction-time',
      config: { mode: 'simple', count: 3 },
      trials: [{ delayMs: 500 }, { delayMs: 500 }, { delayMs: 500 }],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.click(screen.getByRole('button', { name: 'GO!' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    act(() => { vi.advanceTimersByTime(5000); });
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    const result = onFinishEarly.mock.calls[0][0];
    expect(result.questions).toHaveLength(3);
    expect(result.questions[0]).toMatchObject({ index: 0, answered: 'react', correct: true });
    expect(result.questions[1]).toMatchObject({ index: 1, answered: null, correct: false, falseStart: false, responseMs: 0 });
    expect(result.questions[2]).toMatchObject({ index: 2, answered: null, correct: false, falseStart: false, responseMs: 0 });
  });

  it('never renders Finish & save in benchmark mode', () => {
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'schulte-table',
      config: { size: 2 },
      cells: [2, 1, 4, 3],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={vi.fn()}
        onFinishEarly={onFinishEarly}
        benchmark={{ formId: 'a', protocolVersion: 1 }}
        isTraining={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '1' }));
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();
  });

  it('shows Finish & save on DrillTutorialGate when hasCompletedDrills is true and hides it on drill 1 or benchmark', () => {
    localStorage.clear();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'reaction-time',
      config: { mode: 'simple', count: 2 },
      trials: [{ delayMs: 500 }, { delayMs: 500 }],
    };

    const { rerender } = render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={2}
        onComplete={vi.fn()}
        onFinishEarly={onFinishEarly}
        hasCompletedDrills={false}
        isTraining={false}
      />,
    );
    expect(screen.getByRole('button', { name: /start drill/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    rerender(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={1}
        drillCount={2}
        onComplete={vi.fn()}
        onFinishEarly={onFinishEarly}
        hasCompletedDrills
        benchmark={{ formId: 'a', protocolVersion: 1 }}
        isTraining={false}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    rerender(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={1}
        drillCount={2}
        onComplete={vi.fn()}
        onFinishEarly={onFinishEarly}
        hasCompletedDrills
        isTraining={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly).toHaveBeenCalledWith();
  });

  it.each([
    ['task-switching (BinaryChoiceRunner)', {
      type: 'task-switching',
      config: { cueStimulusIntervalMs: 300, responseDeadlineMs: 800 },
      rules: [{ id: 'color', values: ['Blue', 'Orange'] }],
      trials: [{ rule: 'color', stimulus: { color: 'blue', shape: 'circle', fill: 'solid' }, switched: false }],
    }],
    ['digit-span (DigitSpanRunner)', {
      type: 'digit-span',
      config: { direction: 'forward', showMs: 300 },
      sequences: [{ digits: [4, 7], length: 2 }],
    }],
    ['go-no-go (GoNoGoRunner)', {
      type: 'go-no-go',
      config: { stimulusMs: 300, responseDeadlineMs: 800 },
      trials: [{ kind: 'go', symbol: '●', tone: 'green' }],
    }],
    ['stroop (MultipleChoiceRunner)', {
      type: 'stroop',
      config: { count: 2 },
      options: [{ name: 'red', hex: '#ef4444' }, { name: 'blue', hex: '#3b82f6' }],
      trials: [{ word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' }],
    }],
    ['n-back (NBackRunner)', {
      type: 'n-back',
      config: { n: 2, stimulusMs: 1000 },
      sequence: ['A', 'B', 'A', 'C'],
    }],
    ['reaction-time (ReactionTimeRunner)', {
      type: 'reaction-time',
      config: { mode: 'simple', count: 2 },
      trials: [{ delayMs: 500 }, { delayMs: 500 }],
    }],
    ['schulte-table (SchulteTableRunner)', {
      type: 'schulte-table',
      config: { size: 2 },
      cells: [2, 1, 4, 3],
    }],
  ])('%s: enables Finish & save at zero trials when hasCompletedDrills is true, clears timers, and calls onFinishEarly() with no payload', (_label, drill) => {
    markDrillTutorialSeen(drill.type);
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={1}
        drillCount={2}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        hasCompletedDrills
        isTraining={false}
      />,
    );

    const finishButtons = screen.getAllByRole('button', { name: 'Finish & save' });
    expect(finishButtons).toHaveLength(1);
    fireEvent.click(finishButtons[0]);

    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(10000); });
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly).toHaveBeenCalledWith();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('schulte-table: skips saving a 0% drill when only wrong clicks happened before finding #1 on Finish & save', () => {
    markDrillTutorialSeen('schulte-table');
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'schulte-table',
      config: { size: 2 },
      cells: [2, 1, 4, 3],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={1}
        drillCount={2}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        hasCompletedDrills
        isTraining={false}
      />,
    );

    // Click wrong cell (2) before finding #1, then finish early.
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(vi.getTimerCount()).toBe(0);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly).toHaveBeenCalledWith();
  });

  it('schulte-table: still submits partial drill result when user misclicks and then finds #1 before Finish & save', () => {
    markDrillTutorialSeen('schulte-table');
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'schulte-table',
      config: { size: 2 },
      cells: [2, 1, 4, 3],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={1}
        drillCount={2}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        hasCompletedDrills
        isTraining={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(vi.getTimerCount()).toBe(0);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly.mock.calls[0][0]).toMatchObject({
      type: 'schulte-table',
      module: 'cognitive',
      answeredCount: 1,
      totalCount: 4,
      errorCount: 1,
      completion: 0.25,
    });
    expect(onFinishEarly.mock.calls[0][0].questions).toHaveLength(2);
  });

  it('flanker: cancels pending advance timer on Finish & save and submits partial results once', () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'flanker',
      config: { responseDeadlineMs: 800 },
      trials: [
        { target: 'left', flanker: 'left', congruent: true },
        { target: 'right', flanker: 'left', congruent: false },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /left/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly.mock.calls[0][0].questions).toHaveLength(1);
  });

  it('digit-span: cancels pending reveal timers on Finish & save and pads remaining sequences', () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'digit-span',
      config: { direction: 'forward', showMs: 400 },
      sequences: [
        { digits: [7], length: 1 },
        { digits: [3, 9], length: 2 },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />,
    );

    act(() => { vi.advanceTimersByTime(1200); });
    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), { target: { value: '7' } });
    fireEvent.submit(screen.getByRole('textbox', { name: 'Your answer' }).closest('form'));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly.mock.calls[0][0].questions).toEqual([
      expect.objectContaining({ index: 0, answered: '7', correct: true }),
      expect.objectContaining({ index: 1, answered: null, correct: false }),
    ]);
  });

  it('n-back: cancels pending stimulus timers on Finish & save and emits only reached trials once', () => {
    markDrillTutorialSeen('n-back');
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'n-back',
      config: { n: 1, stimulusMs: 1000 },
      sequence: ['A', 'A', 'B', 'C'],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />,
    );

    act(() => { vi.advanceTimersByTime(1900); });
    fireEvent.click(screen.getByRole('button', { name: 'Match' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly.mock.calls[0][0].questions).toHaveLength(1);
    expect(onFinishEarly.mock.calls[0][0].questions[0]).toMatchObject({ index: 1, answered: 'match', correct: true });
  });

  it('n-back: slices Finish & save payload to completed decisions when current stimulus is unanswered', () => {
    markDrillTutorialSeen('n-back');
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();
    // n=2 with 22 letters -> 20 planned decisions (indices 2..21).
    const sequence = [
      'A', 'B', 'A', 'C', 'A', 'D', 'E', 'F', 'G', 'H', 'I',
      'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T',
    ];
    const drill = {
      type: 'n-back',
      config: { n: 2, stimulusMs: 1000 },
      sequence,
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />,
    );

    // Pre-roll 800ms -> pos=0; +1000 -> pos=1; +1000 -> pos=2 (target);
    // +1000 -> pos=3 (non-target); +1000 -> pos=4 (target); +1000 -> pos=5 (unanswered).
    act(() => { vi.advanceTimersByTime(800 + 2 * 1000 + 100); });
    fireEvent.click(screen.getByRole('button', { name: 'Match' })); // hit at index 2
    act(() => { vi.advanceTimersByTime(2 * 1000); }); // advance through index 3 to index 4
    fireEvent.click(screen.getByRole('button', { name: 'Match' })); // hit at index 4
    act(() => { vi.advanceTimersByTime(1000); }); // advance to index 5 (3 decisions completed)
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(vi.getTimerCount()).toBe(0);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    const payload = onFinishEarly.mock.calls[0][0];
    expect(payload.questions.map(q => q.index)).toEqual([2, 3, 4]);
    expect(payload.questions[0]).toMatchObject({ index: 2, answered: 'match', correct: true });
    expect(payload.questions[1]).toMatchObject({ index: 3, answered: null, correct: true });
    expect(payload.questions[2]).toMatchObject({ index: 4, answered: 'match', correct: true });
  });

  it('schulte-table: clears pending miss-flash timer on unmount', () => {
    const onComplete = vi.fn();
    const drill = {
      type: 'schulte-table',
      config: { size: 2 },
      cells: [2, 1, 4, 3],
    };

    const view = render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(500); });
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe('BinaryChoiceRunner wrong-answer feedback copy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    markDrillTutorialSeen('task-switching');
    markDrillTutorialSeen('flanker');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the cued rule and expected attribute value on Task Switching misses while preserving left/right scoring', () => {
    const onComplete = vi.fn();
    const drill = {
      type: 'task-switching',
      config: { cueStimulusIntervalMs: 200, responseDeadlineMs: 2000 },
      rules: [
        { id: 'color', values: ['blue', 'orange'] },
        { id: 'shape', values: ['circle', 'triangle'] },
      ],
      trials: [
        { rule: 'color', stimulus: { color: 'blue', shape: 'triangle' }, switched: false, incongruent: true },
        { rule: 'shape', stimulus: { color: 'blue', shape: 'triangle' }, switched: true, incongruent: true },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    // Reveal trial 1 (rule: color -> expected 'blue' / 'left') and answer wrong ('right').
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Rule (color): blue');
    expect(status).not.toHaveTextContent('Center answer:');

    // Advance to trial 2 (rule: shape -> expected 'triangle' / 'right') and answer wrong ('left').
    act(() => { vi.advanceTimersByTime(250); });
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(screen.getByRole('status')).toHaveTextContent('Rule (shape): triangle');
    expect(screen.getByRole('status')).not.toHaveTextContent('Center answer:');

    act(() => { vi.advanceTimersByTime(250); });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].questions).toEqual([
      expect.objectContaining({ index: 0, expected: 'left', answered: 'right', correct: false, rule: 'color' }),
      expect.objectContaining({ index: 1, expected: 'right', answered: 'left', correct: false, rule: 'shape' }),
    ]);
  });

  it('keeps Center answer copy on Flanker misses', () => {
    const onComplete = vi.fn();
    const drill = {
      type: 'flanker',
      config: { flankerDistance: 2, flankerStrength: 2, responseDeadlineMs: 1600 },
      trials: [
        { target: 'left', flanker: 'right', congruent: false },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />,
    );

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toHaveTextContent('Center answer: left');

    act(() => { vi.advanceTimersByTime(250); });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].questions[0]).toMatchObject({
      expected: 'left',
      answered: 'right',
      correct: false,
    });
  });

  it('defers onPracticeStart past DrillTutorialGate until the first recorded trial response', () => {
    localStorage.clear();
    const onComplete = vi.fn();
    const onPracticeStart = vi.fn();
    const drill = {
      type: 'stroop',
      config: { count: 2 },
      options: [
        { name: 'red', hex: '#ef4444' },
        { name: 'blue', hex: '#3b82f6' },
      ],
      trials: [
        { word: 'BLUE', inkColor: 'red', inkHex: '#ef4444' },
        { word: 'RED', inkColor: 'blue', inkHex: '#3b82f6' },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onPracticeStart={onPracticeStart}
        isTraining={false}
      />,
    );

    expect(screen.getByRole('button', { name: 'Start drill' })).toBeInTheDocument();
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Start drill' }));
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /red/i }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /blue/i }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('never fires onPracticeStart when a timed cognitive drill expires with zero user answers', () => {
    markDrillTutorialSeen('flanker');
    const onComplete = vi.fn();
    const onPracticeStart = vi.fn();
    const drill = {
      type: 'flanker',
      config: { flankerDistance: 2, flankerStrength: 2, responseDeadlineMs: 1000 },
      trials: [
        { target: 'left', flanker: 'right', congruent: false },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        onPracticeStart={onPracticeStart}
        isTraining={false}
      />,
    );

    act(() => { vi.advanceTimersByTime(1000); });
    act(() => { vi.advanceTimersByTime(250); });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onPracticeStart).not.toHaveBeenCalled();
  });
});

describe('Cognitive drill training feedback Enter guard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    markDrillTutorialSeen('digit-span');
    markDrillTutorialSeen('stroop');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets Enter reach a focused Finish & save button in DigitSpanRunner training feedback while advancing from neutral focus', () => {
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'digit-span',
      config: { direction: 'forward', showMs: 200 },
      sequences: [
        { digits: [7], length: 1 },
        { digits: [4, 9], length: 2 },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={2}
        onComplete={vi.fn()}
        onFinishEarly={onFinishEarly}
        isTraining
      />,
    );

    // Wait for single-digit sequence to finish flashing (pre-roll + showMs).
    act(() => { vi.advanceTimersByTime(1000); });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '7' } });
    fireEvent.submit(input.closest('form'));

    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    finishBtn.focus();
    const btnEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    finishBtn.dispatchEvent(btnEvent);
    expect(btnEvent.defaultPrevented).toBe(false);
    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument();

    // Neutral focus on document.body advances to sequence 2.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  });

  it('lets Enter reach a focused Finish & save button in MultipleChoiceRunner training feedback while advancing from neutral focus', () => {
    const onFinishEarly = vi.fn();
    const drill = {
      type: 'stroop',
      config: { count: 2 },
      options: [
        { name: 'red', hex: '#ef4444' },
        { name: 'blue', hex: '#3b82f6' },
      ],
      trials: [
        { word: 'RED', inkColor: 'blue' },
        { word: 'GREEN', inkColor: 'red' },
      ],
    };

    render(
      <PostCognitiveDrillRunner
        drill={drill}
        drillIndex={0}
        drillCount={2}
        onComplete={vi.fn()}
        onFinishEarly={onFinishEarly}
        isTraining
      />,
    );

    // Answer trial 1 via number key or button click to enter training feedback.
    fireEvent.click(screen.getByRole('button', { name: /blue/i }));

    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    finishBtn.focus();
    const btnEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    finishBtn.dispatchEvent(btnEvent);
    expect(btnEvent.defaultPrevented).toBe(false);
    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument();

    // Neutral focus on document.body advances to trial 2.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
    expect(screen.getByText('Trial 2 of 2')).toBeInTheDocument();
  });
});
