import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import PostDrillRunner from './PostDrillRunner';

describe('PostDrillRunner Powers training feedback', () => {
  it('teaches the named mental path after a missed Powers answer', () => {
    render(<PostDrillRunner session={{
      currentDrill: { type: 'powers', questions: [{ prompt: '2^13', expected: 8192 }], timeLimitSec: 90 },
      currentQuestionIndex: 0,
      currentDrillIndex: 0,
      drillCount: 1,
      state: 'drilling',
      isTraining: true,
      lastAnswer: { prompt: '2^13', expected: 8192, answered: 4096, correct: false },
      submitAnswer: vi.fn(),
      skipQuestion: vi.fn(),
      acknowledgeAnswer: vi.fn(),
      timeExpired: vi.fn(),
    }} />);

    expect(screen.getByText('Double up from 2^10')).toBeInTheDocument();
    expect(screen.getByText('× 2 → 2^13 = 8,192')).toBeInTheDocument();
  });
});

describe('PostDrillRunner Applied Numeracy', () => {
  it('uses a mobile-friendly unit input and explains the method after an answer', () => {
    render(<PostDrillRunner session={{
      currentDrill: { type: 'applied-numeracy', questions: [{ prompt: 'Convert 1.5 km to m.' }], timeLimitSec: 90 },
      currentQuestionIndex: 0,
      currentDrillIndex: 0,
      drillCount: 1,
      state: 'drilling',
      isTraining: true,
      lastAnswer: {
        prompt: 'Convert 1.5 km to m.', expected: '1500 m', answered: '1.5 km', correct: true,
        method: 'Use 1 km = 1000 m, then multiply 1.5 by 1000.',
      },
      submitAnswer: vi.fn(),
      skipQuestion: vi.fn(),
      acknowledgeAnswer: vi.fn(),
      timeExpired: vi.fn(),
    }} />);

    const progress = screen.getByRole('progressbar', { name: 'Question progress' });
    expect(progress).toHaveAttribute('aria-valuenow', '100');
    expect(progress).toHaveAttribute('aria-valuetext', 'Question 1 of 1 · 100%');
    expect(screen.getByText('Shortest method')).toBeInTheDocument();
    expect(screen.getByText(/1 km = 1000 m/)).toBeInTheDocument();

    render(<PostDrillRunner session={{
      currentDrill: { type: 'applied-numeracy', questions: [{ prompt: 'Convert 1.5 km to m.' }], timeLimitSec: 90 },
      currentQuestionIndex: 0,
      currentDrillIndex: 0,
      drillCount: 1,
      state: 'drilling',
      isTraining: false,
      lastAnswer: null,
      submitAnswer: vi.fn(),
      skipQuestion: vi.fn(),
      acknowledgeAnswer: vi.fn(),
      timeExpired: vi.fn(),
    }} />);

    const input = screen.getByLabelText('Your numeric answer');
    expect(input).toHaveAttribute('type', 'text');
    expect(input).toHaveAttribute('inputmode', 'decimal');
  });
});

