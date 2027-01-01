import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from '../../../lib/router/index.js';
import { awaitEnabled } from '../../../test/enabledBarrier.js';

// Stub the training-log API so mount-time fetches (refreshTrainingStats) and
// round-completion writes (logTraining) never hit the network — mirrors the
// mocking convention used by PostDrillConfig.test.jsx / PostHistory.test.jsx.
vi.mock('../../../services/apiMeatspace.js', () => ({
  submitTrainingEntry: vi.fn(() => Promise.resolve({})),
  getTrainingStats: vi.fn(() => Promise.resolve({
    currentStreak: 3,
    byDrill: { 'morse:morse-copy': { practiceCount: 4, accuracy: 80, totalMs: 1000, daysActive: 2 } },
  })),
  submitMorseRound: vi.fn(() => Promise.resolve({})),
  getMorseProgress: vi.fn(() => Promise.resolve({
    days: 30, kochLevel: 2, kochLevelSet: false, settings: null, totalRounds: 0,
    series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
  })),
  updateMorseLevel: vi.fn(() => Promise.resolve({ kochLevel: 2, kochLevelSet: true, adopted: false, settings: null })),
}));

// Lets a test force "good round" without knowing the randomly chosen prompts.
vi.mock('../../../lib/morsePractice.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    canAdvanceMorseLevel: vi.fn(actual.canAdvanceMorseLevel),
    selectMorsePrompt: vi.fn(actual.selectMorsePrompt),
  };
});

import { canAdvanceMorseLevel, selectMorsePrompt } from '../../../lib/morsePractice.js';
import MorseTrainer, { MORSE_TABLE, KeyPad, isNodeOnPath, resultsToItems } from './MorseTrainer';
import { KOCH_ORDER } from './morse/morseData';
import { MORSE_MODES as MODES, MORSE_MODE_IDS } from './trainerModes';
import {
  submitTrainingEntry,
  getTrainingStats,
  submitMorseRound,
  getMorseProgress,
  updateMorseLevel,
} from '../../../services/apiMeatspace.js';

// Minimal Web Audio mock so CopyDrill's round flow (which calls ensureCtx →
// playMorse) can run in jsdom without a real AudioContext. No existing shared
// mock exists for this in the repo (each audio-consuming test file rolls its
// own) — mirrors that convention. `stop()` resolves playMorse's promise on
// the next tick, matching the real oscillator's `onended` callback shape.
class MockOscillator {
  // `context` mirrors the real AudioNode.context — stopTone reads currentTime
  // off it instead of re-resolving the AudioContext.
  constructor(context = { currentTime: 0 }) { this.onended = null; this.frequency = { value: 0 }; this.context = context; }
  connect() { return this; }
  start() {}
  // Scheduled unconditionally, then null-checked when it fires: playMorse calls
  // stop() BEFORE it assigns onended (the handler lives in the Promise executor
  // it returns), so an `if (this.onended)` gate here never fires and its promise
  // never resolves — which silently hid every post-playback assertion.
  stop() { setTimeout(() => this.onended?.(), 0); }
  disconnect() {}
}
class MockGainNode {
  constructor() {
    this.gain = { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} };
  }
  connect() { return this; }
  disconnect() {}
}
class MockAudioContext {
  constructor() { this.currentTime = 0; this.destination = {}; this.state = 'running'; }
  createOscillator() { return new MockOscillator(); }
  createGain() { return new MockGainNode(); }
  resume() {}
  close() {}
}

// Surfaces the live URL (path + search) so tests can assert the reference tab
// is encoded in the query string — the "URL is the source of truth" contract.
function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}{loc.search}</div>;
}

async function renderMorse(props = {}, { route = '/post/morse' } = {}) {
  const result = render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route
          path="/post/morse"
          element={<><MorseTrainer {...props} /><LocationProbe /></>}
        />
      </Routes>
    </MemoryRouter>,
  );
  // Settle the mount-effect fetches (training stats + morse progress) inside
  // act — the mocks are pre-resolved promises, so one microtask flush drains
  // every pending .then before the test's own interactions begin.
  await act(async () => {});
  return result;
}

beforeEach(() => {
  submitTrainingEntry.mockResolvedValue({});
  submitMorseRound.mockResolvedValue({});
});

describe('MorseTrainer deep-linking', () => {
  beforeEach(() => {
    submitTrainingEntry.mockClear();
    getTrainingStats.mockClear();
  });

  it('exports the routed mode ids', () => {
    expect(MORSE_MODE_IDS).toEqual(['copy', 'head-copy', 'send']);
    expect(MODES.map((m) => m.id)).toEqual(MORSE_MODE_IDS);
  });

  it('lets users choose transfer material or opt out of adaptive selection', async () => {
    await renderMorse();
    expect(screen.getByLabelText('Adaptive practice')).toBeChecked();
    fireEvent.click(screen.getByLabelText('Adaptive practice'));
    expect(screen.getByLabelText('Adaptive practice')).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('Material'), { target: { value: 'qso' } });
    expect(screen.getByLabelText('Material')).toHaveValue('qso');
  });

  it('shows the mode grid and routes on pick (mode=null)', async () => {
    const onSelectMode = vi.fn();
    await renderMorse({ mode: null, onSelectMode });
    // All three mode cards render as pickable entries.
    fireEvent.click(screen.getByText('Copy'));
    expect(onSelectMode).toHaveBeenCalledWith('copy');
    fireEvent.click(screen.getByText('Head Copy'));
    expect(onSelectMode).toHaveBeenCalledWith('head-copy');
    fireEvent.click(screen.getByText('Send'));
    expect(onSelectMode).toHaveBeenCalledWith('send');
  });

  it('defaults the reference tab to tree with no ?ref param', async () => {
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    // Tree view legend is unique to the tree reference.
    expect(screen.getByText('start')).toBeInTheDocument();
  });

  it('reads the reference tab from the ?ref search param', async () => {
    await renderMorse({ mode: null, onSelectMode: vi.fn() }, { route: '/post/morse?ref=length' });
    // Length view groups by symbol count.
    expect(screen.getByText('1 symbol')).toBeInTheDocument();
  });

  it('encodes the selected reference tab in the URL', async () => {
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    // Exact name — a loose /List/ also matches the "Listen to Morse" mode card.
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.getByTestId('loc').textContent).toBe('/post/morse?ref=list');
  });

  it('drops the ?ref param when returning to the default tree tab', async () => {
    await renderMorse({ mode: null, onSelectMode: vi.fn() }, { route: '/post/morse?ref=list' });
    fireEvent.click(screen.getByRole('button', { name: 'Tree' }));
    expect(screen.getByTestId('loc').textContent).toBe('/post/morse');
  });
});

describe('MorseTrainer head-copy mode', () => {
  beforeEach(() => {
    submitTrainingEntry.mockClear();
    getTrainingStats.mockClear();
  });

  it('hides the reference cheat sheet and explains the audio-only rules', async () => {
    await renderMorse({ mode: 'head-copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    // The Tree/Length/List reference tabs only render via ReferenceWidget,
    // which head-copy mode suppresses entirely.
    expect(screen.queryByRole('button', { name: 'Tree' })).not.toBeInTheDocument();
    expect(screen.getByText(/No code hints on the results screen/)).toBeInTheDocument();
  });

  it('keeps the reference widget visible in plain copy mode (unchanged behavior)', async () => {
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    expect(screen.getByRole('button', { name: 'Tree' })).toBeInTheDocument();
  });
});

describe('MorseTrainer training log integration', () => {
  beforeEach(() => {
    submitTrainingEntry.mockClear();
    getTrainingStats.mockClear();
  });

  it('fetches 30-day training stats on mount and renders the streak summary', async () => {
    const { container } = await renderMorse({ mode: null, onSelectMode: vi.fn() });
    expect(getTrainingStats).toHaveBeenCalledWith(30, { silent: true });
    await waitFor(() => {
      expect(container.textContent).toContain('Training streak: 3d');
    });
    expect(container.textContent).toContain('Morse logged: 4');
    expect(container.textContent).toContain('80% avg');
  });

  it('waits for a Send result to save before continuing the daily routine', async () => {
    let resolveTraining;
    let resolveRound;
    submitTrainingEntry.mockImplementationOnce(() => new Promise(resolve => { resolveTraining = resolve; }));
    submitMorseRound.mockImplementationOnce(() => new Promise(resolve => { resolveRound = resolve; }));
    const onContinue = vi.fn();
    await renderMorse({ mode: 'send', onContinue, onExitMode: vi.fn(), onBack: vi.fn() });

    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText("Continue Today's Routine"));

    await waitFor(() => expect(submitTrainingEntry).toHaveBeenCalled());
    await waitFor(() => expect(submitMorseRound).toHaveBeenCalled());
    expect(onContinue).not.toHaveBeenCalled();

    await act(async () => {
      resolveTraining({});
      resolveRound({});
    });
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  });

  it('stays on the Send result when a retry still cannot save', async () => {
    submitTrainingEntry.mockRejectedValue(new Error('offline'));
    submitMorseRound.mockResolvedValue({});
    const onContinue = vi.fn();
    await renderMorse({ mode: 'send', onContinue, onExitMode: vi.fn(), onBack: vi.fn() });

    fireEvent.click(screen.getByText('Check'));
    await waitFor(() => expect(submitTrainingEntry).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText("Continue Today's Routine"));

    await waitFor(() => expect(submitTrainingEntry).toHaveBeenCalledTimes(2));
    expect(onContinue).not.toHaveBeenCalled();
    await awaitEnabled(() => screen.getByText("Continue Today's Routine"));
  });

  describe('round completion', () => {
    // Scoped to just this test — install/teardown live in beforeEach/afterEach
    // (not inline in the test body) so a failed assertion above the cleanup
    // line can't leak the mock AudioContext onto `window` for later tests.
    beforeEach(() => {
      window.AudioContext = MockAudioContext;
    });
    afterEach(() => {
      delete window.AudioContext;
    });

    it('logs a completed Head Copy round to the training log with the right payload shape', async () => {
      await renderMorse({ mode: 'head-copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });

      fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));

      // 10-question round (ROUND_SIZE): submit a deliberately wrong guess each
      // time so correctCount is deterministic (0), then advance past feedback.
      for (let i = 0; i < 10; i++) {
        const input = await screen.findByPlaceholderText('????');
        fireEvent.change(input, { target: { value: 'ZZZZZ' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        if (i < 9) {
          const nextButton = await screen.findByRole('button', { name: /Next/i });
          fireEvent.click(nextButton);
        }
      }

      await waitFor(() => {
        expect(submitTrainingEntry).toHaveBeenCalledWith(expect.objectContaining({
          module: 'morse',
          drillType: 'morse-head-copy',
          questionCount: 10,
          correctCount: 0,
        }));
      });
    });

    it('submits the completed round to the server with per-character items', async () => {
      submitMorseRound.mockClear();
      await renderMorse({ mode: 'head-copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });

      fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
      for (let i = 0; i < 10; i++) {
        const input = await screen.findByPlaceholderText('????');
        fireEvent.change(input, { target: { value: 'ZZZZZ' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        if (i < 9) {
          fireEvent.click(await screen.findByRole('button', { name: /Next/i }));
        }
      }

      await waitFor(() => {
        expect(submitMorseRound).toHaveBeenCalledWith(
          expect.objectContaining({
            mode: 'head-copy',
            items: expect.arrayContaining([
              expect.objectContaining({ sent: expect.any(String), guessed: expect.any(String), correct: expect.any(Boolean) }),
            ]),
          }),
        );
      });
      // Every item carries the sent/guessed/correct shape the confusion matrix needs.
      const round = submitMorseRound.mock.calls[0][0];
      expect(round.items.length).toBeGreaterThan(0);
      expect(round.kochLevel).toBeTypeOf('number');
    });
  });
});

// The whole point of the copy drill is learning what you just got wrong. At
// Koch level 2 the pool is K/M, so a user who never sees the verdict is
// guessing a coin flip forever — these pin the verdict on screen and keep the
// answer readable after it is dismissed.
describe('MorseTrainer per-question feedback', () => {
  beforeEach(() => {
    window.AudioContext = MockAudioContext;
  });
  afterEach(() => {
    delete window.AudioContext;
  });

  // Level 2's pool is K/M and the group length is 1, so the sent character is
  // one of exactly two known patterns — enough to assert the verdict's shape
  // without pinning the sampler's seeded choice.
  const SENT_VERDICT = /^(K-\.-|M--)/;

  async function startCopyRound(mode = 'copy') {
    await renderMorse({ mode, onSelectMode: vi.fn(), onExitMode: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    const input = await screen.findByLabelText('Decoded characters');
    input.focus();
    return input;
  }

  // The submit gesture is the subject of half these tests, so it lives in one
  // place — Z is never in the Koch pool, so every answer is a deliberate miss.
  function answer(input, value = 'Z') {
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
  }

  it.each(['copy', 'head-copy'])('hides answer-bearing selection details until submission in %s', async (mode) => {
    getMorseProgress.mockResolvedValueOnce({
      days: 30, kochLevel: 2, kochLevelSet: false, settings: null, totalRounds: 1,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [],
      charAccuracy: [
        { char: 'K', attempts: 10, accuracy: 0 },
        { char: 'M', attempts: 10, accuracy: 0 },
      ],
    });
    const input = await startCopyRound(mode);
    expect(screen.queryByText(/Targeting .*rotation\./)).toBeNull();

    answer(input);
    await screen.findByTestId('morse-verdict');
    expect(screen.getByText(/Targeting .*rotation\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Next$/ }));
    await waitFor(() => expect(screen.queryByTestId('morse-verdict')).toBeNull());
    expect(screen.queryByText(/Targeting .*rotation\./)).toBeNull();
  });

  it('shows what was sent, its Morse, and the pattern the user typed instead', async () => {
    const input = await startCopyRound();
    answer(input);

    const verdict = await screen.findByTestId('morse-verdict');
    expect(verdict.textContent).toMatch(SENT_VERDICT);
    // The guess's own pattern is what makes the miss teachable.
    expect(verdict.textContent).toContain('You typed Z (--..)');
  });

  it('keeps focus in the answer box so the submitting keystroke cannot dismiss the verdict', async () => {
    const input = await startCopyRound();
    answer(input);

    await screen.findByTestId('morse-verdict');
    // See the <input> comment in CopyDrill — an autofocused Next button is
    // activated natively by the same Enter that submitted.
    const next = screen.getByRole('button', { name: /^Next$/ });
    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(next);
  });

  it('ignores an auto-repeat Enter so one held keypress cannot answer and advance', async () => {
    const input = await startCopyRound();
    fireEvent.change(input, { target: { value: 'Z' } });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(screen.queryByTestId('morse-verdict')).toBeNull();

    fireEvent.keyDown(input, { key: 'Enter' });
    const verdict = await screen.findByTestId('morse-verdict');
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(screen.getByTestId('morse-verdict')).toBe(verdict);
  });

  it('keeps the previous answer on screen through the next question', async () => {
    const input = await startCopyRound();
    answer(input);
    await screen.findByTestId('morse-verdict');

    fireEvent.click(screen.getByRole('button', { name: /^Next$/ }));

    const previous = await screen.findByTestId('morse-previous-answer');
    expect(previous.textContent).toMatch(/^Previous: (K -\.-|M --) → you typed Z ✗$/);
  });

  it('withholds the Morse hint from the head-copy recap (pure recall)', async () => {
    const input = await startCopyRound('head-copy');
    answer(input);
    await screen.findByTestId('morse-verdict');

    fireEvent.click(screen.getByRole('button', { name: /^Next$/ }));

    const previous = await screen.findByTestId('morse-previous-answer');
    expect(previous.textContent).toMatch(/^Previous: (K|M) → you typed Z ✗$/);
  });
});

describe('resultsToItems (per-character flatten for the confusion matrix)', () => {
  it('aligns each prompt character with its guess positionally', () => {
    const items = resultsToItems([{ prompt: 'KM', guess: 'KR', correct: false, responseMs: 500 }]);
    expect(items).toEqual([
      { sent: 'K', guessed: 'K', correct: true, responseMs: 500 },
      { sent: 'M', guessed: 'R', correct: false, responseMs: 500 },
    ]);
  });

  it('scores a missing/short guess as an empty-guess miss', () => {
    const items = resultsToItems([{ prompt: 'SOS', guess: 'SO', correct: false, responseMs: 0 }]);
    expect(items[2]).toEqual({ sent: 'S', guessed: '', correct: false, responseMs: 0 });
  });

  it('records an extra typed character as an empty-sent insertion error', () => {
    // K→KM: K is a correct copy, but the extra M must not vanish (which would
    // read as a perfect round) — it becomes an empty-sent error item.
    const items = resultsToItems([{ prompt: 'K', guess: 'KM', correct: false, responseMs: 100 }]);
    expect(items).toEqual([
      { sent: 'K', guessed: 'K', correct: true, responseMs: 100 },
      { sent: '', guessed: 'M', correct: false, responseMs: 100 },
    ]);
  });

  it('flattens a multi-question round into per-character items', () => {
    const items = resultsToItems([
      { prompt: 'K', guess: 'K', correct: true, responseMs: 100 },
      { prompt: 'MU', guess: 'MU', correct: true, responseMs: 200 },
    ]);
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.correct)).toBe(true);
  });
});

describe('MorseTrainer server Koch-level hydration', () => {
  beforeEach(() => {
    getMorseProgress.mockClear();
    updateMorseLevel.mockClear();
    window.localStorage.clear();
  });

  it('fetches server progress on mount', async () => {
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    await waitFor(() => expect(getMorseProgress).toHaveBeenCalled());
  });

  it('adopts a cached localStorage level once when the server has none', async () => {
    // Cache a level beyond the base (2) and a server with kochLevelSet:false.
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ kochLevel: 9 }));
    updateMorseLevel.mockResolvedValueOnce({ kochLevel: 9, kochLevelSet: true, adopted: true, settings: null });
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    await waitFor(() => {
      expect(updateMorseLevel).toHaveBeenCalledWith(
        expect.objectContaining({ kochLevel: 9, adopt: true }),
        expect.objectContaining({ silent: true }),
      );
    });
  });

  it('does not adopt when the cached level is only the base default', async () => {
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ kochLevel: 2 }));
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    await waitFor(() => expect(getMorseProgress).toHaveBeenCalled());
    expect(updateMorseLevel).not.toHaveBeenCalled();
  });
});

describe('MorseTrainer failed Koch-level load', () => {
  beforeEach(() => {
    getMorseProgress.mockClear();
    updateMorseLevel.mockClear();
    submitMorseRound.mockClear();
    window.localStorage.clear();
    window.AudioContext = MockAudioContext;
  });
  afterEach(() => { delete window.AudioContext; });

  async function playPerfectRound() {
    // Level 2 pool is K/M: answer from the audible prompt is unknowable here, so
    // use the head-copy verdict-free path and a guess that is always right is
    // not possible; instead drive the round through finishRound via 10 answers
    // and rely on canAdvance being mocked by the caller when needed.
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    for (let i = 0; i < 10; i++) {
      const input = await screen.findByPlaceholderText('????');
      fireEvent.change(input, { target: { value: 'ZZZZZ' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      if (i < 9) fireEvent.click(await screen.findByRole('button', { name: /Next/i }));
    }
  }

  it('shows an error with Retry, then the server level after Retry succeeds', async () => {
    getMorseProgress.mockRejectedValue(new Error('boom'));
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    const levelError = (await screen.findByText('Could not load Koch level')).closest('[role=alert]');
    expect(screen.queryByText(/Best round/)).toBeNull();

    getMorseProgress.mockReset();
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 20, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
    fireEvent.click(within(levelError).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('20')).toBeInTheDocument();
    expect(levelError).not.toBeInTheDocument();
    getMorseProgress.mockReset();
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 2, kochLevelSet: false, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
  });

  it('advances the level from a good round once the server level has loaded', async () => {
    canAdvanceMorseLevel.mockReturnValue(true);
    try {
      await renderMorse({ mode: 'head-copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
      await playPerfectRound();
      await waitFor(() => expect(updateMorseLevel).toHaveBeenCalledWith(
        expect.objectContaining({ kochLevel: 3 }),
        expect.objectContaining({ silent: true }),
      ));
    } finally {
      canAdvanceMorseLevel.mockReset();
    }
  });

  it('sends no level write from a finished round while the load failed, but still submits the round', async () => {
    getMorseProgress.mockRejectedValue(new Error('boom'));
    canAdvanceMorseLevel.mockReturnValue(true);
    try {
      await renderMorse({ mode: 'head-copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
      await playPerfectRound();
      await waitFor(() => expect(submitMorseRound).toHaveBeenCalled());
      expect(updateMorseLevel).not.toHaveBeenCalled();
    } finally {
      canAdvanceMorseLevel.mockReset();
      getMorseProgress.mockReset();
      getMorseProgress.mockResolvedValue({
        days: 30, kochLevel: 2, kochLevelSet: false, settings: null, totalRounds: 0,
        series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
      });
    }
  });
});

describe('MorseTrainer iOS audio unlock', () => {
  // Regression for "audio doesn't work on mobile Safari": iOS starts the
  // AudioContext suspended and resume() is async. If a tone is scheduled before
  // resume() settles, it's laid down against a still-suspended clock and never
  // sounds. The trainer must await resume() (like metronome.js / scorePlayback.js)
  // so no oscillator is ever created while the context is still 'suspended'.
  let createdWhileSuspended;
  let oscCount;
  class SuspendedAudioContext {
    constructor() { this.currentTime = 0; this.destination = {}; this.state = 'suspended'; }
    // Resolve on a macrotask (setTimeout), NOT a microtask. iOS resume latency
    // is real time, and the component must AWAIT it before touching
    // createOscillator. A microtask-resolving mock would let the unawaited
    // (buggy) path pass too — playPrompt's own `await ensureCtx()` yields a
    // microtask, so a microtask state-flip always beats createOscillator
    // regardless of the await. The macrotask makes the missing-await path
    // schedule the oscillator while still 'suspended', so the test fails if the
    // fix regresses.
    resume() { return new Promise((resolve) => { setTimeout(() => { this.state = 'running'; resolve(); }, 0); }); }
    createOscillator() {
      if (this.state === 'suspended') createdWhileSuspended = true;
      oscCount += 1;
      return new MockOscillator();
    }
    createGain() { return new MockGainNode(); }
    close() {}
  }

  beforeEach(() => {
    createdWhileSuspended = false;
    oscCount = 0;
    submitTrainingEntry.mockClear();
    getTrainingStats.mockClear();
    window.AudioContext = SuspendedAudioContext;
  });
  afterEach(() => { delete window.AudioContext; });

  it('awaits resume() before scheduling any tone (no oscillator while suspended)', async () => {
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    // The round input only renders once playMorse has finished, so by here the
    // first tone has been scheduled and played.
    await screen.findByPlaceholderText('????');
    expect(createdWhileSuspended).toBe(false);
  });

  it('ignores a second Start-Round tap during the audio-unlock window (no overlapping prompt)', async () => {
    // While the first play awaits resume() (the iOS unlock window), prompt/playing
    // aren't set yet, so the Start Round button is still live. A second tap in that
    // window must be ignored — otherwise two playPrompt runs schedule two Morse
    // prompts over each other. playMorse uses exactly one oscillator per prompt, so
    // two overlapping prompts would create two oscillators for one round start.
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    const startBtn = await screen.findByRole('button', { name: /Start Round/i });
    // Two synchronous taps land inside the unlock window (resume() resolves on a
    // later macrotask, so neither startRound has reached createOscillator yet).
    fireEvent.click(startBtn);
    fireEvent.click(startBtn);
    await screen.findByPlaceholderText('????');
    expect(oscCount).toBe(1);
  });
});

describe('MorseTrainer Tree reference view', () => {
  it('renders a labeled, reachable node for all 41 characters', async () => {
    const { container } = await renderMorse({ mode: null, onSelectMode: vi.fn() });
    // Every node (including the root) carries its own morse code (or 'start'
    // for the root) as its `title` — the most reliable way to pick each tree
    // node out individually, since letter text alone can collide with other
    // on-screen content (e.g. mode-card labels).
    const chars = Object.keys(MORSE_TABLE);
    for (const ch of chars) {
      const code = MORSE_TABLE[ch];
      const node = container.querySelector(`[title="${code}"]`);
      expect(node, `expected a tree node for "${ch}" (${code})`).toBeTruthy();
      expect(node.textContent).toBe(ch);
    }
  });

  it('centers the start node roughly under "start", not pinned to one edge', async () => {
    const { container } = await renderMorse({ mode: null, onSelectMode: vi.fn() });
    const root = container.querySelector('[title="start"]');
    expect(root).toBeTruthy();
    expect(root.textContent).toBe('·');
    // Regression guard for the reported bug: the root previously rendered
    // displaced toward the DIT side. Its computed x-slot should sit near the
    // horizontal middle of the tree's total width, not near either edge.
    const svg = root.closest('svg');
    const totalWidth = parseFloat(svg.getAttribute('viewBox').split(' ')[2]);
    const rootLeft = parseFloat(root.querySelector('text').getAttribute('x'));
    expect(rootLeft).toBeGreaterThan(totalWidth * 0.3);
    expect(rootLeft).toBeLessThan(totalWidth * 0.7);
  });

  // Regression guard: the tree used to be a fixed-pixel-width block inside an
  // `overflow-x-auto` side column, so most of the 41 characters were off-screen
  // behind a scrollbar on desktop. It must now scale to whatever width it gets.
  it('renders the whole tree as a scalable viewBox with no horizontal scroller', async () => {
    const { container } = await renderMorse({ mode: null, onSelectMode: vi.fn() });
    const svg = container.querySelector('[title="start"]').closest('svg');
    expect(svg.getAttribute('viewBox')).toMatch(/^0 0 \d+ \d+$/);
    expect(svg.getAttribute('class')).toContain('w-full');
    for (let el = svg.parentElement; el && el !== container; el = el.parentElement) {
      expect(el.className).not.toMatch(/overflow-x-auto/);
    }
  });

  // The tree gets the full page width; the compact Length/List views keep the
  // narrow sticky side column beside the drill.
  it('stacks the tree full-width but keeps the other reference views in a side column', async () => {
    const treeRender = await renderMorse({ mode: null, onSelectMode: vi.fn() }, { route: '/post/morse?ref=tree' });
    expect(treeRender.container.querySelector('.xl\\:grid-cols-\\[minmax\\(0\\,1fr\\)_24rem\\]')).toBeNull();
    treeRender.unmount();

    const listRender = await renderMorse({ mode: null, onSelectMode: vi.fn() }, { route: '/post/morse?ref=list' });
    expect(listRender.container.querySelector('.xl\\:grid-cols-\\[minmax\\(0\\,1fr\\)_24rem\\]')).toBeTruthy();
  });
});

describe('isNodeOnPath (live keying highlight gate)', () => {
  // Root's placeholder char is '·' (truthy) and its code is '' — an idle/empty
  // currentPath must not make it read as "matched", or the reference tree lights
  // up the root before the user has keyed anything.
  const root = { char: '·', code: '' };
  const e = { char: 'E', code: '.' };
  const i = { char: 'I', code: '..' };
  const t = { char: 'T', code: '-' };

  it('does not match or highlight the root when currentPath is empty', () => {
    expect(isNodeOnPath(root, '')).toEqual({ matched: false, onPath: false });
  });

  it('matches a node whose code equals the current keyed path', () => {
    expect(isNodeOnPath(i, '..')).toEqual({ matched: true, onPath: false });
  });

  it('marks an ancestor of the current path as onPath but not matched', () => {
    // 'e' ('.') is a prefix of the in-progress path '..' but is not the
    // fully-keyed node itself.
    expect(isNodeOnPath(e, '..')).toEqual({ matched: false, onPath: true });
  });

  it('does not flag a node unrelated to the current path', () => {
    expect(isNodeOnPath(t, '..')).toEqual({ matched: false, onPath: false });
  });
});

// The trainer sounds through its OWN per-mount AudioContext (it close()s it on
// unmount), so it can't inherit the shared lookahead transport's `audioSession`
// option — it claims the iOS `playback` session by hand. Without the claim the
// iPhone's ring/silent switch mutes a pure-synth drill that still says
// "playing..." on screen. jsdom has no `navigator.audioSession`, so these stub
// the shape Safari 16.4+ exposes and read the declared type back off it (#4131).
describe('MorseTrainer iOS audio session', () => {
  beforeEach(() => {
    window.AudioContext = MockAudioContext;
    navigator.audioSession = { type: 'auto' };
  });
  afterEach(() => {
    delete window.AudioContext;
    delete navigator.audioSession;
  });

  it('claims playback while a copy prompt sounds and hands it back after', async () => {
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    // The claim is taken synchronously, before the resume await, so the context
    // comes up on the right session.
    expect(navigator.audioSession.type).toBe('playback');

    // playMorse resolves off the oscillator's `onended`, so the release lands a
    // tick after the prompt stops sounding.
    await waitFor(() => expect(navigator.audioSession.type).toBe('auto'));
  });

  it('recovers the copy drill after an audio resume rejection', async () => {
    let resumes = 0;
    class FlakyAudioContext extends MockAudioContext {
      constructor() { super(); this.state = 'suspended'; }
      resume() {
        resumes += 1;
        if (resumes === 1) return Promise.reject(new Error('permission denied'));
        this.state = 'running';
        return Promise.resolve();
      }
    }
    window.AudioContext = FlakyAudioContext;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });

    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Audio playback could not start');
    expect(navigator.audioSession.type).toBe('auto');

    fireEvent.click(screen.getByRole('button', { name: /Start Round/i }));
    await screen.findByPlaceholderText('????');
    expect(resumes).toBe(2);
    errorSpy.mockRestore();
  });

  it('claims playback while the send sidetone is keyed and hands it back on release', async () => {
    await renderMorse({ mode: 'send', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    await act(async () => { fireEvent.keyDown(window, { code: 'Space' }); });
    expect(navigator.audioSession.type).toBe('playback');

    await act(async () => { fireEvent.keyUp(window, { code: 'Space' }); });
    expect(navigator.audioSession.type).toBe('auto');
  });

  // A tap short enough to end before the resume await settles has a claim but no
  // oscillator yet — stopTone releases before its no-oscillator early return, or
  // the document stays pinned output-only with no release left to call.
  it('releases a claim taken by a press that ended before the audio unlocked', async () => {
    // Resume parks until flushed, reproducing the iOS unlock window.
    let unlock;
    class SlowAudioContext extends MockAudioContext {
      constructor() { super(); this.state = 'suspended'; }
      resume() { return new Promise((r) => { unlock = () => { this.state = 'running'; r(); }; }); }
    }
    window.AudioContext = SlowAudioContext;
    await renderMorse({ mode: 'send', onSelectMode: vi.fn(), onExitMode: vi.fn() });

    fireEvent.keyDown(window, { code: 'Space' });
    expect(navigator.audioSession.type).toBe('playback');
    fireEvent.keyUp(window, { code: 'Space' });
    expect(navigator.audioSession.type).toBe('auto');

    await act(async () => { unlock(); });
    // The superseded startTone must not re-declare on its way out.
    expect(navigator.audioSession.type).toBe('auto');
  });

  it('keeps a newer sidetone claim when an older resume fails', async () => {
    const resumes = [];
    class DeferredAudioContext extends MockAudioContext {
      constructor() { super(); this.state = 'suspended'; }
      resume() {
        return new Promise((resolve, reject) => resumes.push({ resolve, reject }));
      }
    }
    window.AudioContext = DeferredAudioContext;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await renderMorse({ mode: 'send', onSelectMode: vi.fn(), onExitMode: vi.fn() });

    fireEvent.keyDown(window, { code: 'Space' });
    fireEvent.keyUp(window, { code: 'Space' });
    fireEvent.keyDown(window, { code: 'Space' });
    expect(navigator.audioSession.type).toBe('playback');

    await act(async () => { resumes[0].reject(new Error('first resume failed')); });
    expect(navigator.audioSession.type).toBe('playback');

    await act(async () => { resumes[1].resolve(); });
    fireEvent.keyUp(window, { code: 'Space' });
    expect(navigator.audioSession.type).toBe('auto');
    errorSpy.mockRestore();
  });

  // Unmounting inside the unlock window close()s and nulls the per-mount
  // context, so the parked playPrompt resumes with nothing to sound into. It
  // must bail rather than throw into playMorse, and the claim must be gone.
  it('releases and bails when the trainer unmounts inside the unlock window', async () => {
    let unlock;
    class SlowAudioContext extends MockAudioContext {
      constructor() { super(); this.state = 'suspended'; }
      resume() { return new Promise((r) => { unlock = () => { this.state = 'running'; r(); }; }); }
    }
    window.AudioContext = SlowAudioContext;
    const { unmount } = await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });

    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    expect(navigator.audioSession.type).toBe('playback');

    unmount();
    expect(navigator.audioSession.type).toBe('auto');
    await act(async () => { unlock(); });
    expect(navigator.audioSession.type).toBe('auto');
  });
});

// The practice key is the on-screen twin of the spacebar, and both must work
// after the other has been used. Space on a focused button belongs to the
// browser (useKeyCapture stands down for it, #4748), so once a mouse tap parks
// focus on this pad the global claim no longer fires — the pad has to key on
// its own key events or the spacebar goes dead on the control labelled
// "TAP / HOLD SPACE".
describe('MorseTrainer practice key — keyboard parity with the spacebar', () => {
  const makeKeying = () => ({
    beginPress: vi.fn(), endPress: vi.fn(), clear: vi.fn(), pressing: false,
  });
  const pad = () => screen.getByRole('button', { name: /TAP \/ HOLD SPACE/i });

  it('keys on Space while focused, and does not double-fire via the native click', () => {
    const keying = makeKeying();
    render(<KeyPad keying={keying} />);
    const button = pad();
    button.focus();
    expect(document.activeElement).toBe(button);

    fireEvent.keyDown(button, { key: ' ', code: 'Space' });
    expect(keying.beginPress).toHaveBeenCalledTimes(1);
    expect(keying.endPress).not.toHaveBeenCalled();

    fireEvent.keyUp(button, { key: ' ', code: 'Space' });
    expect(keying.endPress).toHaveBeenCalledTimes(1);
    // The keydown preventDefaults, so the browser never synthesizes the click
    // that would key a second time.
    expect(keying.beginPress).toHaveBeenCalledTimes(1);
  });

  it('treats an auto-repeat keydown as one continuous press, not a re-key', () => {
    const keying = makeKeying();
    render(<KeyPad keying={keying} />);
    const button = pad();

    fireEvent.keyDown(button, { key: ' ', code: 'Space' });
    fireEvent.keyDown(button, { key: ' ', code: 'Space', repeat: true });
    fireEvent.keyDown(button, { key: ' ', code: 'Space', repeat: true });

    expect(keying.beginPress).toHaveBeenCalledTimes(1);
  });

  it('ignores keys that are not a press', () => {
    const keying = makeKeying();
    render(<KeyPad keying={keying} />);

    fireEvent.keyDown(pad(), { key: 'a', code: 'KeyA' });

    expect(keying.beginPress).not.toHaveBeenCalled();
  });
});

describe('MorseTrainer — gated onPracticeStart and Finish & save', () => {
  beforeEach(() => {
    window.AudioContext = MockAudioContext;
    submitTrainingEntry.mockClear();
    submitMorseRound.mockClear();
    updateMorseLevel.mockClear();
    canAdvanceMorseLevel.mockReturnValue(true);
  });
  afterEach(() => {
    delete window.AudioContext;
  });

  it('fires onPracticeStart once on first checked send in Send mode', async () => {
    const onPracticeStart = vi.fn();
    await renderMorse({ mode: 'send', onPracticeStart, onExitMode: vi.fn(), onBack: vi.fn() });
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Check'));
    await act(async () => {});
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Practice Another Prompt'));
    fireEvent.click(screen.getByText('Check'));
    await act(async () => {});
    expect(onPracticeStart).toHaveBeenCalledTimes(1);
  });

  it('fires onPracticeStart once on first submit in Copy mode, saves partial round on Finish & save without unlocking kochLevel, and retries failed save', async () => {
    const onPracticeStart = vi.fn();
    const onExitMode = vi.fn();
    submitTrainingEntry.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    submitMorseRound.mockResolvedValue({});

    await renderMorse({ mode: 'copy', onPracticeStart, onExitMode, onBack: vi.fn() });
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    const input = await screen.findByLabelText('Decoded characters');
    expect(onPracticeStart).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    // Answer question 1
    fireEvent.change(input, { target: { value: 'K' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onPracticeStart).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Finish & save' })).toBeInTheDocument();

    // Advance to question 2 and answer it too — onPracticeStart stays at 1
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const input2 = await screen.findByLabelText('Decoded characters');
    await waitFor(() => expect(input2).not.toHaveAttribute('readonly'));
    fireEvent.change(input2, { target: { value: 'M' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    // Click Finish & save with 2 answered items
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));
    await waitFor(() => expect(submitTrainingEntry).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(submitMorseRound).toHaveBeenCalledTimes(1));

    expect(submitTrainingEntry.mock.calls[0][0]).toMatchObject({
      module: 'morse',
      drillType: 'morse-copy',
      questionCount: 2,
    });
    expect(submitMorseRound.mock.calls[0][0].items).toHaveLength(2);
    // Partial round must never advance kochLevel or show the unlock banner
    expect(updateMorseLevel).not.toHaveBeenCalled();
    expect(screen.queryByText(/Next letter unlocked/)).not.toBeInTheDocument();

    // Clicking Finish for Now retries the failed training entry write
    fireEvent.click(screen.getByText('Finish for Now'));
    await waitFor(() => expect(submitTrainingEntry).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onExitMode).toHaveBeenCalledTimes(1));
  });
});

describe('MorseTrainer — unlock banner, verdict counter, and reset confirmation', () => {
  beforeEach(async () => {
    const actualPractice = await vi.importActual('../../../lib/morsePractice.js');
    window.AudioContext = MockAudioContext;
    window.localStorage.clear();
    submitTrainingEntry.mockClear();
    submitMorseRound.mockClear();
    updateMorseLevel.mockClear();
    canAdvanceMorseLevel.mockImplementation(actualPractice.canAdvanceMorseLevel);
    selectMorsePrompt.mockClear();
    selectMorsePrompt.mockImplementation(actualPractice.selectMorsePrompt);
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 2, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
  });

  afterEach(() => {
    delete window.AudioContext;
    window.localStorage.clear();
  });

  async function playAccurateRound() {
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    for (let i = 0; i < 10; i++) {
      const input = await screen.findByLabelText('Decoded characters');
      await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
      const currentPrompt = selectMorsePrompt.mock.results.at(-1)?.value?.text;
      fireEvent.change(input, { target: { value: currentPrompt } });
      fireEvent.keyDown(input, { key: 'Enter' });
      if (i < 9) {
        fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      }
    }
  }

  it('hides the unlock banner on a 90%+ round at 5-9 WPM Farnsworth and keeps it hidden if Farnsworth changes on the results screen', async () => {
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    const farnsworthSlider = screen.getByLabelText('Farnsworth');
    fireEvent.change(farnsworthSlider, { target: { value: '8' } });

    await playAccurateRound();

    expect(await screen.findByText('10 / 10 correct')).toBeInTheDocument();
    expect(screen.queryByText(/Next letter unlocked/)).not.toBeInTheDocument();
    expect(screen.getByText(/requires at least 10 WPM effective speed/i)).toBeInTheDocument();
    expect(updateMorseLevel).not.toHaveBeenCalled();

    // Raising Farnsworth while viewing the completion screen must not fabricate an unlock.
    fireEvent.change(screen.getByLabelText('Farnsworth'), { target: { value: '18' } });
    expect(screen.queryByText(/Next letter unlocked/)).not.toBeInTheDocument();
    expect(screen.getByText(/requires at least 10 WPM effective speed/i)).toBeInTheDocument();
  });

  it('hides the unlock banner and speed note on a 90%+ round at max Koch level', async () => {
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: KOCH_ORDER.length, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });

    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    await playAccurateRound();

    expect(await screen.findByText('10 / 10 correct')).toBeInTheDocument();
    expect(screen.queryByText(/Next letter unlocked/)).not.toBeInTheDocument();
    expect(screen.queryByText(/requires at least 10 WPM effective speed/i)).not.toBeInTheDocument();
    expect(updateMorseLevel).not.toHaveBeenCalled();
  });

  it('keeps the header at Question 1 / 10 while verdictOpen is true and advances to Question 2 / 10 on Next', async () => {
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    const input = await screen.findByLabelText('Decoded characters');

    expect(screen.getByText('Question 1 / 10')).toBeInTheDocument();

    const currentPrompt = selectMorsePrompt.mock.results.at(-1)?.value?.text;
    fireEvent.change(input, { target: { value: currentPrompt } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByTestId('morse-verdict')).toBeInTheDocument();
    expect(screen.getByText('Question 1 / 10')).toBeInTheDocument();
    expect(screen.queryByText('Question 2 / 10')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByLabelText('Decoded characters')).not.toHaveAttribute('readonly'));
    expect(screen.getByText('Question 2 / 10')).toBeInTheDocument();
  });

  it('requires inline confirmation before resetting progress and preserves progress on Cancel and Escape', async () => {
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 7, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });

    const { container } = await renderMorse({ mode: null, onSelectMode: vi.fn() });
    expect(container.textContent).toContain(`Koch level: 7 / ${KOCH_ORDER.length}`);

    const resetTrigger = screen.getByRole('button', { name: /Reset progress/i });
    expect(resetTrigger).toHaveAttribute('type', 'button');

    // First click opens InlineConfirmRow without resetting.
    fireEvent.click(resetTrigger);
    expect(updateMorseLevel).not.toHaveBeenCalled();
    const confirmGroup = screen.getByRole('group', { name: /Reset synced Koch level and best accuracy\?/i });
    expect(confirmGroup).toBeInTheDocument();

    // Cancel closes the row without resetting and returns focus to Reset progress.
    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: /Reset synced Koch level and best accuracy\?/i })).not.toBeInTheDocument();
    expect(updateMorseLevel).not.toHaveBeenCalled();
    expect(container.textContent).toContain(`Koch level: 7 / ${KOCH_ORDER.length}`);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Reset progress/i })));

    // Escape closes the row without resetting and returns focus to Reset progress.
    fireEvent.click(screen.getByRole('button', { name: /Reset progress/i }));
    const confirmGroup2 = screen.getByRole('group', { name: /Reset synced Koch level and best accuracy\?/i });
    fireEvent.keyDown(confirmGroup2, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: /Reset synced Koch level and best accuracy\?/i })).not.toBeInTheDocument();
    expect(updateMorseLevel).not.toHaveBeenCalled();
    expect(container.textContent).toContain(`Koch level: 7 / ${KOCH_ORDER.length}`);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Reset progress/i })));

    // Confirming resets progress and closes the confirmation row.
    fireEvent.click(screen.getByRole('button', { name: /Reset progress/i }));
    const confirmGroup3 = screen.getByRole('group', { name: /Reset synced Koch level and best accuracy\?/i });
    fireEvent.click(within(confirmGroup3).getByRole('button', { name: 'Reset progress' }));

    expect(screen.queryByRole('group', { name: /Reset synced Koch level and best accuracy\?/i })).not.toBeInTheDocument();
    await waitFor(() => expect(updateMorseLevel).toHaveBeenCalledWith(
      expect.objectContaining({ kochLevel: 2 }),
      expect.objectContaining({ silent: true }),
    ));
    expect(container.textContent).toContain(`Koch level: 2 / ${KOCH_ORDER.length}`);
  });
});