describe('PostDrillRunner multi-blank recall', () => {
  it('renders one labeled input per blank and submits indexed values', () => {
    const submitAnswer = vi.fn();
    render(<PostDrillRunner session={{
      currentDrill: {
        type: 'memory-fill-blank',
        questions: [{
          prompt: 'The ____ ____',
          answers: [
            { index: 1, word: 'quick' },
            { index: 2, word: 'fox' },
          ],
        }],
        timeLimitSec: 60,
      },
      currentQuestionIndex: 0,
      currentDrillIndex: 0,
      drillCount: 1,
      state: 'drilling',
      isTraining: false,
      lastAnswer: null,
      submitAnswer,
      skipQuestion: vi.fn(),
      acknowledgeAnswer: vi.fn(),
      timeExpired: vi.fn(),
    }} />);

    expect(screen.getByLabelText('Blank 1')).toBeInTheDocument();
    expect(screen.getByLabelText('Blank 2')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Blank 2'), { target: { value: 'fox' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));

    expect(submitAnswer).toHaveBeenCalledWith([
      { index: 1, value: null },
      { index: 2, value: 'fox' },
    ]);
  });
});

describe('PostDrillRunner estimation precision', () => {
  const estimationSession = (overrides = {}) => ({
    currentDrill: {
      type: 'estimation',
      config: { count: 5, tolerancePct: 10 },
      questions: [{ prompt: '925 - 309', expected: 616 }],
      timeLimitSec: 120,
    },
    currentQuestionIndex: 0,
    currentDrillIndex: 0,
    drillCount: 1,
    state: 'drilling',
    isTraining: false,
    lastAnswer: null,
    submitAnswer: vi.fn(),
    skipQuestion: vi.fn(),
    acknowledgeAnswer: vi.fn(),
    timeExpired: vi.fn(),
    ...overrides,
  });

  it('states the tolerance and the precision it implies beside the question', () => {
    render(<PostDrillRunner session={estimationSession()} />);

    expect(screen.getByText('Within 10% counts — 2 significant figures is close enough')).toBeInTheDocument();
    expect(screen.getByLabelText('Your estimate')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Estimate')).toBeInTheDocument();
  });

  it('tracks a tightened tolerance rather than hardcoding the default band', () => {
    render(<PostDrillRunner session={estimationSession({
      currentDrill: {
        type: 'estimation',
        config: { count: 5, tolerancePct: 3 },
        questions: [{ prompt: '925 - 309', expected: 616 }],
        timeLimitSec: 120,
      },
    })} />);

    expect(screen.getByText('Within 3% counts — 3 significant figures is close enough')).toBeInTheDocument();
  });

  it('repeats the rule with the answer key so a near miss reads as a near miss', () => {
    render(<PostDrillRunner session={estimationSession({
      isTraining: true,
      lastAnswer: { prompt: '925 - 309', expected: 616, answered: 500, correct: false },
    })} />);

    expect(screen.getByText('616')).toBeInTheDocument();
    expect(screen.getByText('Within 10% counts — 2 significant figures is close enough')).toBeInTheDocument();
  });

  it('leaves an exactly-graded drill alone', () => {
    render(<PostDrillRunner session={estimationSession({
      currentDrill: {
        type: 'multiplication',
        config: { count: 5 },
        questions: [{ prompt: '12 x 13', expected: 156 }],
        timeLimitSec: 120,
      },
    })} />);

    expect(screen.queryByText(/significant figure/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
  });
});

describe('PostDrillRunner training verdict accessibility', () => {
  it('moves focus to a status region carrying the verdict instead of dropping it to the body', () => {
    render(<PostDrillRunner session={{
      currentDrill: { type: 'multiplication', config: { count: 5 }, questions: [{ prompt: '12 x 13', expected: 156 }], timeLimitSec: 120 },
      currentQuestionIndex: 0,
      currentDrillIndex: 0,
      drillCount: 1,
      state: 'drilling',
      isTraining: true,
      lastAnswer: { prompt: '12 x 13', expected: 156, answered: 100, correct: false },
      submitAnswer: vi.fn(),
      skipQuestion: vi.fn(),
      acknowledgeAnswer: vi.fn(),
      timeExpired: vi.fn(),
    }} />);

    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveTextContent('Expected');
    expect(region).toHaveTextContent('156');
    expect(document.activeElement).toBe(region);
  });
});

describe('PostDrillRunner countdown resume', () => {
  const session = (drillStartedAt, timeExpired = vi.fn()) => ({
    currentDrill: { type: 'multiplication', questions: [{ prompt: '2 x 3', expected: 6 }], timeLimitSec: 120 },
    currentQuestionIndex: 0, currentDrillIndex: 0, drillCount: 1, state: 'drilling', isTraining: false,
    lastAnswer: null, submitAnswer: vi.fn(), skipQuestion: vi.fn(), acknowledgeAnswer: vi.fn(),
    timeExpired, drillStartedAt,
  });

  it('shows the remaining time from the restored drill start', () => {
    const { container } = render(<PostDrillRunner session={session(Date.now() - 30000)} />);
    expect(container.textContent).toMatch(/(89|90)s remaining/);
  });

  it('expires at once when the time ran out during a reload', () => {
    const timeExpired = vi.fn();
    render(<PostDrillRunner session={session(Date.now() - 130000, timeExpired)} />);
    expect(timeExpired).toHaveBeenCalledTimes(1);
  });
});

describe('PostDrillRunner Learn cards', () => {
  const session = (overrides = {}) => ({
    currentDrill: { type: 'learn-cards', selfPaced: true, questions: [{ prompt: 'Prompt one', promptLabel: 'Example deck', expected: 'Alpha', cardId: 'card-1' }] },
    currentQuestionIndex: 0, currentDrillIndex: 0, drillCount: 1, state: 'drilling', isTraining: false, lastAnswer: null,
    submitAnswer: vi.fn(), skipQuestion: vi.fn(), acknowledgeAnswer: vi.fn(), timeExpired: vi.fn(),
    // Long past any default limit: an untimed drill must not expire.
    drillStartedAt: Date.now() - 60 * 60 * 1000,
    ...overrides,
  });

  it('asks without a timer, even in a scored session', () => {
    const props = session();
    render(<PostDrillRunner session={props} />);
    expect(props.timeExpired).not.toHaveBeenCalled();
    expect(screen.queryByRole('progressbar', { name: 'Time remaining' })).toBeNull();
    const input = screen.getByLabelText('Your answer');
    expect(input).toHaveAttribute('type', 'text');
    fireEvent.change(input, { target: { value: 'alpha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(props.submitAnswer).toHaveBeenCalledWith('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Show the answer' }));
    expect(props.skipQuestion).toHaveBeenCalled();
  });

  it('shows the right answer once after a miss', () => {
    render(<PostDrillRunner session={session({ lastAnswer: { prompt: 'Prompt one', expected: 'Alpha', answered: null, correct: false } })} />);
    expect(screen.getAllByText(/Alpha/)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument();
  });

  it('shows a card color before and after the answer without naming it', () => {
    const color = '#008080';
    const { rerender } = render(<PostDrillRunner session={session({ currentDrill: { type: 'learn-cards', selfPaced: true, questions: [{ prompt: 'Name this color', expected: 'teal', color, cardId: 'card-1' }] } })} />);
    expect(screen.getByRole('img', { name: 'Color #008080' })).toHaveStyle({ backgroundColor: color });
    expect(screen.queryByText(/teal/)).toBeNull();
    rerender(<PostDrillRunner session={session({ lastAnswer: { prompt: 'Name this color', expected: 'teal', answered: null, correct: false, color } })} />);
    expect(screen.getByRole('img', { name: 'Color #008080' })).toBeInTheDocument();
  });

  it('shows a preview card for isNew questions and transitions to recall on click or Enter', () => {
    const props = session({
      currentDrill: {
        type: 'learn-cards',
        selfPaced: true,
        questions: [
          { prompt: 'Name this color', promptLabel: 'Color names', expected: 'teal', color: '#008080', cardId: 'card-new-1', isNew: true },
          { prompt: 'Capital of France', promptLabel: 'Geography', expected: 'Paris', cardId: 'card-new-2', isNew: true },
        ],
      },
    });
    const { rerender } = render(<PostDrillRunner session={props} />);

    // First new card renders preview with prompt, answer, and color swatch, without recall input.
    expect(screen.getByText('New card')).toBeInTheDocument();
    expect(screen.getByText('Color names')).toBeInTheDocument();
    expect(screen.getByText('Name this color')).toBeInTheDocument();
    expect(screen.getByText('teal')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Color #008080' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Your answer')).toBeNull();

    // Clicking "Test recall" transitions to recall input and focuses it.
    fireEvent.click(screen.getByRole('button', { name: 'Test recall' }));
    expect(screen.queryByText('New card')).toBeNull();
    expect(screen.queryByText('teal')).toBeNull();
    const input = screen.getByLabelText('Your answer');
    expect(document.activeElement).toBe(input);

    // Advancing to the second isNew card shows its preview immediately and dismisses on Enter.
    rerender(<PostDrillRunner session={{ ...props, currentQuestionIndex: 1 }} />);
    expect(screen.getByText('New card')).toBeInTheDocument();
    expect(screen.getByText('Capital of France')).toBeInTheDocument();
    expect(screen.getByText('Paris')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.queryByText('New card')).toBeNull();
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
  });

  it('shows the music staff and answer during preview for an isNew music card before showing choices', () => {
    const props = session({
      currentDrill: {
        type: 'learn-cards',
        selfPaced: true,
        questions: [{ prompt: 'Chord quality, root first: E G B', expected: 'minor', cardId: 'card-music-1', isNew: true }],
      },
    });
    render(<PostDrillRunner session={props} />);

    expect(screen.getByText('New card')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Treble staff, E, G, B' })).toBeInTheDocument();
    expect(screen.getByText('minor')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Choose an answer' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Test recall' }));
    expect(screen.queryByText('New card')).toBeNull();
    expect(screen.getByRole('group', { name: 'Choose an answer' })).toBeInTheDocument();
  });
});

describe('Music Learn recognition drills', () => {
  it.each([
    ['Major', 'C major'],
    ['Minor', 'A minor'],
  ])('explains the intentionally empty %s key signature during preview, recall and feedback', (mode, expected) => {
    const prompt = `${mode} key with no sharps or flats`;
    const submitAnswer = vi.fn();
    const session = {
      currentDrill: { type: 'learn-cards', selfPaced: true, questions: [{ prompt, expected, cardId: 'empty-key', isNew: true }] },
      currentQuestionIndex: 0, currentDrillIndex: 0, drillCount: 1, state: 'drilling',
      isTraining: true, lastAnswer: null, submitAnswer, skipQuestion: vi.fn(), acknowledgeAnswer: vi.fn(),
    };
    const { rerender } = render(<PostDrillRunner session={session} />);
    const verifyStaff = () => {
      const staff = screen.getByRole('img', { name: 'Treble staff, no accidentals' });
      expect(staff).toHaveTextContent('No sharps or flats');
      expect(staff).not.toHaveTextContent(expected);
      expect(staff.querySelectorAll('ellipse')).toHaveLength(0);
      expect(staff).not.toHaveTextContent(/[♯♭]/);
    };
    verifyStaff();
    fireEvent.click(screen.getByRole('button', { name: 'Test recall' }));
    verifyStaff();
    fireEvent.click(screen.getByRole('button', { name: expected, exact: true }));
    expect(submitAnswer).toHaveBeenCalledWith(expected);
    rerender(<PostDrillRunner session={{ ...session, lastAnswer: { prompt, answered: expected, expected, correct: true } }} />);
    verifyStaff();
    expect(screen.getByText('Correct')).toBeInTheDocument();
  });

  it('renders all seven sharps without the empty-signature caption', () => {
    render(<PostDrillRunner session={{
      currentDrill: { type: 'learn-cards', selfPaced: true, questions: [{
        prompt: 'Major key with 7 sharps (F♯ C♯ G♯ D♯ A♯ E♯ B♯)', expected: 'C♯ major', cardId: 'seven-sharps',
      }] },
      currentQuestionIndex: 0, currentDrillIndex: 0, drillCount: 1, state: 'drilling',
      isTraining: true, lastAnswer: null, submitAnswer: vi.fn(), skipQuestion: vi.fn(), acknowledgeAnswer: vi.fn(),
    }} />);
    const staff = screen.getByRole('img', { name: 'Treble staff, ♯ ♯ ♯ ♯ ♯ ♯ ♯' });
    expect(staff.textContent.match(/♯/gu)).toHaveLength(7);
    expect(staff).not.toHaveTextContent('No sharps or flats');
  });

  it('renders a chord on the staff, offers four choices and submits through normal scoring', () => {
    const submitAnswer = vi.fn();
    const session = {
      currentDrill: { type: 'learn-cards', selfPaced: true, questions: [{ prompt: 'Chord quality, root first: E G B', expected: 'minor', cardId: 'card-1' }] },
      currentQuestionIndex: 0, currentDrillIndex: 0, drillCount: 1, state: 'drilling',
      isTraining: true, lastAnswer: null, submitAnswer, skipQuestion: vi.fn(), acknowledgeAnswer: vi.fn(),
    };
    const { rerender } = render(<PostDrillRunner session={session} />);
    expect(screen.getByRole('img', { name: 'Treble staff, E, G, B' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Choose an answer' }).querySelectorAll('button')).toHaveLength(4);
    expect(screen.queryByLabelText('Your answer')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'minor', exact: true }));
    expect(submitAnswer).toHaveBeenCalledWith('minor');
    rerender(<PostDrillRunner session={{ ...session, lastAnswer: { prompt: 'Chord quality, root first: E G B', answered: 'minor', expected: 'minor', correct: true } }} />);
    expect(screen.getByRole('img', { name: 'Treble staff, E, G, B' })).toBeInTheDocument();
    expect(screen.getByText('Correct')).toBeInTheDocument();
  });
});

describe('PostDrillRunner mid-drill finish early', () => {
  const makeSession = (overrides = {}) => ({
    currentDrill: {
      type: 'multiplication',
      config: { count: 5 },
      questions: [
        { prompt: '6 × 7', expected: 42 },
        { prompt: '8 × 9', expected: 72 },
      ],
      timeLimitSec: 120,
    },
    currentQuestionIndex: 1,
    currentDrillIndex: 0,
    drillCount: 1,
    state: 'drilling',
    isTraining: false,
    benchmark: null,
    answers: [{ prompt: '6 × 7', expected: 42, answered: 42, correct: true, responseMs: 1200 }],
    lastAnswer: null,
    submitAnswer: vi.fn(),
    skipQuestion: vi.fn(),
    acknowledgeAnswer: vi.fn(),
    finishEarly: vi.fn(),
    timeExpired: vi.fn(),
    ...overrides,
  });

  it('hides Finish and save before any question is answered', () => {
    render(<PostDrillRunner session={makeSession({ currentQuestionIndex: 0, answers: [] })} />);
    expect(screen.queryByRole('button', { name: 'Finish and save' })).toBeNull();
  });

  it('shows Finish and save for non-benchmark runs with at least one answer and invokes finishEarly', () => {
    const finishEarly = vi.fn();
    render(<PostDrillRunner session={makeSession({ finishEarly })} />);

    const btn = screen.getByRole('button', { name: 'Finish and save' });
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(finishEarly).toHaveBeenCalledTimes(1);
  });

  it('never shows Finish and save during fixed benchmark runs', () => {
    render(<PostDrillRunner session={makeSession({
      benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, scorerVersion: 'v1', formId: 'a' },
    })} />);

    expect(screen.queryByRole('button', { name: 'Finish and save' })).toBeNull();
  });

  it('shows Finish and save on self-paced feedback screens once at least one answer exists', () => {
    const finishEarly = vi.fn();
    render(<PostDrillRunner session={makeSession({
      isTraining: true,
      lastAnswer: { prompt: '6 × 7', expected: 42, answered: 42, correct: true },
      finishEarly,
    })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Finish and save' }));
    expect(finishEarly).toHaveBeenCalledTimes(1);
  });

  it('shows Finish and save at prompt 0 when prior drills are completed and invokes finishEarly', () => {
    const finishEarly = vi.fn();
    render(<PostDrillRunner session={makeSession({
      currentQuestionIndex: 0,
      currentDrillIndex: 1,
      drillCount: 2,
      answers: [],
      drillResults: [{ type: 'powers', score: 90 }],
      finishEarly,
    })} />);

    const btn = screen.getByRole('button', { name: 'Finish and save' });
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(finishEarly).toHaveBeenCalledTimes(1);
  });

  it('never shows Finish and save on drill 2+ during fixed benchmark runs', () => {
    render(<PostDrillRunner session={makeSession({
      currentQuestionIndex: 0,
      currentDrillIndex: 1,
      drillCount: 2,
      answers: [],
      drillResults: [{ type: 'powers', score: 90 }],
      benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, scorerVersion: 'v1', formId: 'a' },
    })} />);

    expect(screen.queryByRole('button', { name: 'Finish and save' })).toBeNull();
  });
});

describe('PostDrillRunner memory-sequence scaffolding', () => {
  const promptLine = "There's antimony, arsenic, aluminum, selenium,";
  const expectedLine = 'And hydrogen and oxygen and nitrogen and rhenium,';

  const makeSequenceSession = (overrides = {}) => ({
    currentDrill: {
      type: 'memory-sequence',
      questions: [{
        prompt: promptLine,
        promptLabel: 'What comes next?',
        expected: expectedLine,
        chunkId: 'verse-1',
        elements: ['H', 'O', 'N', 'Re'],
        hintLevel: 0,
      }],
      timeLimitSec: 90,
    },
    currentQuestionIndex: 0,
    currentDrillIndex: 0,
    drillCount: 1,
    state: 'drilling',
    isTraining: false,
    benchmark: null,
    answers: [],
    lastAnswer: null,
    submitAnswer: vi.fn(),
    skipQuestion: vi.fn(),
    acknowledgeAnswer: vi.fn(),
    finishEarly: vi.fn(),
    timeExpired: vi.fn(),
    ...overrides,
  });

  it('uses wrapped reading-size typography for memory-sequence prompts', () => {
    render(<PostDrillRunner session={makeSequenceSession()} />);

    const promptEl = screen.getByText(promptLine);
    expect(promptEl.className).toContain('text-xl');
    expect(promptEl.className).toContain('font-semibold');
    expect(promptEl.className).toContain('break-words');
    expect(promptEl.className).toContain('whitespace-pre-wrap');
    expect(promptEl.className).not.toContain('text-4xl');
  });

  it('reveals a first-letter hint on demand with explicit cap and mastery rules and passes hintUsed when submitted', () => {
    const submitAnswer = vi.fn();
    render(<PostDrillRunner session={makeSequenceSession({ submitAnswer })} />);

    expect(screen.getByText(/Hints cap session score at 50% and earn 0% mastery or SRS review credit\./)).toBeInTheDocument();

    const hintBtn = screen.getByRole('button', { name: 'Show hint' });
    fireEvent.click(hintBtn);

    expect(screen.getByText(/Full hint · session score capped at 50% · 0% mastery & SRS review credit/)).toBeInTheDocument();
    expect(screen.getByText('A__ h_______ a__ o_____ a__ n_______ a__ r______,')).toBeInTheDocument();

    const input = screen.getByLabelText('Your answer');
    fireEvent.change(input, { target: { value: expectedLine } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));

    expect(submitAnswer).toHaveBeenCalledWith(expectedLine, { hintUsed: true });
  });

  it('reveals alternating first-letter hints for hintLevel 1 with Partial hint label', () => {
    const submitAnswer = vi.fn();
    const base = makeSequenceSession({ submitAnswer });
    render(<PostDrillRunner session={{
      ...base,
      currentDrill: {
        ...base.currentDrill,
        questions: [{ ...base.currentDrill.questions[0], hintLevel: 1 }],
      },
    }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Show hint' }));

    expect(screen.getByText(/Partial hint · session score capped at 50% · 0% mastery & SRS review credit/)).toBeInTheDocument();
    expect(screen.getByText('A___ ____ a___ ____ a___ ____ a___ ____')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: expectedLine } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(submitAnswer).toHaveBeenCalledWith(expectedLine, { hintUsed: true });
  });

  it('reveals word-count-only hints for hintLevel 2 with Minimal hint label', () => {
    const submitAnswer = vi.fn();
    const base = makeSequenceSession({ submitAnswer });
    render(<PostDrillRunner session={{
      ...base,
      currentDrill: {
        ...base.currentDrill,
        questions: [{ ...base.currentDrill.questions[0], hintLevel: 2 }],
      },
    }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Show hint' }));

    expect(screen.getByText(/Minimal hint · session score capped at 50% · 0% mastery & SRS review credit/)).toBeInTheDocument();
    expect(screen.getByText('(8 words)')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: expectedLine } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(submitAnswer).toHaveBeenCalledWith(expectedLine, { hintUsed: true });
  });

  it('hides Show hint, shows a mastered unaided-recall note, and never sends hintUsed for hintLevel 3', () => {
    const submitAnswer = vi.fn();
    const base = makeSequenceSession({ submitAnswer });
    render(<PostDrillRunner session={{
      ...base,
      currentDrill: {
        ...base.currentDrill,
        questions: [{ ...base.currentDrill.questions[0], hintLevel: 3 }],
      },
    }} />);

    expect(screen.queryByRole('button', { name: 'Show hint' })).toBeNull();
    expect(screen.getByText(/Mastered chunk — hints are off for unaided recall\./)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: expectedLine } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(submitAnswer).toHaveBeenCalledWith(expectedLine);
  });

  it('falls back to level 0 full hints when hintLevel is omitted on legacy or unchunked questions', () => {
    const submitAnswer = vi.fn();
    const base = makeSequenceSession({ submitAnswer });
    const { hintLevel: _omitted, ...legacyQuestion } = base.currentDrill.questions[0];
    render(<PostDrillRunner session={{
      ...base,
      currentDrill: {
        ...base.currentDrill,
        questions: [legacyQuestion],
      },
    }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Show hint' }));

    expect(screen.getByText(/Full hint · session score capped at 50% · 0% mastery & SRS review credit/)).toBeInTheDocument();
    expect(screen.getByText('A__ h_______ a__ o_____ a__ n_______ a__ r______,')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: expectedLine } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(submitAnswer).toHaveBeenCalledWith(expectedLine, { hintUsed: true });
  });

  it('hides the countdown timer during self-paced memory-sequence runs in Test mode', () => {
    const props = makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        selfPaced: true,
        spotCheckDue: false,
      },
      drillStartedAt: Date.now() - 5 * 60 * 1000,
    });
    render(<PostDrillRunner session={props} />);

    expect(props.timeExpired).not.toHaveBeenCalled();
    expect(screen.queryByRole('progressbar', { name: 'Time remaining' })).toBeNull();
    expect(screen.queryByText(/s remaining/)).toBeNull();
  });

  it('keeps the timed countdown runner for a restored pre-upgrade memory-sequence drill lacking selfPaced', () => {
    const props = makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        timeLimitSec: 90,
      },
      drillStartedAt: Date.now() - 5 * 60 * 1000,
    });
    render(<PostDrillRunner session={props} />);

    expect(props.timeExpired).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('progressbar', { name: 'Time remaining' })).toBeInTheDocument();
  });

  it('treats config.selfPaced: true as untimed and explicit selfPaced: false as timed', () => {
    const untimedProps = makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        config: { count: 1, selfPaced: true },
      },
      drillStartedAt: Date.now() - 5 * 60 * 1000,
    });
    const { rerender } = render(<PostDrillRunner session={untimedProps} />);
    expect(untimedProps.timeExpired).not.toHaveBeenCalled();
    expect(screen.queryByRole('progressbar', { name: 'Time remaining' })).toBeNull();

    const explicitTimedProps = makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        selfPaced: false,
        config: { count: 1, selfPaced: true },
        timeLimitSec: 90,
      },
      drillStartedAt: Date.now() - 5 * 60 * 1000,
    });
    rerender(<PostDrillRunner session={explicitTimedProps} />);
    expect(explicitTimedProps.timeExpired).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('progressbar', { name: 'Time remaining' })).toBeInTheDocument();
  });

  it('renders wrapped review feedback with word credit and missed-word highlighting in Test and Training modes', () => {
    const { rerender } = render(<PostDrillRunner session={makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        selfPaced: true,
      },
      isTraining: false,
      lastAnswer: {
        prompt: promptLine,
        expected: expectedLine,
        answered: 'And hydrogen and oxygen and nitrogen and',
        correct: false,
        wordCredit: 0.875,
      },
    })} />);

    expect(screen.getByText('88% word credit (7 of 8 words)')).toBeInTheDocument();
    const missedToken = screen.getByText('rhenium,');
    expect(missedToken.className).toContain('text-port-warning');
    expect(missedToken.className).toContain('underline');

    rerender(<PostDrillRunner session={makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        selfPaced: true,
      },
      isTraining: true,
      lastAnswer: {
        prompt: promptLine,
        expected: expectedLine,
        answered: expectedLine,
        correct: true,
        wordCredit: 1,
      },
    })} />);

    expect(screen.getByText('Correct · 100% word credit (8 of 8 words)')).toBeInTheDocument();
    expect(screen.getByText(expectedLine)).toBeInTheDocument();
  });

  it('states both 50% session cap and 0% mastery/SRS credit in the hinted verdict overlay', () => {
    render(<PostDrillRunner session={makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        selfPaced: true,
      },
      isTraining: false,
      lastAnswer: {
        prompt: promptLine,
        expected: expectedLine,
        answered: expectedLine,
        correct: false,
        hintUsed: true,
        wordCredit: 0.5,
      },
    })} />);

    expect(screen.getByText('50% session score credit (capped at 50% — hint used · 0% mastery & SRS review credit)')).toBeInTheDocument();
  });

  it('hides the hint button during due spot-check audits and submits unhinted recall cleanly', () => {
    const submitAnswer = vi.fn();
    render(<PostDrillRunner session={makeSequenceSession({
      currentDrill: {
        ...makeSequenceSession().currentDrill,
        selfPaced: true,
        spotCheckDue: true,
      },
      submitAnswer,
    })} />);

    expect(screen.queryByRole('button', { name: 'Show hint' })).toBeNull();
    expect(screen.getByText(/Recall check due — hints are hidden/)).toBeInTheDocument();

    const input = screen.getByLabelText('Your answer');
    fireEvent.change(input, { target: { value: expectedLine } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));

    expect(submitAnswer).toHaveBeenCalledWith(expectedLine);
  });
});

describe('PostDrillRunner Element Flash (self-paced)', () => {
  const session = (overrides = {}) => ({
    currentDrill: {
      type: 'memory-element-flash',
      selfPaced: true,
      timeLimitSec: 90,
      questions: [
        { prompt: 'Hydrogen', promptLabel: 'Symbol?', expected: 'H', element: 'H', direction: 'name-to-symbol' },
      ],
    },
    currentQuestionIndex: 0,
    currentDrillIndex: 0,
    drillCount: 1,
    state: 'drilling',
    isTraining: false,
    lastAnswer: null,
    submitAnswer: vi.fn(),
    skipQuestion: vi.fn(),
    acknowledgeAnswer: vi.fn(),
    timeExpired: vi.fn(),
    // Well past the 90s memory budget: self-paced Element Flash must never expire.
    drillStartedAt: Date.now() - 5 * 60 * 1000,
    ...overrides,
  });

  it('disables the 90-second timer during scored Element Flash runs', () => {
    const props = session();
    render(<PostDrillRunner session={props} />);
    expect(props.timeExpired).not.toHaveBeenCalled();
    expect(screen.queryByRole('progressbar', { name: 'Time remaining' })).toBeNull();
    expect(screen.queryByText(/s remaining/)).toBeNull();
    expect(screen.getByText('Hydrogen')).toBeInTheDocument();
  });

  it('shows the immediate answer reveal overlay after a missed Element Flash prompt', () => {
    const acknowledgeAnswer = vi.fn();
    render(<PostDrillRunner session={session({
      lastAnswer: { prompt: 'Hydrogen', expected: 'H', answered: 'He', correct: false, element: 'H' },
      acknowledgeAnswer,
    })} />);

    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('Expected');
    expect(region).toHaveTextContent('H');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(acknowledgeAnswer).toHaveBeenCalledTimes(1);
  });

  it('lets Enter activate focused Finish and save on verdict and preview screens while keeping neutral-focus Enter advance', () => {
    const acknowledgeAnswer = vi.fn();
    const finishEarly = vi.fn();
    const { rerender } = render(<PostDrillRunner session={session({
      lastAnswer: { prompt: 'Hydrogen', expected: 'H', answered: 'He', correct: false, element: 'H' },
      answers: [{ prompt: 'Hydrogen', expected: 'H', answered: 'He', correct: false }],
      acknowledgeAnswer,
      finishEarly,
    })} />);

    const verdictFinishBtn = screen.getByRole('button', { name: 'Finish and save' });
    verdictFinishBtn.focus();
    const btnEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    verdictFinishBtn.dispatchEvent(btnEvent);
    expect(acknowledgeAnswer).not.toHaveBeenCalled();
    expect(btnEvent.defaultPrevented).toBe(false);

    // Neutral focus on the verdict container still advances on Enter.
    const verdictRegion = screen.getByRole('status');
    verdictRegion.focus();
    fireEvent.keyDown(verdictRegion, { key: 'Enter' });
    expect(acknowledgeAnswer).toHaveBeenCalledTimes(1);

    // New-card preview screen: Enter on focused Finish and save does not dismiss preview,
    // while Enter on the neutral preview container dismisses it to reveal the recall input.
    rerender(<PostDrillRunner session={session({
      currentDrill: {
        type: 'learn-cards',
        selfPaced: true,
        timeLimitSec: 90,
        questions: [
          { cardId: 'hola', prompt: 'Hello', expected: 'Hola', isNew: true },
        ],
      },
      answers: [{ prompt: 'Hydrogen', expected: 'H', answered: 'He', correct: false }],
      lastAnswer: null,
      finishEarly,
    })} />);

    const previewFinishBtn = screen.getByRole('button', { name: 'Finish and save' });
    previewFinishBtn.focus();
    const previewBtnEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    previewFinishBtn.dispatchEvent(previewBtnEvent);
    expect(previewBtnEvent.defaultPrevented).toBe(false);
    expect(screen.getByText('New card')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(screen.queryByText('New card')).not.toBeInTheDocument();
  });
});

describe('PostDrillRunner deferred onPracticeStart', () => {
  const baseSession = (overrides = {}) => ({
    currentDrill: {
      type: 'multiplication',
      questions: [
        { prompt: '7 × 8', expected: 56 },
        { prompt: '6 × 9', expected: 54 },
      ],
      timeLimitSec: 60,
    },
    currentQuestionIndex: 0,
    currentDrillIndex: 0,
    drillCount: 1,
    state: 'drilling',
    isTraining: false,
    lastAnswer: null,
    submitAnswer: vi.fn(),
    skipQuestion: vi.fn(),
    acknowledgeAnswer: vi.fn(),
    timeExpired: vi.fn(),
    ...overrides,
  });

  it('does not fire on mount, skip, or zero-answer timer expiration, and fires once on the first real answer', () => {
    const onPracticeStart = vi.fn();
    const expiredSession = baseSession({ drillStartedAt: Date.now() - 120000 });
    const { unmount } = render(<PostDrillRunner session={expiredSession} onPracticeStart={onPracticeStart} />);
    expect(expiredSession.timeExpired).toHaveBeenCalledTimes(1);
    expect(onPracticeStart).not.toHaveBeenCalled();
    unmount();

    const session = baseSession();
    render(<PostDrillRunner session={session} onPracticeStart={onPracticeStart} />);
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(session.skipQuestion).toHaveBeenCalledTimes(1);
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '56' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '54' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);
  });

  it('does not fire on a new Learn card preview until the user submits a recall answer', () => {
    const onPracticeStart = vi.fn();
    const session = baseSession({
      currentDrill: {
        type: 'learn-cards',
        selfPaced: true,
        questions: [{ cardId: 'c1', prompt: 'Bonjour', expected: 'Hello', isNew: true }],
      },
    });
    render(<PostDrillRunner session={session} onPracticeStart={onPracticeStart} />);
    expect(screen.getByText('New card')).toBeInTheDocument();
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Test recall' }));
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);
  });
});