describe('MorseTrainer — material unlock gates and pre-round speed threshold', () => {
  beforeEach(async () => {
    const actualPractice = await vi.importActual('../../../lib/morsePractice.js');
    window.AudioContext = MockAudioContext;
    window.localStorage.clear();
    submitTrainingEntry.mockClear();
    submitMorseRound.mockClear();
    updateMorseLevel.mockClear();
    canAdvanceMorseLevel.mockImplementation(actualPractice.canAdvanceMorseLevel);
    selectMorsePrompt.mockClear();
    selectMorsePrompt.mockImplementation(actualPractice.selectMorsePrompt);
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 4, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
  });

  afterEach(() => {
    delete window.AudioContext;
    window.localStorage.clear();
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 2, kochLevelSet: false, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
  });

  it('disables locked material modes with unlock levels at Koch level 4 and enables words at level 8', async () => {
    const first = await renderMorse({ mode: null, onSelectMode: vi.fn() });
    const select = screen.getByLabelText('Material');
    const options = Object.fromEntries([...select.querySelectorAll('option')].map((opt) => [opt.value, opt]));

    expect(options.groups.disabled).toBe(false);
    expect(options.groups.textContent).toBe('groups');
    expect(options.words.disabled).toBe(true);
    expect(options.words.textContent).toContain('8');
    expect(options.qso.disabled).toBe(true);
    expect(options.qso.textContent).toContain('13');
    expect(options.callsigns.disabled).toBe(true);
    expect(options.callsigns.textContent).toContain('24');

    first.unmount();

    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 8, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    const selectAt8 = screen.getByLabelText('Material');
    const optionsAt8 = Object.fromEntries([...selectAt8.querySelectorAll('option')].map((opt) => [opt.value, opt]));
    expect(optionsAt8.groups.disabled).toBe(false);
    expect(optionsAt8.words.disabled).toBe(false);
    expect(optionsAt8.words.textContent).toBe('words');
    expect(optionsAt8.qso.disabled).toBe(true);
    expect(optionsAt8.qso.textContent).toContain('13');
    expect(optionsAt8.callsigns.disabled).toBe(true);
    expect(optionsAt8.callsigns.textContent).toContain('24');
  });

  it('preserves a saved locked material mode and shows fallback notices in settings, copy, and send views', async () => {
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ materialMode: 'words', kochLevel: 4 }));

    const copyRender = await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    expect(screen.getByLabelText('Material')).toHaveValue('words');
    expect(JSON.parse(window.localStorage.getItem('portos-post-morse-prefs')).materialMode).toBe('words');
    // Both settings panel and Copy start screen surface the fallback notice.
    expect(screen.getAllByText(/words unlocks at Koch level 8 — using groups until then\./i)).toHaveLength(2);
    copyRender.unmount();

    await renderMorse({ mode: 'send', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    expect(screen.getAllByText(/words unlocks at Koch level 8 — using groups until then\./i)).toHaveLength(2);
    expect(JSON.parse(window.localStorage.getItem('portos-post-morse-prefs')).materialMode).toBe('words');
  });

  it('keeps the active Send prompt notice aligned with the active selection after resetting progress', async () => {
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ materialMode: 'words', kochLevel: 8 }));
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 8, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });

    await renderMorse({ mode: 'send', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    const initialSelection = selectMorsePrompt.mock.results.at(-1)?.value;
    expect(initialSelection.materialMode).toBe('words');
    expect(initialSelection.fallbackUsed).toBe(false);
    expect(screen.getByText(initialSelection.text)).toBeInTheDocument();
    expect(screen.queryByText(/words unlocks at Koch level 8 — using groups until then\./i)).not.toBeInTheDocument();

    // Confirm Reset progress while the word prompt is still active.
    fireEvent.click(screen.getByRole('button', { name: /Reset progress/i }));
    const confirmGroup = screen.getByRole('group', { name: /Reset synced Koch level and best accuracy\?/i });
    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Reset progress' }));

    // Settings shows live fallback availability for upcoming prompts, but the
    // active Send drill must not falsely claim it is using groups while the
    // original word remains the target.
    expect(screen.getByText(initialSelection.text)).toBeInTheDocument();
    expect(screen.getAllByText(/words unlocks at Koch level 8 — using groups until then\./i)).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem('portos-post-morse-prefs')).materialMode).toBe('words');

    // Advancing to the next prompt picks a fallback group and surfaces the drill notice.
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Practice Another Prompt' }));
    const nextSelection = selectMorsePrompt.mock.results.at(-1)?.value;
    expect(nextSelection.materialMode).toBe('groups');
    expect(nextSelection.fallbackUsed).toBe(true);
    expect(screen.getAllByText(/words unlocks at Koch level 8 — using groups until then\./i)).toHaveLength(2);
  });

  it('keeps the active Copy prompt notice aligned with the active selection after resetting progress', async () => {
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ materialMode: 'words', kochLevel: 8 }));
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 8, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });

    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));
    const input = await screen.findByLabelText('Decoded characters');
    const firstSelection = selectMorsePrompt.mock.results.at(-1)?.value;
    expect(firstSelection.materialMode).toBe('words');
    expect(firstSelection.fallbackUsed).toBe(false);

    // Reset progress while Q1 (a word) is still active.
    fireEvent.click(screen.getByRole('button', { name: /Reset progress/i }));
    const confirmGroup = screen.getByRole('group', { name: /Reset synced Koch level and best accuracy\?/i });
    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Reset progress' }));

    // Only the settings panel shows the live fallback notice while Q1 is active.
    expect(screen.getAllByText(/words unlocks at Koch level 8 — using groups until then\./i)).toHaveLength(1);

    // After submitting Q1 and advancing to Q2, Q2 falls back to groups and the active drill shows the notice.
    fireEvent.change(input, { target: { value: firstSelection.text } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByLabelText('Decoded characters')).not.toHaveAttribute('readonly'));
    const secondSelection = selectMorsePrompt.mock.results.at(-1)?.value;
    expect(secondSelection.materialMode).toBe('groups');
    expect(secondSelection.fallbackUsed).toBe(true);
    expect(screen.getAllByText(/words unlocks at Koch level 8 — using groups until then\./i)).toHaveLength(2);
  });

  it('states the 10 WPM advancement threshold in the Farnsworth hint and flags values below 10 WPM', async () => {
    await renderMorse({ mode: null, onSelectMode: vi.fn() });
    const hint = screen.getByText(/Koch advancement needs 10\+ WPM effective speed/i);
    expect(hint.className).not.toContain('text-port-warning');

    fireEvent.change(screen.getByLabelText('Farnsworth'), { target: { value: '8' } });
    expect(hint.className).toContain('text-port-warning');
  });

  it.each(['copy', 'head-copy'])('states 90%% accuracy and 10+ WPM effective speed on the %s start screen', async (mode) => {
    await renderMorse({ mode, onSelectMode: vi.fn(), onExitMode: vi.fn() });
    expect(screen.getByText(/Hit 90% at 10\+ WPM effective speed to unlock the next letter/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Set speed to 10 WPM/i })).not.toBeInTheDocument();
  });

  it('shows a pre-round speed-gate notice below 10 WPM, lets the learner raise both effective and character WPM to 10, and still allows slow practice', async () => {
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ wpm: 7, effectiveWpm: 7, kochLevel: 4 }));
    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });

    expect(screen.getByText(/Current effective speed \(7 WPM\) is below 10 WPM/i)).toBeInTheDocument();
    // Slow practice remains allowed.
    expect(screen.getByRole('button', { name: /Start Round/i })).not.toBeDisabled();

    // Quick-adjust raises both effectiveWpm and wpm to 10 and clears the notice.
    fireEvent.click(screen.getByRole('button', { name: /Set speed to 10 WPM/i }));
    expect(screen.getByLabelText('Farnsworth')).toHaveValue('10');
    expect(screen.getByLabelText('WPM')).toHaveValue('10');
    expect(screen.queryByText(/Current effective speed .* is below 10 WPM/i)).not.toBeInTheDocument();
  });

  it('keeps WPM intact when raising only Farnsworth from below 10 WPM to 10 WPM', async () => {
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ wpm: 18, effectiveWpm: 6, kochLevel: 4 }));
    await renderMorse({ mode: 'head-copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });

    fireEvent.click(screen.getByRole('button', { name: /Set speed to 10 WPM/i }));
    expect(screen.getByLabelText('Farnsworth')).toHaveValue('10');
    expect(screen.getByLabelText('WPM')).toHaveValue('18');
    expect(screen.queryByRole('button', { name: /Set speed to 10 WPM/i })).not.toBeInTheDocument();
  });

  it('prevents raising Farnsworth after the final slow prompt finishes from retroactively unlocking the next letter', async () => {
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 2, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ wpm: 18, effectiveWpm: 7, kochLevel: 2 }));

    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));

    for (let i = 0; i < 10; i++) {
      const input = await screen.findByLabelText('Decoded characters');
      await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
      await waitFor(() => expect(screen.queryByText(/playing\.\.\./i)).not.toBeInTheDocument());
      const currentPrompt = selectMorsePrompt.mock.results.at(-1)?.value?.text;
      if (i === 9) {
        // Raise Farnsworth to 10 WPM only after the last prompt's audio finished.
        fireEvent.change(screen.getByLabelText('Farnsworth'), { target: { value: '10' } });
      }
      fireEvent.change(input, { target: { value: currentPrompt } });
      fireEvent.keyDown(input, { key: 'Enter' });
      if (i < 9) {
        fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      }
    }

    expect(await screen.findByText('10 / 10 correct')).toBeInTheDocument();
    expect(screen.queryByText(/Next letter unlocked/)).not.toBeInTheDocument();
    expect(screen.getByText(/requires at least 10 WPM effective speed/i)).toBeInTheDocument();
    expect(updateMorseLevel).not.toHaveBeenCalled();
    await waitFor(() => expect(submitMorseRound).toHaveBeenCalledWith(expect.objectContaining({ farnsworthWpm: 7 })));

    // A subsequent round played at 10 WPM from the start does unlock the next letter.
    fireEvent.click(screen.getByRole('button', { name: 'Practice Again' }));
    for (let i = 0; i < 10; i++) {
      const input = await screen.findByLabelText('Decoded characters');
      await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
      await waitFor(() => expect(screen.queryByText(/playing\.\.\./i)).not.toBeInTheDocument());
      const currentPrompt = selectMorsePrompt.mock.results.at(-1)?.value?.text;
      fireEvent.change(input, { target: { value: currentPrompt } });
      fireEvent.keyDown(input, { key: 'Enter' });
      if (i < 9) {
        fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      }
    }

    expect(await screen.findByText(/Next letter unlocked:/)).toBeInTheDocument();
    await waitFor(() => expect(updateMorseLevel).toHaveBeenCalledWith(
      expect.objectContaining({ kochLevel: 3 }),
      expect.objectContaining({ silent: true }),
    ));
  });

  it('blocks advancement if Farnsworth dips below 10 WPM mid-round even when raised back before completion', async () => {
    getMorseProgress.mockResolvedValue({
      days: 30, kochLevel: 2, kochLevelSet: true, settings: null, totalRounds: 0,
      series: { copy: [], 'head-copy': [], send: [] }, confusionMatrix: {}, confusionPairs: [], charAccuracy: [],
    });
    window.localStorage.setItem('portos-post-morse-prefs', JSON.stringify({ wpm: 18, effectiveWpm: 12, kochLevel: 2 }));

    await renderMorse({ mode: 'copy', onSelectMode: vi.fn(), onExitMode: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: /Start Round/i }));

    for (let i = 0; i < 10; i++) {
      const input = await screen.findByLabelText('Decoded characters');
      await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
      await waitFor(() => expect(screen.queryByText(/playing\.\.\./i)).not.toBeInTheDocument());
      const currentPrompt = selectMorsePrompt.mock.results.at(-1)?.value?.text;
      fireEvent.change(input, { target: { value: currentPrompt } });
      fireEvent.keyDown(input, { key: 'Enter' });
      if (i === 0) {
        // Drop speed below 10 WPM before playing Q2.
        fireEvent.change(screen.getByLabelText('Farnsworth'), { target: { value: '7' } });
      } else if (i === 1) {
        // Raise back to 12 WPM for the rest of the round.
        fireEvent.change(screen.getByLabelText('Farnsworth'), { target: { value: '12' } });
      }
      if (i < 9) {
        fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
      }
    }

    expect(await screen.findByText('10 / 10 correct')).toBeInTheDocument();
    expect(screen.queryByText(/Next letter unlocked/)).not.toBeInTheDocument();
    expect(screen.getByText(/requires at least 10 WPM effective speed/i)).toBeInTheDocument();
    expect(updateMorseLevel).not.toHaveBeenCalled();
  });
});