describe('PostDrillRunner spotCheckDue notices and early-exit warnings', () => {
  const makeFillBlankSession = (overrides = {}) => ({
    currentDrill: {
      type: 'memory-fill-blank',
      timeLimitSec: 90,
      spotCheckDue: true,
      questions: [
        {
          prompt: 'The ____ ____ jumps',
          expected: 'quick',
          answers: [
            { index: 1, word: 'quick', element: null },
            { index: 2, word: 'fox', element: null },
          ],
        },
        {
          prompt: 'Over the ____ dog',
          expected: 'lazy',
          answers: [{ index: 2, word: 'lazy', element: null }],
        },
      ],
    },
    currentQuestionIndex: 0,
    currentDrillIndex: 0,
    drillCount: 1,
    state: 'drilling',
    isTraining: false,
    answers: [],
    drillResults: [],
    lastAnswer: null,
    submitAnswer: vi.fn(),
    skipQuestion: vi.fn(),
    acknowledgeAnswer: vi.fn(),
    finishEarly: vi.fn(),
    timeExpired: vi.fn(),
    ...overrides,
  });

  const makeElementFlashSession = (overrides = {}) => ({
    currentDrill: {
      type: 'memory-element-flash',
      selfPaced: true,
      timeLimitSec: 90,
      spotCheckDue: true,
      questions: [
        { prompt: 'Hydrogen', promptLabel: 'Symbol?', expected: 'H', element: 'H', direction: 'name-to-symbol' },
        { prompt: 'He (2)', promptLabel: 'Element name?', expected: 'Helium', element: 'He', direction: 'symbol-to-name' },
      ],
    },
    currentQuestionIndex: 0,
    currentDrillIndex: 0,
    drillCount: 1,
    state: 'drilling',
    isTraining: false,
    answers: [],
    drillResults: [],
    lastAnswer: null,
    submitAnswer: vi.fn(),
    skipQuestion: vi.fn(),
    acknowledgeAnswer: vi.fn(),
    finishEarly: vi.fn(),
    timeExpired: vi.fn(),
    ...overrides,
  });

  it('shows recall-check due notice and non-blocking early-exit warning for memory-fill-blank when spotCheckDue is true', () => {
    const finishEarly = vi.fn();
    const { rerender } = render(<PostDrillRunner session={makeFillBlankSession({ finishEarly })} />);

    expect(screen.getByText(/Recall check due/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Finish and save' })).toBeNull();
    expect(screen.queryByText(/Exiting early leaves this retention audit due/)).toBeNull();

    // After answering prompt 1, Finish and save appears with the non-blocking warning.
    rerender(<PostDrillRunner session={makeFillBlankSession({
      currentQuestionIndex: 1,
      answers: [{ prompt: 'The ____ ____ jumps', answered: [{ index: 1, value: 'quick', expected: 'quick', correct: true }], correct: false }],
      finishEarly,
    })} />);

    expect(screen.getByText(/Recall check due/)).toBeInTheDocument();
    expect(screen.getByText(/Exiting early leaves this retention audit due/)).toBeInTheDocument();
    const finishBtn = screen.getByRole('button', { name: 'Finish and save' });
    expect(finishBtn).not.toBeDisabled();
    fireEvent.click(finishBtn);
    expect(finishEarly).toHaveBeenCalledTimes(1);
  });

  it('shows recall-check due notice and early-exit warning on both prompt and verdict screens for memory-element-flash when spotCheckDue is true', () => {
    const finishEarly = vi.fn();
    const { rerender } = render(<PostDrillRunner session={makeElementFlashSession({ finishEarly })} />);

    expect(screen.getByText(/Recall check due/)).toBeInTheDocument();
    expect(screen.queryByText(/Exiting early leaves this retention audit due/)).toBeNull();

    // Verdict screen after answering prompt 1: Finish and save is visible with early-exit warning.
    rerender(<PostDrillRunner session={makeElementFlashSession({
      answers: [{ prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, element: 'H' }],
      lastAnswer: { prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, element: 'H' },
      finishEarly,
    })} />);

    expect(screen.getByText(/Exiting early leaves this retention audit due/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Finish and save' }));
    expect(finishEarly).toHaveBeenCalledTimes(1);
  });

  it('hides the early-exit warning on the final self-paced verdict when no unseen prompts remain (multi-question and single-question)', () => {
    const finishEarly = vi.fn();
    const { rerender } = render(<PostDrillRunner session={makeElementFlashSession({
      currentQuestionIndex: 1,
      answers: [
        { prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, element: 'H' },
        { prompt: 'He (2)', expected: 'Helium', answered: 'Helium', correct: true, element: 'He' },
      ],
      lastAnswer: { prompt: 'He (2)', expected: 'Helium', answered: 'Helium', correct: true, element: 'He' },
      finishEarly,
    })} />);

    expect(screen.queryByText(/Exiting early leaves this retention audit due/)).toBeNull();
    const finalFinishBtn = screen.getByRole('button', { name: 'Finish and save' });
    expect(finalFinishBtn).not.toBeDisabled();
    fireEvent.click(finalFinishBtn);
    expect(finishEarly).toHaveBeenCalledTimes(1);

    // Single-question drill on its final verdict also has no unseen prompts to pad.
    const singleQuestionDrill = {
      ...makeElementFlashSession().currentDrill,
      questions: [makeElementFlashSession().currentDrill.questions[0]],
    };
    rerender(<PostDrillRunner session={makeElementFlashSession({
      currentDrill: singleQuestionDrill,
      currentQuestionIndex: 0,
      answers: [{ prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, element: 'H' }],
      lastAnswer: { prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, element: 'H' },
      finishEarly,
    })} />);

    expect(screen.queryByText(/Exiting early leaves this retention audit due/)).toBeNull();
    const singleFinishBtn = screen.getByRole('button', { name: 'Finish and save' });
    expect(singleFinishBtn).not.toBeDisabled();
    fireEvent.click(singleFinishBtn);
    expect(finishEarly).toHaveBeenCalledTimes(2);
  });

  it('hides recall-check due notice and early-exit warning when spotCheckDue is false', () => {
    const { rerender } = render(<PostDrillRunner session={makeFillBlankSession({
      currentDrill: { ...makeFillBlankSession().currentDrill, spotCheckDue: false },
      answers: [{ prompt: 'The ____ ____ jumps', answered: 'quick', correct: true }],
    })} />);

    expect(screen.queryByText(/Recall check due/)).toBeNull();
    expect(screen.queryByText(/Exiting early leaves this retention audit due/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Finish and save' })).toBeInTheDocument();

    rerender(<PostDrillRunner session={makeElementFlashSession({
      currentDrill: { ...makeElementFlashSession().currentDrill, spotCheckDue: false },
      answers: [{ prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, element: 'H' }],
      lastAnswer: { prompt: 'Hydrogen', expected: 'H', answered: 'H', correct: true, element: 'H' },
    })} />);

    expect(screen.queryByText(/Recall check due/)).toBeNull();
    expect(screen.queryByText(/Exiting early leaves this retention audit due/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Finish and save' })).toBeInTheDocument();
  });
});
