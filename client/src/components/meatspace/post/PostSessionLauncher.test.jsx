import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

// Mock the API surface the launcher touches on mount (providers + review reps +
// recommendations) so the render tests are deterministic and offline.
//
// getProviders MUST resolve the real wire shape — `{ activeProvider, providers }`,
// not a bare array. This mock used to return `[]`, which made the suite pass
// whether or not the component unwrapped the response, so it stayed green while
// the launcher threw on every mount in the real app. Mirror the server contract
// here or this file proves nothing about provider handling.
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn().mockResolvedValue({
    activeProvider: 'openai',
    providers: [{ id: 'openai', name: 'OpenAI', type: 'api', enabled: true, defaultModel: 'gpt-4' }],
  }),
}));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostReviewReps: vi.fn().mockResolvedValue({ reps: [] }),
  getPostRecommendations: vi.fn().mockResolvedValue({ recommendations: [] }),
  getMorseProgress: vi.fn().mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } }),
  getPostProgress: vi.fn().mockResolvedValue({ series: { byDay: [] } }),
  getMemoryItems: vi.fn().mockResolvedValue([{ id: 'example-memory' }]),
  getLearnDecks: vi.fn().mockResolvedValue([]),
  getPostCognitiveProgress: vi.fn().mockResolvedValue({}),
  getPostBenchmarkProtocol: vi.fn().mockResolvedValue({
    protocolId: 'post-foundation-battery',
    protocolVersion: 1,
    scorerVersion: 'post-deterministic-v1',
    nextFormId: 'a',
    forms: [{ formId: 'a', tasks: [
      { type: 'doubling-chain', domain: 'mental-math', config: { startValue: 5, steps: 8 }, timeLimitSec: 60 },
      { type: 'task-switching', domain: 'cognitive', config: { seed: 'post-foundation-a', count: 12 }, timeLimitSec: 120 },
    ] }],
  }),
  updatePostConfig: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../services/apiSystem.js', () => ({
  getSettings: vi.fn().mockResolvedValue({ timezone: 'UTC' }),
}));

import PostSessionLauncher, { buildCleanConditions, cognitiveSummary, interleaveByDomain } from './PostSessionLauncher';
import toast from '../../ui/Toast';
import { buildOneDrill, buildFullSessionDrills, buildLauncherQuickPlan, collectLauncherDrills } from './postLauncherBuilders';
import { getProviders } from '../../../services/apiProviders.js';
import {
  getPostRecommendations,
  getMorseProgress,
  getPostProgress,
  getPostReviewReps,
  getPostBenchmarkProtocol,
  getMemoryItems,
  getLearnDecks,
  updatePostConfig,
  getPostCognitiveProgress,
} from '../../../services/apiMeatspace.js';

// Pure-function tests for PostSessionLauncher's pre-submit helpers (issue
// #2102 gap #10; structured conditions issue #4442). Both were lifted from
// component-body closures to module scope with explicit parameters
// (`conditions` for buildCleanConditions) so they can be tested directly
// without rendering the launcher or its provider fetch.

describe('buildCleanConditions', () => {
  it('keeps set enum fields and a trimmed note', () => {
    expect(buildCleanConditions({ sleepQuality: 'good', caffeine: '', stress: '', note: '  slept well  ' }))
      .toEqual({ sleepQuality: 'good', note: 'slept well' });
  });

  it('drops unset enum fields', () => {
    expect(buildCleanConditions({ sleepQuality: '', caffeine: '', stress: '', note: '' })).toEqual({});
  });

  it('drops a whitespace-only note', () => {
    expect(buildCleanConditions({ sleepQuality: '', caffeine: '', stress: '', note: '   ' })).toEqual({});
  });

  it('keeps multiple set fields', () => {
    expect(buildCleanConditions({ sleepQuality: 'poor', caffeine: 'high', stress: 'high', note: '' })).toEqual({
      sleepQuality: 'poor',
      caffeine: 'high',
      stress: 'high',
    });
  });

  it('returns an empty object for an empty conditions map', () => {
    expect(buildCleanConditions({})).toEqual({});
  });
});

describe('cognitiveSummary', () => {
  it('summarizes n-back as "<n>-back", defaulting n to 2', () => {
    expect(cognitiveSummary('n-back', {})).toBe('2-back');
    expect(cognitiveSummary('n-back', { n: 3 })).toBe('3-back');
  });

  it('summarizes digit-span as a start–max length range, defaulting to 3–8', () => {
    expect(cognitiveSummary('digit-span', {})).toBe('3–8');
    expect(cognitiveSummary('digit-span', { startLength: 4, maxLength: 9 })).toBe('4–9');
  });

  it('summarizes schulte-table as a size×size grid, defaulting to 5×5', () => {
    expect(cognitiveSummary('schulte-table', {})).toBe('5×5');
    expect(cognitiveSummary('schulte-table', { size: 6 })).toBe('6×6');
  });

  it('summarizes reaction-time as trial count + mode, defaulting to 15 trials (simple)', () => {
    expect(cognitiveSummary('reaction-time', {})).toBe('15 trials (simple)');
    expect(cognitiveSummary('reaction-time', { count: 20, mode: 'choice' })).toBe('20 trials (choice)');
  });

  it('summarizes the Stroop interference mix', () => {
    expect(cognitiveSummary('stroop', {})).toBe('75% conflict');
    expect(cognitiveSummary('stroop', { incongruentPct: 90 })).toBe('90% conflict');
  });

  it('summarizes mental-rotation option complexity', () => {
    expect(cognitiveSummary('mental-rotation', {})).toBe('4 options');
    expect(cognitiveSummary('mental-rotation', { optionCount: 3 })).toBe('3 options');
  });

  it('falls back to "<count> trials" for an unrecognized type with a count', () => {
    expect(cognitiveSummary('future-cognitive-drill', { count: 10 })).toBe('10 trials');
  });
});

describe('interleaveByDomain (issue #2100)', () => {
  it('round-robins one drill per domain in canonical order', () => {
    const drills = [
      { type: 'multiplication', domain: 'math' },
      { type: 'powers', domain: 'math' },
      { type: 'n-back', domain: 'cognitive' },
      { type: 'memory-sequence', domain: 'memory' },
    ];
    const out = interleaveByDomain(drills).map(d => d.type);
    // Round 0: math, cognitive, memory; round 1: math (the second math drill).
    expect(out).toEqual(['multiplication', 'n-back', 'memory-sequence', 'powers']);
  });

  it('preserves per-domain input order', () => {
    const drills = [
      { type: 'a', domain: 'math' },
      { type: 'b', domain: 'math' },
      { type: 'c', domain: 'math' },
    ];
    expect(interleaveByDomain(drills).map(d => d.type)).toEqual(['a', 'b', 'c']);
  });

  it('interleaves unranked domains after the canonical ones, deterministically', () => {
    const drills = [
      { type: 'mystery', domain: 'zzz' },
      { type: 'multiplication', domain: 'math' },
    ];
    expect(interleaveByDomain(drills).map(d => d.type)).toEqual(['multiplication', 'mystery']);
  });

  it('returns an empty array for empty input', () => {
    expect(interleaveByDomain([])).toEqual([]);
    expect(interleaveByDomain()).toEqual([]);
  });
});

describe('PostSessionLauncher render (issue #2100)', () => {
  const baseConfig = {
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10, timeLimitSec: 120 } } },
    llmDrills: { enabled: false, drillTypes: {} },
    cognitive: { enabled: false, drillTypes: {} },
    goals: { streakTarget: 10 },
  };
  const stats = { sessionCount: 3, overall: 70, currentStreak: 4, longestStreak: 8, byDrill: { 'mental-math:multiplication': 70 } };

  const renderLauncher = (props = {}) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={baseConfig}
        recentSessions={[]}
        stats={stats}
        statsWeek={{ sessionCount: 2 }}
        onStart={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
    getPostBenchmarkProtocol.mockResolvedValue({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v1',
      nextFormId: 'a',
      forms: [{ formId: 'a', tasks: [
        { type: 'doubling-chain', domain: 'mental-math', config: { startValue: 5, steps: 8 }, timeLimitSec: 60 },
        { type: 'task-switching', domain: 'cognitive', config: { seed: 'post-foundation-a', count: 12 }, timeLimitSec: 120 },
      ] }],
    });
  });

  it('starts the next fixed benchmark form with versioned metadata', async () => {
    const onStart = vi.fn();
    renderLauncher({ onStart });

    fireEvent.click(screen.getByRole('button', { name: 'Fixed Benchmark' }));

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(getPostBenchmarkProtocol).toHaveBeenCalledWith({ silent: true });
    expect(onStart.mock.calls[0][0].drills).toEqual([
      expect.objectContaining({ type: 'doubling-chain', config: { startValue: 5, steps: 8 } }),
      expect.objectContaining({ type: 'task-switching', config: { seed: 'post-foundation-a', count: 12 } }),
    ]);
    expect(onStart.mock.calls[0][0]).not.toHaveProperty('training');
    expect(onStart.mock.calls[0][0].benchmark).toEqual({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v1',
      formId: 'a',
    });
  });

  it('renders the "Up next" panel with working deep links', async () => {
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'memory-due:song', kind: 'memory-due', title: 'Review "Elements"', detail: 'Due', deepLink: '/post/memory', priority: 0 },
      { id: 'stalled:morse-copy', kind: 'stalled-progression', title: 'Morse: keep climbing', detail: 'Koch 6', deepLink: '/post/morse/copy', priority: 1 },
    ] });
    const { container } = renderLauncher();
    await waitFor(() => expect(screen.getByText('Up next')).toBeTruthy());
    expect(screen.getByText('Review "Elements"')).toBeTruthy();
    expect(container.querySelector('a[href="/post/memory"]')).toBeTruthy();
    expect(container.querySelector('a[href="/post/morse/copy"]')).toBeTruthy();
  });

  it('renders goal progress against a configured goal', async () => {
    renderLauncher();
    await waitFor(() => expect(screen.getByText('Goals')).toBeTruthy());
    // streakTarget 10 with a 4-day streak → "4/10 d".
    expect(screen.getByText(/4\/10/)).toBeTruthy();
  });

  it('does not show streak or weekly-session goals as 0 when the stats reads failed', async () => {
    renderLauncher({
      stats: null,
      statsWeek: null,
      config: { ...baseConfig, goals: { streakTarget: 10, weeklySessions: 5, dailyMinutes: 20 } },
    });
    await waitFor(() => expect(getPostProgress).toHaveBeenCalled());
    expect(screen.queryByText(/0\/10/)).toBeNull();
    expect(screen.queryByText(/0\/5/)).toBeNull();
  });

  it('still renders a real zero streak from a successful stats payload', async () => {
    renderLauncher({
      stats: { ...stats, currentStreak: 0 },
      config: { ...baseConfig, goals: { streakTarget: 10 } },
    });
    await waitFor(() => expect(screen.getByText(/0\/10/)).toBeTruthy());
  });

  it('persists a selected Quick preset and passes the budget plan to the session', async () => {
    const onStart = vi.fn();
    renderLauncher({
      onStart,
      config: {
        ...baseConfig,
        cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true, length: 20 } } },
      },
    });

    const duration = await screen.findByLabelText('Quick session duration');
    fireEvent.change(duration, { target: { value: '10' } });
    await waitFor(() => expect(updatePostConfig).toHaveBeenCalledWith({ quickDurationMin: 10 }, { silent: true }));
    fireEvent.click(screen.getByRole('button', { name: /Quick 10 Min/ }));

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0].plan).toMatchObject({
      targetDurationSec: 600,
      toleranceSec: 30,
      selectedTypes: expect.arrayContaining(['multiplication', 'n-back']),
    });
  });

  it('starts exactly the recommended drill (not the whole domain) for a launcher-targeted rec', async () => {
    const onStart = vi.fn();
    // Enable multiple math drills so a domain-focus would over-queue.
    const multiMathConfig = {
      ...baseConfig,
      mentalMath: { enabled: true, drillTypes: {
        multiplication: { enabled: true, count: 10, timeLimitSec: 120 },
        powers: { enabled: true, count: 8, timeLimitSec: 90 },
        estimation: { enabled: true, count: 5, timeLimitSec: 120 },
      } },
    };
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'weak-skill:mm', kind: 'weak-skill', title: 'Shore up Multiplication', detail: 'x', deepLink: '/post/launcher', drillType: 'multiplication', priority: 0 },
    ] });
    renderLauncher({ onStart, config: multiMathConfig });
    await waitFor(() => expect(screen.getByText('Shore up Multiplication')).toBeTruthy());
    // A launcher-targeted rec renders as a button (does the practice), not a link.
    const row = screen.getByText('Shore up Multiplication').closest('button');
    expect(row).toBeTruthy();
    fireEvent.click(row);
    expect(onStart).toHaveBeenCalledTimes(1);
    const drills = onStart.mock.calls[0][0].drills;
    // Only the recommended drill runs — powers/estimation are NOT queued.
    expect(drills.map(d => d.type)).toEqual(['multiplication']);
  });

  it('auto-starts the requested recommendation when continuing a daily routine', async () => {
    const onStart = vi.fn();
    const onAutoStartConsumed = vi.fn();
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'weak-skill:mm', kind: 'weak-skill', title: 'Shore up Multiplication', detail: 'x', deepLink: '/post/launcher', drillType: 'multiplication', priority: 0 },
    ] });

    renderLauncher({
      onStart,
      autoStartRecommendationId: 'weak-skill:mm',
      onAutoStartConsumed,
      onNavigate: vi.fn(),
    });

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(onStart.mock.calls[0][0].drills.map(d => d.type)).toEqual(['multiplication']);
    expect(onAutoStartConsumed).toHaveBeenCalledTimes(1);
  });

  it('does not auto-start a different lesson when the requested recommendation is stale', async () => {
    const onStart = vi.fn();
    const onAutoStartConsumed = vi.fn();
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'weak-skill:mm', kind: 'weak-skill', title: 'Shore up Multiplication', detail: 'x', deepLink: '/post/launcher', drillType: 'multiplication', priority: 0 },
    ] });

    renderLauncher({
      onStart,
      autoStartRecommendationId: 'stale:missing',
      onAutoStartConsumed,
      onNavigate: vi.fn(),
    });

    await waitFor(() => expect(onAutoStartConsumed).toHaveBeenCalledTimes(1));
    expect(onStart).not.toHaveBeenCalled();
  });

  it('shows a retryable error — not a quiet empty list — when the due-review read fails', async () => {
    getPostReviewReps.mockRejectedValueOnce(new Error('boom'));
    renderLauncher();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Could not load due skill reviews/));
    getPostReviewReps.mockResolvedValue({ reps: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(getPostReviewReps).toHaveBeenCalledTimes(2);
  });

  it('starts nothing and says why when the on-demand review rep fetch fails', async () => {
    const onStart = vi.fn();
    getPostReviewReps.mockResolvedValueOnce({ reps: [] }).mockRejectedValue(new Error('offline'));
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'skill-review:cognitive:n-back:L0', kind: 'skill-review', title: 'Re-verify n-back L0', deepLink: '/post/launcher', drillType: 'n-back', priority: 0 },
    ] });
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Re-verify n-back L0')).toBeTruthy());
    fireEvent.click(screen.getByText('Re-verify n-back L0').closest('button'));
    await waitFor(() => expect(getPostReviewReps).toHaveBeenCalledTimes(2));
    expect(onStart).not.toHaveBeenCalled();
  });

  it('launches a review rep (with markers) for a skill-review recommendation', async () => {
    const onStart = vi.fn();
    getPostReviewReps.mockResolvedValue({ reps: [
      { skillId: 'multiplication:L1', label: 'Multiplication 1×2', type: 'multiplication', module: 'mental-math', config: { count: 5, level: 1, review: true, reviewSkillId: 'multiplication:L1' } },
    ] });
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'skill-review:multiplication:L1', kind: 'skill-review', title: 'Re-verify Multiplication 1×2', detail: 'Maintenance rep due', deepLink: '/post/launcher', drillType: 'multiplication', priority: 0 },
    ] });
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Re-verify Multiplication 1×2')).toBeTruthy());
    fireEvent.click(screen.getByText('Re-verify Multiplication 1×2').closest('button'));
    expect(onStart).toHaveBeenCalledTimes(1);
    const drills = onStart.mock.calls[0][0].drills;
    expect(drills).toHaveLength(1);
    expect(drills[0].isReview).toBe(true);
    expect(drills[0].config.reviewSkillId).toBe('multiplication:L1');
  });

  it('fetches a review rep on demand when it was not preloaded, without starting a normal session', async () => {
    const onStart = vi.fn();
    const rep = { skillId: 'cognitive:n-back:L0', label: 'n-back L0', type: 'n-back', module: 'cognitive', config: { level: 0, review: true, reviewSkillId: 'cognitive:n-back:L0' } };
    // First call (mount preload) returns nothing; the on-demand click fetch finds it.
    getPostReviewReps.mockResolvedValueOnce({ reps: [] }).mockResolvedValue({ reps: [rep] });
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'skill-review:cognitive:n-back:L0', kind: 'skill-review', title: 'Re-verify n-back L0', deepLink: '/post/launcher', drillType: 'n-back', priority: 0 },
    ] });
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Re-verify n-back L0')).toBeTruthy());
    fireEvent.click(screen.getByText('Re-verify n-back L0').closest('button'));
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(onStart.mock.calls[0][0].drills[0].config.reviewSkillId).toBe('cognitive:n-back:L0');
  });

  it('does not start any session when a skill-review rep cannot be found', async () => {
    const onStart = vi.fn();
    getPostReviewReps.mockResolvedValue({ reps: [] }); // never resolves to the rep
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'skill-review:multiplication:L1', kind: 'skill-review', title: 'Re-verify Multiplication', deepLink: '/post/launcher', drillType: 'multiplication', priority: 0 },
    ] });
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Re-verify Multiplication')).toBeTruthy());
    fireEvent.click(screen.getByText('Re-verify Multiplication').closest('button'));
    // A missing rep must NOT fall back to a normal Full POST.
    // Positive signal: the on-demand fetch (the second call after mount) ran;
    // then drain the promise chain that would have started the session.
    await waitFor(() => expect(getPostReviewReps).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(onStart).not.toHaveBeenCalled();
  });

  it('counts training-log time toward the daily-minutes goal', async () => {
    getPostProgress.mockResolvedValue({ series: { byDay: [{ date: new Date().toISOString().split('T')[0], minutes: 15 }] } });
    renderLauncher({ config: { ...baseConfig, goals: { dailyMinutes: 20 } } });
    await waitFor(() => expect(getPostProgress).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/15\/20/)).toBeTruthy());
  });

  it('renders a Morse WPM goal by fetching current Morse speed', async () => {
    renderLauncher({ config: { ...baseConfig, goals: { morseWpmTarget: 20 } } });
    await waitFor(() => expect(getMorseProgress).toHaveBeenCalled());
    // Effective WPM prefers Farnsworth (12) → "12/20".
    await waitFor(() => expect(screen.getByText(/12\/20/)).toBeTruthy());
  });

  it('hides the goals panel when no goals are set', async () => {
    renderLauncher({ config: { ...baseConfig, goals: {} } });
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalled());
    expect(screen.queryByText('Goals')).toBeNull();
  });

  it('disables the start buttons when Session Composition excludes every enabled drill', async () => {
    const onStart = vi.fn();
    renderLauncher({ onStart, config: { ...baseConfig, sessionModules: [] } });
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalled());
    // An explicit empty selection means "no composed sessions" — Full POST is
    // disabled (not silently including all drills), with an explanatory notice.
    expect(screen.getByText('Full Test').closest('button').disabled).toBe(true);
    expect(screen.getByText(/Session Composition excludes every enabled drill/i)).toBeTruthy();
    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart).not.toHaveBeenCalled();
  });

  it('excludes LLM drills from Full POST when sessionModules omits llm-drills', async () => {
    const onStart = vi.fn();
    renderLauncher({
      onStart,
      config: {
        ...baseConfig,
        sessionModules: ['mental-math', 'cognitive'],
        llmDrills: { enabled: true, drillTypes: { 'wit-comeback': { enabled: true, count: 3 } } },
      },
    });
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart).toHaveBeenCalledTimes(1);
    const drills = onStart.mock.calls[0][0].drills;
    expect(drills.some(d => d.type === 'wit-comeback')).toBe(false);
    expect(drills.some(d => d.type === 'multiplication')).toBe(true);
  });

  // Regression: the launcher read getProviders()'s `{ activeProvider, providers }`
  // response as if it were a bare array, so the filter threw on mount, the list
  // stayed empty, and the Wit & Memory panel never rendered its provider hint.
  // Assert the hint appears purely from a loaded provider list (no pinned
  // llmProviderId) — that only happens when the response is unwrapped.
  it('shows the Wit & Memory provider hint once the provider list loads', async () => {
    renderLauncher({
      config: {
        ...baseConfig,
        sessionModules: ['mental-math', 'llm-drills'],
        llmDrills: { enabled: true, drillTypes: { 'wit-comeback': { enabled: true, count: 3 } } },
      },
    });
    expect(await screen.findByText('system default')).toBeInTheDocument();
  });

  // Issue #4732 — the drill's first-run how-to card is one-shot per type, so the
  // sidebar row is the way back to it from the screen you launch a session from.
  it('re-opens a cognitive drill\'s how-to card from the sidebar without starting a run', async () => {
    const onStart = vi.fn();
    renderLauncher({
      onStart,
      config: {
        ...baseConfig,
        // progressive:false → the stored knobs are what the drill runs with.
        cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true, n: 3, progressive: false } } },
      },
    });
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'How N-Back works' }));
    // The card reads against the CONFIGURED lag, not a hardcoded default.
    expect(screen.getByText(/catch when one repeats from 3 steps earlier/i)).toBeTruthy();
    expect(screen.getByRole('list', { name: /example letter stream/i })).toBeTruthy();
    // Reading the rules must never start (or count toward) a scored session.
    expect(onStart).not.toHaveBeenCalled();
    // Nothing to resolve → no ladder fetch on an all-manual cognitive config.
    expect(getPostCognitiveProgress).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /got it/i }));
    expect(screen.queryByText(/catch when one repeats from 3 steps earlier/i)).toBeNull();
  });

  // The DEFAULT: progressive on, so the server swaps in the ladder rung's config
  // at generation time and the stored knobs never reach the drill. Digit-span is
  // the sharpest case — the ladder flips recall to BACKWARD at rung 3, and a card
  // built from the stored config would teach forward recall for a backward run.
  it('teaches the ladder rung for a progressive drill, not the stored knobs', async () => {
    getPostCognitiveProgress.mockResolvedValue({
      'digit-span': {
        type: 'digit-span', level: 3, label: 'backward 4–6', levels: [],
        config: { direction: 'backward', startLength: 4, maxLength: 6 },
      },
    });
    renderLauncher({
      config: {
        ...baseConfig,
        cognitive: { enabled: true, drillTypes: { 'digit-span': { enabled: true, direction: 'forward' } } },
      },
    });
    await waitFor(() => expect(getPostCognitiveProgress).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'How Digit Span works' }));
    expect(screen.getByText(/then type them in reverse/i)).toBeTruthy();
    expect(screen.queryByText(/then type them back in order/i)).toBeNull();
  });
});

// The launcher is the entry point to a DAILY habit, so the actions that start a
// session must be the first thing on the page — they used to sit under Today's
// Status, Goals, Up next, the analytics block, the mode toggle and the
// Conditions form, i.e. below the fold on a laptop (issue #3249).
describe('PostSessionLauncher — Start card (issue #3249)', () => {
  const baseConfig = {
    mentalMath: { enabled: true, drillTypes: {
      multiplication: { enabled: true, count: 10, timeLimitSec: 120 },
      powers: { enabled: true, count: 10, timeLimitSec: 120 },
    } },
    llmDrills: { enabled: false, drillTypes: {} },
    cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true, n: 2 } } },
    goals: { streakTarget: 10 },
  };
  const stats = { sessionCount: 3, overall: 70, currentStreak: 4, longestStreak: 8, byDrill: { 'mental-math:multiplication': 70 } };

  const renderLauncher = (props = {}) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={baseConfig}
        recentSessions={[]}
        stats={stats}
        statsWeek={{ sessionCount: 2 }}
        onStart={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
  });

  it('puts the session starts ahead of status, goals, Up next and the analytics block', async () => {
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'default:full-post', kind: 'default', title: 'Keep your streak going', detail: 'No gaps', deepLink: '/post/launcher', priority: 0 },
    ] });
    renderLauncher();
    await waitFor(() => expect(screen.getByText('Up next')).toBeTruthy());

    // Compare document order: the Full POST button must precede every panel it
    // used to sit below. Node.compareDocumentPosition returns FOLLOWING (4) when
    // the argument comes after the reference node.
    const start = screen.getByText('Full Test');
    for (const label of ["Today's Status", 'Goals', 'Up next']) {
      const el = screen.getByText(label);
      expect(start.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('leads with a CTA that dispatches the top recommendation', async () => {
    const onStart = vi.fn();
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'weak-skill:mental-math:powers', kind: 'weak-skill', title: 'Shore up Powers', detail: '40% accuracy', deepLink: '/post/launcher', drillType: 'powers', priority: 0 },
    ] });
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Start: Shore up Powers')).toBeTruthy());

    fireEvent.click(screen.getByText('Start: Shore up Powers'));
    expect(onStart).toHaveBeenCalledTimes(1);
    // The EXACT recommended drill, not its whole domain.
    const drills = onStart.mock.calls[0][0].drills;
    expect(drills).toHaveLength(1);
    expect(drills[0].type).toBe('powers');
  });

  it('renders the CTA as a link for a routed recommendation', async () => {
    getPostRecommendations.mockResolvedValue({ recommendations: [
      { id: 'memory-due:raven', kind: 'memory-due', title: 'Review "The Raven"', detail: 'Due', deepLink: '/post/memory/raven/spaced', priority: 0 },
    ] });
    const { container } = renderLauncher();
    await waitFor(() => expect(screen.getByText('Start: Review "The Raven"')).toBeTruthy());
    // One click from the launcher into the drill itself — not the item list.
    expect(container.querySelectorAll('a[href="/post/memory/raven/spaced"]')).toHaveLength(2);
  });

  it('falls back to a Full POST CTA when no recommendation loaded', async () => {
    const onStart = vi.fn();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Start: Full Test')).toBeTruthy());
    fireEvent.click(screen.getByText('Start: Full Test'));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0].drills.length).toBeGreaterThan(1);
  });

  it('collapses Conditions by default and keeps a set value when re-collapsed', async () => {
    renderLauncher();
    await waitFor(() => expect(screen.getByText(/Conditions \(optional\)/)).toBeTruthy());
    // Collapsed: no select rendered.
    expect(screen.queryByLabelText('Sleep')).toBeNull();

    const toggle = screen.getByText(/Conditions \(optional\)/).closest('button');
    fireEvent.click(toggle);
    const sleep = screen.getByLabelText('Sleep');
    fireEvent.change(sleep, { target: { value: 'poor' } });

    // Re-collapse, then re-expand — the value survives (state lives above it).
    fireEvent.click(toggle);
    expect(screen.queryByLabelText('Sleep')).toBeNull();
    expect(screen.getByText('· 1 set')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByLabelText('Sleep').value).toBe('poor');
  });
});

// Practice-topic gating (issue #3252). The four fine-grained domains that
// collapse into the single `llm-drills` module could not be separated by the
// coarse sessionModules filter — "Wordplay only" meant unchecking eight drill
// types by hand. A topic toggle now does it in one move.
describe('PostSessionLauncher topic gating (issue #3252)', () => {
  const llmConfig = (topics) => ({
    mentalMath: { enabled: true, drillTypes: {} },
    llmDrills: {
      enabled: true,
      drillTypes: {
        'pun-wordplay': { enabled: true, count: 5 },
        'bridge-word': { enabled: true, count: 5 },
        'wit-comeback': { enabled: true, count: 5 },
        'what-if': { enabled: true, count: 5 },
      },
    },
    cognitive: { enabled: false, drillTypes: {} },
    sessionModules: ['llm-drills'],
    ...(topics ? { topics } : {}),
  });

  const renderWith = (config, onStart) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={config}
        recentSessions={[]}
        stats={{ sessionCount: 1, overall: 70, currentStreak: 1, longestStreak: 1, byDrill: {} }}
        statsWeek={{ sessionCount: 1 }}
        onStart={onStart}
      />
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
  });

  it('composes every llm-drills topic when no topics key is set (legacy config)', async () => {
    const onStart = vi.fn();
    renderWith(llmConfig(null), onStart);
    await waitFor(() => expect(screen.getByText('Full Test')).toBeTruthy());
    fireEvent.click(screen.getByText('Full Test'));

    const types = onStart.mock.calls[0][0].drills.map(d => d.type).sort();
    expect(types).toEqual(['bridge-word', 'pun-wordplay', 'what-if', 'wit-comeback']);
  });

  it('composes ONLY wordplay drills when the sibling llm topics are switched off', async () => {
    const onStart = vi.fn();
    renderWith(llmConfig({ verbal: { enabled: false }, imagination: { enabled: false } }), onStart);
    await waitFor(() => expect(screen.getByText('Full Test')).toBeTruthy());
    fireEvent.click(screen.getByText('Full Test'));

    const types = onStart.mock.calls[0][0].drills.map(d => d.type).sort();
    expect(types).toEqual(['bridge-word', 'pun-wordplay']);
  });

  // Issue #5319: the launcher threads the endpoint's recency window into the
  // Quick composer. Without it the composer keeps resolving each domain to its
  // registry-order drill, so the same practice comes back day after day.
  it("rotates a Quick domain off the recency window the recommendations endpoint reports", async () => {
    const onStart = vi.fn();
    getPostRecommendations.mockResolvedValue({
      recommendations: [],
      recentPractice: { dayKey: "2026-03-02", drillTypes: ["multiplication"], memoryItemIds: [] },
    });
    renderWith({
      ...llmConfig({ verbal: { enabled: false }, imagination: { enabled: false } }),
      mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10 }, powers: { enabled: true, count: 5 } } },
      sessionModules: ["mental-math", "llm-drills"],
    }, onStart);
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole("button", { name: /Quick 5 Min/ }));

    const mathDrills = onStart.mock.calls[0][0].drills.filter(drill => drill.domain === "math");
    expect(mathDrills.map(drill => drill.type)).toEqual(["powers"]);
  });

  it('a disabled topic is excluded from Quick sessions too, not just Full POST', async () => {
    const onStart = vi.fn();
    // The Quick button only renders with ≥2 composable domains, so keep math in
    // alongside wordplay while verbal/imagination are switched off.
    renderWith({
      ...llmConfig({ verbal: { enabled: false }, imagination: { enabled: false } }),
      mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10 } } },
      sessionModules: ['mental-math', 'llm-drills'],
    }, onStart);
    // The label interpolates the domain count, so it spans multiple text nodes
    // — query the button by accessible name, not by a text node.
    const quick = await screen.findByRole('button', { name: /Quick 5 Min/ });
    fireEvent.click(quick);

    for (const drill of onStart.mock.calls[0][0].drills) {
      expect(['pun-wordplay', 'bridge-word', 'multiplication']).toContain(drill.type);
    }
    // Quick picks one drill per domain — math and wordplay only, never the two
    // switched-off llm topics.
    expect(onStart.mock.calls[0][0].drills.map(d => d.domain).sort()).toEqual(['math', 'wordplay']);
  });
});

// Maintenance review reps are drills too. The topic gate has to reach them, or
// switching Cognitive off still mixed an n-back rep into a Quick session (and
// the launcher still advertised it) — contradicting the gate's own promise.
describe('PostSessionLauncher review-rep topic gating (issue #3252)', () => {
  const twoDomainConfig = (topics) => ({
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10 } } },
    llmDrills: { enabled: true, drillTypes: { 'pun-wordplay': { enabled: true, count: 5 } } },
    cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true } } },
    sessionModules: ['mental-math', 'llm-drills', 'cognitive'],
    ...(topics ? { topics } : {}),
  });

  const renderWith = (config, onStart) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={config}
        recentSessions={[]}
        stats={{ sessionCount: 1, overall: 70, currentStreak: 1, longestStreak: 1, byDrill: {} }}
        statsWeek={{ sessionCount: 1 }}
        onStart={onStart}
      />
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [
      { skillId: 'n-back:L2', type: 'n-back', label: 'N-Back level 2', config: { n: 2 } },
    ] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
  });

  it('mixes a review rep into a Quick session while its topic is on', async () => {
    const onStart = vi.fn();
    renderWith(twoDomainConfig(null), onStart);
    await waitFor(() => expect(screen.getByText(/due for a maintenance rep/)).toBeTruthy());
    fireEvent.click(await screen.findByRole('button', { name: /Quick 5 Min/ }));

    expect(onStart.mock.calls[0][0].drills.some(d => d.isReview && d.type === 'n-back')).toBe(true);
  });

  it('mixes a due review rep into Full POST with isReview and reviewSkillId preserved', async () => {
    const onStart = vi.fn();
    renderWith(twoDomainConfig(null), onStart);
    await waitFor(() => expect(screen.getByText(/due for a maintenance rep/)).toBeTruthy());
    fireEvent.click(screen.getByText('Full Test'));

    const drills = onStart.mock.calls[0][0].drills;
    const review = drills.find(d => d.isReview && d.type === 'n-back');
    expect(review).toBeTruthy();
    expect(review.config).toMatchObject({ n: 2, review: true, reviewSkillId: 'n-back:L2' });
  });

  it('drops the review rep — and its launcher nudge — when its topic is switched off', async () => {
    const onStart = vi.fn();
    renderWith(twoDomainConfig({ cognitive: { enabled: false } }), onStart);
    await waitFor(() => expect(screen.getByText('Full Test')).toBeTruthy());
    expect(screen.queryByText(/due for a maintenance rep/)).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: /Quick 5 Min/ }));
    expect(onStart.mock.calls[0][0].drills.some(d => d.isReview)).toBe(false);
    expect(onStart.mock.calls[0][0].drills.some(d => d.type === 'n-back')).toBe(false);
  });
});

describe('buildOneDrill and buildFullSessionDrills — rotation and Full POST reviews', () => {
  const multiDomainConfig = {
    mentalMath: {
      enabled: true,
      drillTypes: {
        multiplication: { enabled: true, count: 10, timeLimitSec: 120 },
        powers: { enabled: true, count: 8, timeLimitSec: 90 },
      },
    },
    cognitive: {
      enabled: true,
      drillTypes: {
        'n-back': { enabled: true, n: 2, length: 20 },
        stroop: { enabled: true, count: 15 },
      },
    },
    llmDrills: {
      enabled: true,
      drillTypes: { 'wit-comeback': { enabled: true, count: 5 } },
    },
    sessionModules: ['mental-math', 'cognitive', 'llm-drills'],
  };

  it('prioritizes a due review rep in buildOneDrill with reviewSkillId preserved', () => {
    const catalog = collectLauncherDrills(
      multiDomainConfig,
      [{ skillId: 'multiplication:L1', type: 'multiplication', label: 'Multiplication 1×2', module: 'mental-math', config: { count: 5, level: 1, review: true, reviewSkillId: 'multiplication:L1' } }],
      { status: 'ready', items: [] },
    );
    const pick = buildOneDrill(catalog, {
      recentSessions: [],
      recommendations: [{ drillType: 'powers' }],
      recentPractice: { dayKey: '2026-12-23', drillTypes: [], memoryItemIds: [] },
    });
    expect(pick).toMatchObject({
      known: true,
      drill: {
        type: 'multiplication',
        isReview: true,
        config: expect.objectContaining({ review: true, reviewSkillId: 'multiplication:L1' }),
      },
    });
  });

  it('rotates away from recently practiced drills instead of picking 90-day mostDone', () => {
    const catalog = collectLauncherDrills(multiDomainConfig, [], { status: 'ready', items: [] });
    const heavyMathHistory = Array.from({ length: 20 }, () => ({
      startedAt: '2026-12-22T10:00:00.000Z',
      tasks: [{ type: 'multiplication' }],
    }));
    const pick = buildOneDrill(catalog, {
      recentSessions: heavyMathHistory,
      recommendations: [],
      recentPractice: { dayKey: '2026-12-23', drillTypes: ['multiplication'], memoryItemIds: [] },
    });
    expect(pick.drill.type).not.toBe('multiplication');
    expect(pick.drill.type).not.toBe('wit-comeback');
    expect(pick.known).toBe(false);
  });

  it('prefers a fresh recommended drill and rotates across enabled domains on consecutive days', () => {
    const catalog = collectLauncherDrills(multiDomainConfig, [], { status: 'ready', items: [] });
    const recPick = buildOneDrill(catalog, {
      recentSessions: [],
      recommendations: [{ drillType: 'powers' }],
      recentPractice: { dayKey: '2026-12-23', drillTypes: [], memoryItemIds: [] },
    });
    expect(recPick.drill.type).toBe('powers');

    const day1 = buildOneDrill(catalog, {
      recentSessions: [],
      recommendations: [],
      recentPractice: { dayKey: '2026-12-23', drillTypes: [], memoryItemIds: [] },
    });
    const day2 = buildOneDrill(catalog, {
      recentSessions: [],
      recommendations: [],
      recentPractice: { dayKey: '2026-12-24', drillTypes: [], memoryItemIds: [] },
    });
    expect(day1.drill.type).not.toBe(day2.drill.type);
    expect(day1.drill.domain).not.toBe(day2.drill.domain);
  });

  it('defers drills with unread tutorials when no history exists', () => {
    const catalog = collectLauncherDrills(multiDomainConfig, [], { status: 'ready', items: [] });
    const pick = buildOneDrill(catalog, {
      recentSessions: [],
      recommendations: [{ drillType: 'n-back' }],
      recentPractice: { dayKey: '2026-12-23', drillTypes: [], memoryItemIds: [] },
      needsHowTo: (type) => type === 'n-back',
    });
    expect(pick.drill.type).not.toBe('n-back');
    expect(pick.known).toBe(false);
  });

  it('preserves manual Quick cap (10) in buildOneDrill for saved manual executive-control configs while flooring progressive configs', () => {
    const manualCatalog = collectLauncherDrills({
      mentalMath: { enabled: false, drillTypes: {} },
      llmDrills: { enabled: false, drillTypes: {} },
      cognitive: {
        enabled: true,
        drillTypes: {
          'task-switching': { enabled: true, progressive: false, count: 30, ruleCount: 3 },
        },
      },
      sessionModules: ['cognitive'],
    }, [], { status: 'ready', items: [] });

    const manualPick = buildOneDrill(manualCatalog, {
      recentSessions: [],
      recommendations: [],
      recentPractice: { dayKey: '2026-12-23', drillTypes: [], memoryItemIds: [] },
    });
    expect(manualPick.drill.type).toBe('task-switching');
    expect(manualPick.drill.config.count).toBe(10);
    expect(manualPick.drill.config.ruleCount).toBe(3);

    const progressiveCatalog = collectLauncherDrills({
      mentalMath: { enabled: false, drillTypes: {} },
      llmDrills: { enabled: false, drillTypes: {} },
      cognitive: {
        enabled: true,
        drillTypes: {
          'go-no-go': { enabled: true, progressive: true, count: 10 },
        },
      },
      sessionModules: ['cognitive'],
    }, [], { status: 'ready', items: [] });

    const progressivePick = buildOneDrill(progressiveCatalog, {
      recentSessions: [],
      recommendations: [],
      recentPractice: { dayKey: '2026-12-23', drillTypes: [], memoryItemIds: [] },
    });
    expect(progressivePick.drill.type).toBe('go-no-go');
    expect(progressivePick.drill.config.count).toBe(20);
  });

  it('exempts due learn-cards from the 3-day recency window on Day 2 in buildOneDrill', () => {
    const learnConfig = {
      ...multiDomainConfig,
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } },
    };
    const catalog = collectLauncherDrills(
      learnConfig,
      [],
      { status: 'ready', items: [] },
      { status: 'ready', deckCount: 1, dueCount: 3 },
    );

    // Day 2: learn-cards was practiced on Day 1 (in recentPractice) but is due again today.
    const day2Pick = buildOneDrill(catalog, {
      recentSessions: [{ tasks: [{ type: 'learn-cards' }] }],
      recommendations: [{ id: 'learn-due', kind: 'learn-due', drillType: 'learn-cards', practicedToday: false }],
      recentPractice: { dayKey: '2026-12-24', drillTypes: ['learn-cards'], memoryItemIds: [] },
    });
    expect(day2Pick.drill.type).toBe('learn-cards');

    // Once learn-cards is already practiced TODAY, it yields to other unpracticed drills.
    const afterTodayPick = buildOneDrill(catalog, {
      recentSessions: [{ tasks: [{ type: 'learn-cards' }] }],
      recommendations: [{ id: 'learn-due', kind: 'learn-due', drillType: 'learn-cards', practicedToday: true }],
      recentPractice: { dayKey: '2026-12-24', drillTypes: ['learn-cards'], memoryItemIds: [] },
    });
    expect(afterTodayPick.drill.type).not.toBe('learn-cards');

    // Heuristic recommendations (weak-skill) still obey the 3-day recency window.
    const heuristicPick = buildOneDrill(catalog, {
      recentSessions: [{ tasks: [{ type: 'multiplication' }] }],
      recommendations: [{ id: 'weak-skill:mental-math:multiplication', kind: 'weak-skill', drillType: 'multiplication', practicedToday: false }],
      recentPractice: { dayKey: '2026-12-24', drillTypes: ['multiplication'], memoryItemIds: [] },
    });
    expect(heuristicPick.drill.type).not.toBe('multiplication');
  });

  it('passes recentPractice into buildOneDrill from PostSessionLauncher startOne mode', async () => {
    const onStartOne = vi.fn();
    getPostRecommendations.mockResolvedValue({
      recommendations: [],
      recentPractice: { dayKey: '2026-12-23', drillTypes: ['multiplication'], memoryItemIds: [] },
    });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMemoryItems.mockResolvedValue([]);
    getLearnDecks.mockResolvedValue([]);

    render(
      <MemoryRouter>
        <PostSessionLauncher
          config={{
            mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10 }, powers: { enabled: true, count: 8 } } },
            cognitive: { enabled: false, drillTypes: {} },
            llmDrills: { enabled: false, drillTypes: {} },
            sessionModules: ['mental-math'],
          }}
          recentSessions={[{ startedAt: '2026-12-22T10:00:00.000Z', tasks: [{ type: 'multiplication' }] }]}
          stats={null}
          statsWeek={null}
          onStart={vi.fn()}
          startOne
          onStartOne={onStartOne}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onStartOne).toHaveBeenCalledTimes(1));
    expect(onStartOne.mock.calls[0][0].type).toBe('powers');
  });

  it('launches the runnable startOne drill even when recommendations[0] is a different drill', async () => {
    const onStartOne = vi.fn();
    getPostRecommendations.mockResolvedValue({
      recommendations: [
        {
          id: 'benchmark:foundation',
          kind: 'benchmark-due',
          title: 'Run baseline benchmark',
          deepLink: '/post/launcher?start=benchmark',
          drillType: null,
        },
      ],
      recentPractice: { dayKey: '2026-12-23', drillTypes: ['multiplication'], memoryItemIds: [] },
    });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMemoryItems.mockResolvedValue([]);
    getLearnDecks.mockResolvedValue([]);

    render(
      <MemoryRouter>
        <PostSessionLauncher
          config={{
            mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10 }, powers: { enabled: true, count: 8 } } },
            cognitive: { enabled: false, drillTypes: {} },
            llmDrills: { enabled: false, drillTypes: {} },
            sessionModules: ['mental-math'],
          }}
          recentSessions={[{ startedAt: '2026-12-22T10:00:00.000Z', tasks: [{ type: 'multiplication' }] }]}
          stats={null}
          statsWeek={null}
          onStart={vi.fn()}
          startOne
          onStartOne={onStartOne}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onStartOne).toHaveBeenCalledTimes(1));
    expect(onStartOne.mock.calls[0][0].type).toBe('powers');
  });

  it('interleaves due review reps in buildFullSessionDrills and preserves config.reviewSkillId', () => {
    const catalog = collectLauncherDrills(
      multiDomainConfig,
      [
        { skillId: 'multiplication:L1', type: 'multiplication', label: 'Multiplication 1×2', module: 'mental-math', config: { count: 5, level: 1, review: true, reviewSkillId: 'multiplication:L1' } },
        { skillId: 'cognitive:n-back:L0', type: 'n-back', label: 'n-back L0', module: 'cognitive', config: { n: 1, level: 0, review: true, reviewSkillId: 'cognitive:n-back:L0' } },
      ],
      { status: 'ready', items: [] },
    );
    const drills = buildFullSessionDrills(catalog);
    const reviews = drills.filter(d => d.isReview);
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toMatchObject({ type: 'multiplication', domain: 'math', isReview: true, config: expect.objectContaining({ review: true, reviewSkillId: 'multiplication:L1' }) });
    expect(reviews[1]).toMatchObject({ type: 'n-back', domain: 'cognitive', isReview: true, config: expect.objectContaining({ review: true, reviewSkillId: 'cognitive:n-back:L0' }) });
    // Interleaved: round 0 leads with math review, cognitive review, then verbal drill.
    expect(drills.slice(0, 3).map(d => d.domain)).toEqual(['math', 'cognitive', 'verbal']);
  });
});

// The mirror the Practice Plan preview uses (composedSessionDrillTypes) gates on
// the module-level `enabled` flag; the launcher used to ignore it for math only,
// so a `mentalMath.enabled: false` config previewed as "no Mental Math" while a
// Full POST still ran all five math drills.
describe('PostSessionLauncher honors the mentalMath module flag (issue #3252)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
  });

  it('composes no math drills when mentalMath.enabled is false', async () => {
    const onStart = vi.fn();
    render(
      <MemoryRouter>
        <PostSessionLauncher
          config={{
            mentalMath: { enabled: false, drillTypes: { multiplication: { enabled: true, count: 10 } } },
            cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true } } },
            llmDrills: { enabled: false, drillTypes: {} },
          }}
          recentSessions={[]}
          stats={{ sessionCount: 1, overall: 70, currentStreak: 1, longestStreak: 1, byDrill: {} }}
          statsWeek={{ sessionCount: 1 }}
          onStart={onStart}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('Full Test')).toBeTruthy());
    fireEvent.click(screen.getByText('Full Test'));

    expect(onStart.mock.calls[0][0].drills.map(d => d.type)).toEqual(['n-back']);
  });
});

describe('PostSessionLauncher composed memory drills (issue #3254)', () => {
  const memoryItems = [{
    id: 'example-memory',
    content: { lines: [{ text: 'First line' }, { text: 'Second line' }] },
    mastery: { overallPct: 20 },
  }];

  const memoryConfig = (overrides = {}) => ({
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10 } } },
    llmDrills: { enabled: false, drillTypes: {} },
    cognitive: { enabled: false, drillTypes: {} },
    memory: {
      enabled: true,
      drillTypes: {
        'memory-sequence': { enabled: true, count: 4 },
        'memory-element-flash': { enabled: false, count: 6 },
      },
      items: {},
    },
    sessionModules: ['mental-math', 'memory'],
    ...overrides,
  });

  const renderWith = (config, onStart) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={config}
        recentSessions={[]}
        stats={{ sessionCount: 1, overall: 70, currentStreak: 1, longestStreak: 1, byDrill: {} }}
        statsWeek={{ sessionCount: 1 }}
        onStart={onStart}
      />
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMemoryItems.mockResolvedValue(memoryItems);
  });

  it('adds enabled memory drill types to Full and Quick sessions', async () => {
    const onStart = vi.fn();
    let resolveMemoryItems;
    getMemoryItems.mockReturnValue(new Promise(resolve => { resolveMemoryItems = resolve; }));
    renderWith(memoryConfig(), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalledWith({ silent: true }));
    await act(async () => {
      resolveMemoryItems(memoryItems);
    });

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'memory-sequence',
        domain: 'memory',
        config: { count: 4, memoryItemId: 'example-memory', dueOnly: true },
        timeLimitSec: 90,
      }),
    ]));
    expect(onStart.mock.calls[0][0].drills.some(d => d.type === 'memory-element-flash')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /Quick 5 Min/ }));
    expect(onStart.mock.calls[1][0].drills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'memory-sequence',
        domain: 'memory',
        config: { count: 3, memoryItemId: 'example-memory', dueOnly: true },
      }),
    ]));
  });

  it('composes Learn cards only while some are due, and only that many', async () => {
    const learn = { learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } } };
    const composed = async (decks, config = learn) => {
      getLearnDecks.mockResolvedValue(decks);
      getMemoryItems.mockResolvedValue([]);
      const onStart = vi.fn();
      const { unmount } = renderWith(memoryConfig({ sessionModules: ['mental-math', 'learn'], ...config }), onStart);
      await act(async () => {});
      fireEvent.click(screen.getByText('Full Test'));
      // Quick needs two domains, so without Learn it is not offered at all.
      const quick = screen.queryByRole('button', { name: /Quick 5 Min/ });
      if (quick) fireEvent.click(quick);
      unmount();
      return onStart.mock.calls.map(([run]) => run.drills.find(d => d.type === 'learn-cards')?.config);
    };
    expect(await composed([{ dueCount: 0 }])).toEqual([undefined]);
    expect(await composed([{ dueCount: 4 }, { dueCount: 3 }])).toEqual([{ count: 7 }, { count: 5 }]);
    expect(await composed([{ dueCount: 4 }], { ...learn, topics: { learn: { enabled: false } } })).toEqual([undefined]);
  });

  it('does not compose memory when no items exist', async () => {
    const onStart = vi.fn();
    getMemoryItems.mockResolvedValue([]);
    renderWith(memoryConfig(), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills.map(d => d.type)).toEqual(['multiplication']);
  });

  it('does not compose memory when every item is disabled in the Practice Plan', async () => {
    const onStart = vi.fn();
    renderWith(memoryConfig({
      memory: {
        enabled: true,
        drillTypes: { 'memory-sequence': { enabled: true, count: 4 } },
        items: { 'example-memory': { enabled: false } },
      },
    }), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills.some(d => d.domain === 'memory')).toBe(false);
  });

  it('marks composed Full and Quick memory drills with dueOnly while leaving explicit focus practice unconstrained', async () => {
    const onStart = vi.fn();
    renderWith(memoryConfig(), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    const fullMemory = onStart.mock.calls[0][0].drills.find(d => d.domain === 'memory');
    expect(fullMemory?.config?.dueOnly).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Quick 5 Min/ }));
    const quickMemory = onStart.mock.calls[1][0].drills.find(d => d.domain === 'memory');
    expect(quickMemory?.config?.dueOnly).toBe(true);
  });

  it('omits memory from composed sessions when no enabled item is due', async () => {
    const onStart = vi.fn();
    getMemoryItems.mockResolvedValue([{
      id: 'example-memory',
      content: { lines: [{ text: 'First line' }, { text: 'Second line' }] },
      mastery: { overallPct: 20 },
      schedule: { nextReview: '2999-01-01T00:00:00.000Z' },
    }]);
    renderWith(memoryConfig(), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills.some(d => d.domain === 'memory')).toBe(false);
    // Quick requires two domains, so with memory not due it is not offered.
    expect(screen.queryByRole('button', { name: /Quick 5 Min/ })).toBeNull();
  });

  it('omits memory from composed sessions when removed from sessionModules', async () => {
    const onStart = vi.fn();
    renderWith(memoryConfig({ sessionModules: ['mental-math'] }), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills.some(d => d.domain === 'memory')).toBe(false);
  });

  it('omits Element Flash when the built-in elements item is unavailable', async () => {
    const onStart = vi.fn();
    getMemoryItems.mockResolvedValue([{
      id: 'example-memory',
      content: { lines: [{ text: 'First line' }, { text: 'Second line' }] },
      mastery: { overallPct: 0 },
    }]);
    renderWith(memoryConfig({
      memory: {
        enabled: true,
        drillTypes: { 'memory-element-flash': { enabled: true, count: 6 } },
        items: {},
      },
    }), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills.some(d => d.type === 'memory-element-flash')).toBe(false);
  });

  it('pins Element Flash to the compatible elements item', async () => {
    const onStart = vi.fn();
    getMemoryItems.mockResolvedValue([
      { id: 'example-memory', content: { lines: [{ text: 'First' }, { text: 'Second' }] }, mastery: { overallPct: 0 } },
      { id: 'elements-song', content: { lines: [{ text: 'Hydrogen' }, { text: 'Helium' }] }, mastery: { overallPct: 90 } },
    ]);
    renderWith(memoryConfig({
      memory: {
        enabled: true,
        drillTypes: { 'memory-element-flash': { enabled: true, count: 6 } },
        items: {},
      },
    }), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'memory-element-flash',
        config: { count: 6, memoryItemId: 'elements-song', dueOnly: true },
      }),
    ]));
  });

  it('omits Sequence Recall when no enabled item has two usable lines', async () => {
    const onStart = vi.fn();
    getMemoryItems.mockResolvedValue([{
      id: 'one-line',
      content: { lines: [{ text: 'Only line' }] },
      mastery: { overallPct: 0 },
    }]);
    renderWith(memoryConfig(), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills.some(d => d.type === 'memory-sequence')).toBe(false);
  });

  it('pins Sequence Recall to a compatible item instead of a lower-mastery one-line item', async () => {
    const onStart = vi.fn();
    getMemoryItems.mockResolvedValue([
      { id: 'one-line', content: { lines: [{ text: 'Only line' }] }, mastery: { overallPct: 0 } },
      { id: 'runnable', content: { lines: [{ text: 'First' }, { text: 'Second' }] }, mastery: { overallPct: 80 } },
    ]);
    renderWith(memoryConfig(), onStart);
    await waitFor(() => expect(getMemoryItems).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'memory-sequence',
        config: { count: 4, memoryItemId: 'runnable', dueOnly: true },
      }),
    ]));
  });
});

describe('PostSessionLauncher — POST section discoverability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getLearnDecks.mockResolvedValue([]);
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    updatePostConfig.mockResolvedValue({});
  });

  const config = {
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true } } },
    llmDrills: { enabled: false, drillTypes: {} },
    cognitive: { enabled: false, drillTypes: {} },
  };

  const hrefs = (root) => [...root.querySelectorAll('a')].map(a => a.getAttribute('href'));

  const renderIt = (props = {}) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={config}
        recentSessions={[]}
        stats={null}
        statsWeek={null}
        onStart={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );

  it('offers the catalog alongside the enabled-drill summaries', async () => {
    const { container } = renderIt();
    await waitFor(() => expect(hrefs(container)).toContain('/post/explore'));
    expect(screen.getByText('Browse every test type')).toBeInTheDocument();
  });

  it('points an install with nothing enabled at the catalog, not just Config', async () => {
    const { container } = renderIt({ config: { mentalMath: { drillTypes: {} }, llmDrills: { drillTypes: {} }, cognitive: { drillTypes: {} } } });
    await waitFor(() => expect(screen.getByText('No drills enabled yet.')).toBeInTheDocument());
    expect(hrefs(container)).toEqual(expect.arrayContaining(['/post/explore', '/post/plan']));
  });

  it('shows a compact Learn Cards setup card linking to /post/learn when zero decks exist and Learn is enabled', async () => {
    const onStart = vi.fn();
    getLearnDecks.mockResolvedValue([]);
    const { container } = renderIt({
      onStart,
      config: {
        ...config,
        sessionModules: ['mental-math', 'learn'],
        learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } },
      },
    });
    await waitFor(() => expect(screen.getByRole('link', { name: /Set up Learn Cards/ })).toBeInTheDocument());
    expect(container.querySelectorAll('a[href="/post/learn"]')).toHaveLength(1);
    const learnSection = screen.getByRole('region', { name: 'Learn Cards setup' });
    const fullTestBtn = screen.getByRole('button', { name: 'Full Test' });
    expect(fullTestBtn.compareDocumentPosition(learnSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Primary column places the Learn setup strip directly below PostStartCard, before the sidebar drill lists.
    const mathHeading = screen.getByRole('heading', { name: 'Mental Math' });
    expect(learnSection.compareDocumentPosition(mathHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Learn stays out of composed sessions until due cards exist.
    fireEvent.click(screen.getByText('Full Test'));
    expect(onStart.mock.calls[0][0].drills.some(d => d.type === 'learn-cards')).toBe(false);
  });

  it('hides the Learn Cards setup card when the user already has a deck with zero due cards', async () => {
    getLearnDecks.mockResolvedValue([{ id: 'deck-1', title: 'Example Deck', dueCount: 0 }]);
    renderIt({
      config: {
        ...config,
        sessionModules: ['mental-math', 'learn'],
        learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } },
      },
    });
    await waitFor(() => expect(getLearnDecks).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('link', { name: /Set up Learn Cards/ })).toBeNull();
  });

  it('hides the Learn Cards setup card when Learn is disabled or removed from sessionModules', async () => {
    getLearnDecks.mockResolvedValue([]);
    for (const override of [
      { learn: { enabled: false, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } } },
      { learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: false, count: 10 } } } },
      { topics: { learn: { enabled: false } } },
      { sessionModules: ['mental-math'] },
    ]) {
      const { unmount } = renderIt({
        config: {
          ...config,
          sessionModules: ['mental-math', 'learn'],
          learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } },
          ...override,
        },
      });
      await waitFor(() => expect(getLearnDecks).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByRole('link', { name: /Set up Learn Cards/ })).toBeNull();
      unmount();
    }
  });

  it('does not treat a Learn deck load failure as a zero-deck state', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getLearnDecks.mockRejectedValue(new Error('network error'));
    renderIt({
      config: {
        ...config,
        sessionModules: ['mental-math', 'learn'],
        learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } },
      },
    });
    await waitFor(() => expect(getLearnDecks).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('link', { name: /Set up Learn Cards/ })).toBeNull();
    warn.mockRestore();
  });

  const executiveControlDisabledConfig = {
    ...config,
    sessionModules: ['mental-math', 'cognitive'],
    cognitive: {
      enabled: true,
      drillTypes: {
        'n-back': { enabled: true, n: 2 },
        'task-switching': { enabled: false },
        'go-no-go': { enabled: false },
        flanker: { enabled: false },
      },
    },
  };

  it('shows the executive-control opt-in card with a /post/config?tab=cognitive link when all three pack drills are disabled', async () => {
    const { container } = renderIt({ config: executiveControlDisabledConfig });
    await waitFor(() => expect(screen.getByRole('button', { name: /Enable executive-control drills/ })).toBeInTheDocument());
    expect(container.querySelector('a[href="/post/config?tab=cognitive"]')).toBeTruthy();
  });

  it('hides the executive-control opt-in card when Cognitive is disabled, excluded, or any pack drill is enabled', async () => {
    for (const override of [
      { cognitive: { ...executiveControlDisabledConfig.cognitive, enabled: false } },
      { sessionModules: ['mental-math'] },
      { topics: { cognitive: { enabled: false } } },
      {
        cognitive: {
          ...executiveControlDisabledConfig.cognitive,
          drillTypes: {
            ...executiveControlDisabledConfig.cognitive.drillTypes,
            'task-switching': { enabled: true },
          },
        },
      },
    ]) {
      const { unmount } = renderIt({
        config: { ...executiveControlDisabledConfig, ...override },
      });
      await waitFor(() => expect(getPostRecommendations).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByRole('button', { name: /Enable executive-control drills/ })).toBeNull();
      unmount();
    }
  });

  it('enables all three executive-control drills in one click, disables while saving, updates config, and reloads recommendations', async () => {
    const onConfigChange = vi.fn();
    let resolveUpdate;
    updatePostConfig.mockImplementation(() => new Promise((resolve) => { resolveUpdate = resolve; }));
    const mergedConfig = {
      ...executiveControlDisabledConfig,
      cognitive: {
        enabled: true,
        drillTypes: {
          'n-back': { enabled: true, n: 2 },
          'task-switching': { enabled: true },
          'go-no-go': { enabled: true },
          flanker: { enabled: true },
        },
      },
    };

    renderIt({ config: executiveControlDisabledConfig, onConfigChange });
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalledTimes(1));

    const button = screen.getByRole('button', { name: /Enable executive-control drills/ });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(updatePostConfig).toHaveBeenCalledTimes(1);
    expect(updatePostConfig).toHaveBeenCalledWith(
      {
        cognitive: {
          drillTypes: {
            'task-switching': { enabled: true },
            'go-no-go': { enabled: true },
            flanker: { enabled: true },
          },
        },
      },
      { silent: true },
    );

    await act(async () => { resolveUpdate(mergedConfig); });
    expect(onConfigChange).toHaveBeenCalledWith(mergedConfig);
    expect(getPostRecommendations).toHaveBeenCalledTimes(2);
    expect(button).not.toBeDisabled();
  });

  it('shows a toast error and re-enables the opt-in button when updatePostConfig fails', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => {});
    const onConfigChange = vi.fn();
    updatePostConfig.mockRejectedValue(new Error('disk full'));

    renderIt({ config: executiveControlDisabledConfig, onConfigChange });
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalledTimes(1));

    const button = screen.getByRole('button', { name: /Enable executive-control drills/ });
    fireEvent.click(button);

    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Could not enable executive-control drills: disk full'));
    expect(onConfigChange).not.toHaveBeenCalled();
    expect(getPostRecommendations).toHaveBeenCalledTimes(1);
    expect(button).not.toBeDisabled();
    errorSpy.mockRestore();
  });
});

describe('PostSessionLauncher — resume banner and overwrite guard', () => {
  const config = {
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10, timeLimitSec: 120 } } },
    cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true, length: 20 } } },
    llmDrills: { enabled: false, drillTypes: {} },
    goals: {},
  };

  const renderLauncher = (props = {}) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={config}
        recentSessions={[]}
        stats={{ sessionCount: 1, overall: 80, currentStreak: 1, longestStreak: 1 }}
        statsWeek={{ sessionCount: 1 }}
        onStart={vi.fn()}
        onNavigate={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
    getMemoryItems.mockResolvedValue([]);
    getLearnDecks.mockResolvedValue([]);
  });

  it.each([
    { state: 'drilling', completedCount: 1, totalCount: 3, runType: 'Scored', progressText: /1 of 3 drills completed/ },
    { state: 'between-drills', completedCount: 2, totalCount: 4, runType: 'Training', progressText: /2 of 4 drills completed/ },
    { state: 'complete', completedCount: 2, totalCount: 2, runType: 'Benchmark', progressText: /2 of 2 drills completed/ },
  ])('renders the resume banner for a $runType run in $state state and wires Resume/Discard', async ({ state, completedCount, totalCount, runType, progressText }) => {
    const onResumeRun = vi.fn();
    const onDiscardRun = vi.fn();
    renderLauncher({
      activeRun: { state, completedCount, totalCount, runType },
      onResumeRun,
      onDiscardRun,
    });
    await act(async () => {});

    const banner = screen.getByRole('region', { name: 'In-progress session' });
    expect(banner.textContent).toMatch(new RegExp(runType));
    expect(banner.textContent).toMatch(progressText);

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onResumeRun).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onDiscardRun).toHaveBeenCalledTimes(1);
  });

  it('prompts inline before overwriting a saved run when clicking a new start button', async () => {
    const onStart = vi.fn();
    renderLauncher({
      activeRun: { state: 'between-drills', completedCount: 1, totalCount: 3, runType: 'Scored' },
      onStart,
    });
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    expect(onStart).not.toHaveBeenCalled();

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/replace your saved Scored run/i);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onStart).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][1]).toEqual({ confirmedOverwrite: true });
  });

  it('guards ?start=one with inline overwrite confirmation when a saved run is active', async () => {
    const onStartOne = vi.fn();
    const onNavigate = vi.fn();
    renderLauncher({
      activeRun: { state: 'drilling', completedCount: 0, totalCount: 2, runType: 'Scored' },
      startOne: true,
      onStartOne,
      onNavigate,
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/replace your saved Scored run/i);
    expect(onStartOne).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    expect(onStartOne).toHaveBeenCalledTimes(1);
    expect(onStartOne.mock.calls[0][1]).toEqual({ confirmedOverwrite: true });
  });

  it('preserves returnTo while clearing start=one when cancelling a ?start=one overwrite prompt', async () => {
    const onStartOne = vi.fn();
    const onNavigate = vi.fn();
    render(
      <MemoryRouter initialEntries={['/post/launcher?start=one&returnTo=%2Fmusic-video%2Fexample%2Fshots']}>
        <PostSessionLauncher
          config={{
            mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10, timeLimitSec: 120 } } },
            llmDrills: { enabled: false, drillTypes: {} },
            cognitive: { enabled: false, drillTypes: {} },
            goals: {},
          }}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          activeRun={{ state: 'drilling', completedCount: 0, totalCount: 2, runType: 'Scored' }}
          onStart={vi.fn()}
          startOne
          onStartOne={onStartOne}
          onNavigate={onNavigate}
        />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onNavigate).toHaveBeenCalledWith(
      '/post/launcher?returnTo=%2Fmusic-video%2Fexample%2Fshots',
      { replace: true },
    );
    expect(onStartOne).not.toHaveBeenCalled();
  });

  it('distinguishes a pending save from a saved run and holds ?start=one behind confirmation', async () => {
    const onStartOne = vi.fn();
    renderLauncher({
      activeRun: { state: 'saving', completedCount: 2, totalCount: 2, runType: 'Scored' },
      startOne: true,
      onStartOne,
    });

    const banner = await screen.findByRole('region', { name: 'In-progress session' });
    expect(banner.textContent).toMatch(/Saving Scored run/);
    expect(banner.textContent).toMatch(/Save in progress/);
    expect(banner.textContent).toMatch(/2 of 2 drills completed/);

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/currently saving/i);
    expect(onStartOne).not.toHaveBeenCalled();
  });

  it('shows Loading next drill and holds ?start=one when a mid-run next-drill request is in flight', async () => {
    const onStartOne = vi.fn();
    renderLauncher({
      activeRun: { state: 'loading', completedCount: 1, totalCount: 3, runType: 'Scored' },
      startOne: true,
      onStartOne,
    });

    const banner = await screen.findByRole('region', { name: 'In-progress session' });
    expect(banner.textContent).toMatch(/Loading next drill/);
    expect(banner.textContent).toMatch(/1 of 3 drills completed/);
    expect(screen.getByRole('alert').textContent).toMatch(/replace your saved Scored run/i);
    expect(onStartOne).not.toHaveBeenCalled();
  });
});

describe('PostSessionLauncher — benchmark recommendation dispatch & ?start=benchmark', () => {
  const baseConfig = {
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10, timeLimitSec: 120 } } },
    llmDrills: { enabled: false, drillTypes: {} },
    cognitive: { enabled: true, drillTypes: { 'task-switching': { enabled: false } } },
    goals: {},
  };
  const benchmarkRec = {
    id: 'benchmark:foundation',
    kind: 'benchmark-due',
    title: 'Run baseline benchmark',
    detail: 'Optional two-drill fixed battery to set your baseline score',
    deepLink: '/post/launcher?start=benchmark',
    drillType: null,
    priority: 0,
    practicedToday: false,
  };
  const protocolFormB = {
    protocolId: 'post-foundation-battery',
    protocolVersion: 1,
    scorerVersion: 'post-deterministic-v2',
    nextFormId: 'b',
    forms: [
      { formId: 'a', tasks: [{ type: 'doubling-chain', domain: 'mental-math', config: { startValue: 5, steps: 8 }, timeLimitSec: 60 }] },
      {
        formId: 'b',
        tasks: [
          { type: 'doubling-chain', domain: 'mental-math', config: { startValue: 7, steps: 8 }, timeLimitSec: 60 },
          { type: 'task-switching', domain: 'cognitive', config: { seed: 'post-foundation-b', count: 12 } },
        ],
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getPostRecommendations.mockResolvedValue({ recommendations: [benchmarkRec] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
    getLearnDecks.mockResolvedValue([]);
    getPostBenchmarkProtocol.mockResolvedValue(protocolFormB);
  });

  const renderLauncher = (props = {}) => render(
    <MemoryRouter>
      <PostSessionLauncher
        config={baseConfig}
        recentSessions={[]}
        stats={{ sessionCount: 2, overall: 75, currentStreak: 2, longestStreak: 5, byDrill: {} }}
        statsWeek={{ sessionCount: 2 }}
        onStart={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );

  it('starts the next alternating benchmark form when clicking benchmark:foundation in PostStartCard without changing saved config', async () => {
    const onStart = vi.fn();
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Start: Run baseline benchmark')).toBeTruthy());

    fireEvent.click(screen.getByText('Start: Run baseline benchmark'));

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(getPostBenchmarkProtocol).toHaveBeenCalledWith({ silent: true });
    expect(updatePostConfig).not.toHaveBeenCalled();
    expect(onStart.mock.calls[0][0].benchmark).toEqual({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      formId: 'b',
    });
    expect(onStart.mock.calls[0][0].drills.map(d => d.type)).toEqual(['doubling-chain', 'task-switching']);
  });

  it('starts the benchmark when clicking benchmark:foundation in Up next', async () => {
    const onStart = vi.fn();
    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Up next')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /^Run baseline benchmark/ }));

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(onStart.mock.calls[0][0].benchmark.formId).toBe('b');
  });

  it('does not auto-start benchmark:foundation via autoStartRecommendationId (Continue Today\'s Routine)', async () => {
    const onStart = vi.fn();
    const onAutoStartConsumed = vi.fn();
    renderLauncher({
      onStart,
      autoStartRecommendationId: 'benchmark:foundation',
      onAutoStartConsumed,
      onNavigate: vi.fn(),
    });

    await waitFor(() => expect(onAutoStartConsumed).toHaveBeenCalledTimes(1));
    expect(getPostBenchmarkProtocol).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
  });

  it('consumes ?start=benchmark before launching the benchmark session once', async () => {
    const callOrder = [];
    const onBenchmarkStartConsumed = vi.fn(() => callOrder.push('consumed'));
    getPostBenchmarkProtocol.mockImplementation(async () => {
      callOrder.push('protocol');
      return protocolFormB;
    });
    const onStart = vi.fn();

    renderLauncher({
      onStart,
      startBenchmark: true,
      onBenchmarkStartConsumed,
    });

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(onBenchmarkStartConsumed).toHaveBeenCalledTimes(1);
    expect(getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['consumed', 'protocol']);
    expect(onStart.mock.calls[0][0].benchmark.formId).toBe('b');
  });

  it('ignores a deferred benchmark protocol response if the operator starts Full POST while it loads', async () => {
    let resolveProtocol;
    getPostBenchmarkProtocol.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProtocol = resolve;
    }));
    const onStart = vi.fn();

    renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Start: Run baseline benchmark')).toBeTruthy());

    // Start loading the benchmark protocol, then immediately start Full POST before it resolves.
    fireEvent.click(screen.getByText('Start: Run baseline benchmark'));
    expect(getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0].benchmark).toBeUndefined();

    // Late benchmark protocol resolution must be ignored and must not replace the Full POST run.
    await act(async () => {
      resolveProtocol(protocolFormB);
    });
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('ignores a deferred benchmark protocol response if the launcher unmounts while it loads', async () => {
    let resolveProtocol;
    getPostBenchmarkProtocol.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProtocol = resolve;
    }));
    const onStart = vi.fn();

    const { unmount } = renderLauncher({ onStart });
    await waitFor(() => expect(screen.getByText('Start: Run baseline benchmark')).toBeTruthy());

    fireEvent.click(screen.getByText('Start: Run baseline benchmark'));
    expect(getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      resolveProtocol(protocolFormB);
    });
    expect(onStart).not.toHaveBeenCalled();
  });

  it('guards ?start=benchmark with inline overwrite confirmation when an active run exists', async () => {
    const onStart = vi.fn();
    const onBenchmarkStartConsumed = vi.fn();
    renderLauncher({
      onStart,
      startBenchmark: true,
      onBenchmarkStartConsumed,
      activeRun: { state: 'between-drills', completedCount: 1, totalCount: 3, runType: 'Scored' },
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/replace your saved Scored run/i);
    expect(getPostBenchmarkProtocol).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(onBenchmarkStartConsumed).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0].benchmark.formId).toBe('b');
    expect(onStart.mock.calls[0][1]).toEqual({ confirmedOverwrite: true });
  });

  it('ignores a deferred benchmark protocol response when startOne takes over on the same mounted launcher', async () => {
    let resolveProtocol;
    getPostBenchmarkProtocol.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProtocol = resolve;
    }));
    const onStart = vi.fn();
    const onStartOne = vi.fn();

    const { rerender } = renderLauncher({ onStart, onStartOne });
    await waitFor(() => expect(screen.getByText('Start: Run baseline benchmark')).toBeTruthy());

    fireEvent.click(screen.getByText('Start: Run baseline benchmark'));
    expect(getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <PostSessionLauncher
          config={baseConfig}
          recentSessions={[]}
          stats={{ sessionCount: 2, overall: 75, currentStreak: 2, longestStreak: 5, byDrill: {} }}
          statsWeek={{ sessionCount: 2 }}
          onStart={onStart}
          startOne
          onStartOne={onStartOne}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onStartOne).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveProtocol(protocolFormB);
    });
    expect(onStart).not.toHaveBeenCalled();
  });

  it('ignores a deferred benchmark protocol response when autoStartRecommendationId takes over on the same mounted launcher', async () => {
    const routedRec = {
      id: 'memory-due:raven',
      kind: 'memory-due',
      title: 'Review "The Raven"',
      detail: 'Due today',
      deepLink: '/post/memory/raven/spaced',
      drillType: null,
      priority: 0,
      practicedToday: false,
    };
    getPostRecommendations.mockResolvedValue({ recommendations: [benchmarkRec, routedRec] });

    let resolveProtocol;
    getPostBenchmarkProtocol.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProtocol = resolve;
    }));
    const onStart = vi.fn();
    const onNavigate = vi.fn();
    const onAutoStartConsumed = vi.fn();

    const { rerender } = renderLauncher({ onStart, onNavigate, onAutoStartConsumed });
    await waitFor(() => expect(screen.getByText('Start: Run baseline benchmark')).toBeTruthy());

    fireEvent.click(screen.getByText('Start: Run baseline benchmark'));
    expect(getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <PostSessionLauncher
          config={baseConfig}
          recentSessions={[]}
          stats={{ sessionCount: 2, overall: 75, currentStreak: 2, longestStreak: 5, byDrill: {} }}
          statsWeek={{ sessionCount: 2 }}
          onStart={onStart}
          autoStartRecommendationId="memory-due:raven"
          onAutoStartConsumed={onAutoStartConsumed}
          onNavigate={onNavigate}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/post/memory/raven/spaced'));
    expect(onAutoStartConsumed).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveProtocol(protocolFormB);
    });
    expect(onStart).not.toHaveBeenCalled();
  });

  it('renders a stalled progression as the runnable primary action and keeps Fixed Benchmark visible in train mode when due', async () => {
    const stalledRec = {
      id: 'stalled:multiplication',
      kind: 'stalled-progression',
      title: 'Multiplication: keep climbing',
      detail: '1 more clean rep to reach 1×2-digit',
      deepLink: '/post/launcher',
      drillType: 'multiplication',
      priority: 0,
      practicedToday: false,
    };
    getPostRecommendations.mockResolvedValue({
      recommendations: [stalledRec, benchmarkRec],
      benchmark: { compatibleCount: 0, due: true, ranToday: false },
    });
    const onStart = vi.fn();
    renderLauncher({ onStart });

    const primaryBtn = await screen.findByRole('button', { name: /Start: Multiplication: keep climbing/ });
    expect(primaryBtn).toBeInTheDocument();

    // Switch to Train mode: Fixed Benchmark stays available because benchmark is due.
    fireEvent.click(screen.getByRole('button', { name: 'Train' }));
    expect(screen.getByRole('button', { name: 'Fixed Benchmark' })).toBeInTheDocument();

    // Clicking the primary CTA starts the stalled multiplication drill in training mode.
    fireEvent.click(primaryBtn);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0].drills.map(d => d.type)).toEqual(['multiplication']);
    expect(onStart.mock.calls[0][0].training).toBe(true);
  });
});

describe('learn-due direct launcher routing', () => {
  const learnEnabledConfig = {
    sessionModules: ['mental-math', 'cognitive'],
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10, timeLimitSec: 120 } } },
    llmDrills: { enabled: false, drillTypes: {} },
    cognitive: { enabled: false, drillTypes: {} },
    learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } },
    goals: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
    getMemoryItems.mockResolvedValue([]);
  });

  it('starts due learn-cards directly from both the primary CTA and Up next instead of linking to /post/learn', async () => {
    const onStart = vi.fn();
    getLearnDecks.mockResolvedValue([{ id: 'deck-1', title: 'Example Deck', dueCount: 4 }]);
    getPostRecommendations.mockResolvedValue({
      recommendations: [{
        id: 'learn-due',
        kind: 'learn-due',
        title: 'Practice your Learn cards',
        detail: '4 cards due for recall',
        drillType: 'learn-cards',
        deepLink: '/post/launcher',
        practicedToday: false,
        priority: 0,
      }],
    });

    const { container } = render(
      <MemoryRouter>
        <PostSessionLauncher
          config={learnEnabledConfig}
          recentSessions={[]}
          stats={{ sessionCount: 2, overall: 75, currentStreak: 2, longestStreak: 5, byDrill: {} }}
          statsWeek={{ sessionCount: 2 }}
          onStart={onStart}
        />
      </MemoryRouter>,
    );

    const primaryBtn = await screen.findByRole('button', { name: /Start: Practice your Learn cards/ });
    expect(container.querySelector('a[href="/post/learn"]')).toBeNull();

    fireEvent.click(primaryBtn);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0].drills).toEqual([
      expect.objectContaining({ type: 'learn-cards', domain: 'learn', config: { count: 4 } }),
    ]);

    const upNextBtn = screen.getByRole('button', { name: /^Practice your Learn cards/ });
    fireEvent.click(upNextBtn);
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(onStart.mock.calls[1][0].drills[0].type).toBe('learn-cards');
  });

  it('falls back to /post/learn when no Learn cards are currently due', async () => {
    getLearnDecks.mockResolvedValue([{ id: 'deck-1', title: 'Example Deck', dueCount: 0 }]);
    getPostRecommendations.mockResolvedValue({
      recommendations: [{
        id: 'learn-due',
        kind: 'learn-due',
        title: 'Practice your Learn cards',
        detail: 'Recall practice on your own cards',
        drillType: 'learn-cards',
        deepLink: '/post/launcher',
        practicedToday: true,
        priority: 0,
      }],
    });

    const { container } = render(
      <MemoryRouter>
        <PostSessionLauncher
          config={learnEnabledConfig}
          recentSessions={[]}
          stats={{ sessionCount: 2, overall: 75, currentStreak: 2, longestStreak: 5, byDrill: {} }}
          statsWeek={{ sessionCount: 2 }}
          onStart={vi.fn()}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(container.querySelector('a[href="/post/learn"]')).toBeTruthy());
  });

  it('includes capped new Learn cards when dueCount is 0, backfills due+new, and excludes Learn when quota is exhausted or disabled', () => {
    const configWithLearn = {
      ...learnEnabledConfig,
      sessionModules: ['mental-math', 'cognitive', 'learn'],
      cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true, length: 20 } } },
    };

    // 0 due, 5 new available today -> included with count clamped to newAvailableToday.
    const newOnlyCatalog = collectLauncherDrills(
      configWithLearn,
      [],
      { status: 'ready', items: [] },
      { status: 'ready', deckCount: 3, dueCount: 0, newCount: 94, newAvailableToday: 5 },
    );
    expect(newOnlyCatalog.enabledLearnDrills).toEqual([['learn-cards', expect.objectContaining({ count: 5 })]]);
    expect(newOnlyCatalog.sessionEnabledDomains.learn).toHaveLength(1);
    expect(buildFullSessionDrills(newOnlyCatalog)).toContainEqual(expect.objectContaining({
      type: 'learn-cards',
      domain: 'learn',
      config: { count: 5 },
    }));
    const newOnlyQuick = buildLauncherQuickPlan(newOnlyCatalog, {
      recommendations: [{ kind: 'weak-skill', drillType: 'multiplication' }],
      quickDurationMin: 5,
      recentSessions: [],
      recentPractice: null,
    });
    expect(newOnlyQuick.withinBudget).toBe(true);
    expect(newOnlyQuick.selected.some(c => c.type === 'learn-cards')).toBe(true);
    expect(newOnlyQuick.selected.find(c => c.type === 'learn-cards').quickConfig).toEqual({ count: 5 });

    // 0 due, 0 new available today (daily cap reached) -> excluded from composed sessions.
    const capExhaustedCatalog = collectLauncherDrills(
      configWithLearn,
      [],
      { status: 'ready', items: [] },
      { status: 'ready', deckCount: 3, dueCount: 0, newCount: 89, newAvailableToday: 0 },
    );
    expect(capExhaustedCatalog.enabledLearnDrills).toEqual([]);
    expect(capExhaustedCatalog.sessionEnabledDomains.learn).toBeUndefined();
    expect(buildFullSessionDrills(capExhaustedCatalog).some(d => d.type === 'learn-cards')).toBe(false);
    const capExhaustedQuick = buildLauncherQuickPlan(capExhaustedCatalog, {
      recommendations: [],
      quickDurationMin: 3,
      recentSessions: [],
      recentPractice: null,
    });
    expect(capExhaustedQuick.selected.some(c => c.type === 'learn-cards')).toBe(false);

    // 2 due + 5 new available today with cfg.count=10 -> count clamps to Math.min(10, 2 + 5) = 7,
    // and Quick prioritizes Learn ahead of non-due domains because dueCount > 0.
    const dueAndNewCatalog = collectLauncherDrills(
      configWithLearn,
      [],
      { status: 'ready', items: [] },
      { status: 'ready', deckCount: 3, dueCount: 2, newCount: 92, newAvailableToday: 5 },
    );
    expect(dueAndNewCatalog.enabledLearnDrills).toEqual([['learn-cards', expect.objectContaining({ count: 7 })]]);
    expect(buildFullSessionDrills(dueAndNewCatalog)).toContainEqual(expect.objectContaining({
      type: 'learn-cards',
      domain: 'learn',
      config: { count: 7 },
    }));
    const dueQuick = buildLauncherQuickPlan(dueAndNewCatalog, {
      recommendations: [{ kind: 'weak-skill', drillType: 'multiplication' }],
      quickDurationMin: 3,
      recentSessions: [],
      recentPractice: null,
    });
    expect(dueQuick.selected[0].type).toBe('multiplication');
    expect(dueQuick.selected[1].type).toBe('learn-cards');
    expect(dueQuick.selected[1].quickConfig).toEqual({ count: 5 });

    // Opt-out guardrails: Learn excluded when module disabled, topic disabled, or absent from sessionModules.
    const excludedFromModules = collectLauncherDrills(
      { ...configWithLearn, sessionModules: ['mental-math', 'cognitive'] },
      [],
      { status: 'ready', items: [] },
      { status: 'ready', deckCount: 3, dueCount: 0, newCount: 94, newAvailableToday: 5 },
    );
    expect(excludedFromModules.sessionEnabledDomains.learn).toBeUndefined();
    expect(buildFullSessionDrills(excludedFromModules).some(d => d.type === 'learn-cards')).toBe(false);

    const disabledModule = collectLauncherDrills(
      { ...configWithLearn, learn: { ...configWithLearn.learn, enabled: false } },
      [],
      { status: 'ready', items: [] },
      { status: 'ready', deckCount: 3, dueCount: 0, newCount: 94, newAvailableToday: 5 },
    );
    expect(disabledModule.enabledLearnDrills).toEqual([]);

    const disabledTopic = collectLauncherDrills(
      { ...configWithLearn, topics: { learn: { enabled: false } } },
      [],
      { status: 'ready', items: [] },
      { status: 'ready', deckCount: 3, dueCount: 0, newCount: 94, newAvailableToday: 5 },
    );
    expect(disabledTopic.enabledLearnDrills).toEqual([]);
  });
});

describe('PostSessionLauncher untimed launch actions and URL mode', () => {
  const launcherConfig = {
    mentalMath: {
      enabled: true,
      drillTypes: {
        multiplication: { enabled: true, count: 10, timeLimitSec: 120 },
        'applied-numeracy': { enabled: true, count: 6, timeLimitSec: 120 },
      },
    },
    llmDrills: { enabled: false, drillTypes: {} },
    cognitive: {
      enabled: true,
      drillTypes: { stroop: { enabled: true, count: 20 } },
    },
  };

  it('initializes mode from ?mode=train and defaults to test otherwise', async () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={['/post/launcher?mode=train']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          onStart={vi.fn()}
        />
      </MemoryRouter>,
    );
    await act(async () => {});

    expect(screen.getByRole('button', { name: 'Train' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Test' })).toHaveAttribute('aria-pressed', 'false');
    unmount();

    render(
      <MemoryRouter initialEntries={['/post/launcher']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          onStart={vi.fn()}
        />
      </MemoryRouter>,
    );
    await act(async () => {});

    expect(screen.getByRole('button', { name: 'Test' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Train' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('launches a single untimed drill from the sidebar Train button and preserves the activeRun overwrite guard', async () => {
    const onStart = vi.fn();
    const { rerender } = render(
      <MemoryRouter initialEntries={['/post/launcher']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          onStart={onStart}
        />
      </MemoryRouter>,
    );
    await act(async () => {});

    // Even when Test mode is selected, clicking a sidebar Train button launches with training: true.
    fireEvent.click(screen.getByRole('button', { name: 'Train Applied Numeracy untimed' }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0]).toMatchObject({
      training: true,
      drills: [expect.objectContaining({ type: 'applied-numeracy' })],
    });
    expect(screen.getByRole('button', { name: 'Test' })).toHaveAttribute('aria-pressed', 'true');

    // When an activeRun exists, clicking sidebar Train opens the overwrite confirmation banner instead of starting immediately.
    onStart.mockClear();
    rerender(
      <MemoryRouter initialEntries={['/post/launcher']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          activeRun={{ state: 'between-drills', completedCount: 1, totalCount: 2, runType: 'Scored' }}
          onStart={onStart}
        />
      </MemoryRouter>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'Train Stroop untimed' }));
    expect(onStart).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0]).toMatchObject({
      training: true,
      drills: [expect.objectContaining({ type: 'stroop' })],
    });
    expect(onStart.mock.calls[0][1]).toEqual({ confirmedOverwrite: true });
  });

  it('auto-starts a requested untimed drill once and calls onDrillStartConsumed', async () => {
    const onStart = vi.fn();
    const onDrillStartConsumed = vi.fn();

    render(
      <MemoryRouter initialEntries={['/post/launcher?mode=train&drill=applied-numeracy']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          startDrill="applied-numeracy"
          onDrillStartConsumed={onDrillStartConsumed}
          onStart={onStart}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(onDrillStartConsumed).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0]).toMatchObject({
      training: true,
      drills: [expect.objectContaining({ type: 'applied-numeracy' })],
    });
  });

  it('prioritizes startDrill over conflicting startOne without invoking onStartOne', async () => {
    const onStart = vi.fn();
    const onStartOne = vi.fn();
    const onDrillStartConsumed = vi.fn();

    render(
      <MemoryRouter initialEntries={['/post/launcher?start=one&mode=train&drill=applied-numeracy']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          startOne
          onStartOne={onStartOne}
          startDrill="applied-numeracy"
          onDrillStartConsumed={onDrillStartConsumed}
          onStart={onStart}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(onStartOne).not.toHaveBeenCalled();
    expect(onDrillStartConsumed).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0][0]).toMatchObject({
      training: true,
      drills: [expect.objectContaining({ type: 'applied-numeracy' })],
    });
  });
});

describe('PostSessionLauncher unavailable drill banner', () => {
  const launcherConfig = {
    mentalMath: {
      enabled: true,
      drillTypes: {
        multiplication: { enabled: true, count: 10, timeLimitSec: 120 },
      },
    },
    llmDrills: {
      enabled: true,
      drillTypes: {
        'wit-comeback': { enabled: true, count: 3 },
      },
    },
    cognitive: { enabled: false, drillTypes: {} },
    memory: { enabled: true, drillTypes: { 'memory-sequence': { enabled: true } } },
    learn: { enabled: true, drillTypes: { 'learn-cards': { enabled: true, count: 10 } } },
  };

  const renderWithProps = (props = {}, initialEntry = '/post/launcher?mode=train') => render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <PostSessionLauncher
        config={launcherConfig}
        recentSessions={[]}
        stats={null}
        statsWeek={null}
        onStart={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({
      activeProvider: 'openai',
      providers: [{ id: 'openai', name: 'OpenAI', type: 'api', enabled: true, defaultModel: 'gpt-4' }],
    });
    getPostRecommendations.mockResolvedValue({ recommendations: [] });
    getPostReviewReps.mockResolvedValue({ reps: [] });
    getMorseProgress.mockResolvedValue({ settings: { wpm: 18, farnsworthWpm: 12 } });
    getPostProgress.mockResolvedValue({ series: { byDay: [] } });
    getPostCognitiveProgress.mockResolvedValue({});
    getMemoryItems.mockResolvedValue([{ id: 'example-memory' }]);
    getLearnDecks.mockResolvedValue([]);
  });

  it('shows a persistent dismissible alert with /post/config?tab=ai-drills link when no LLM provider is configured', async () => {
    getProviders.mockResolvedValue({ activeProvider: null, providers: [] });
    const onStart = vi.fn();
    const onDrillStartConsumed = vi.fn();

    const { rerender } = renderWithProps({
      startDrill: 'wit-comeback',
      onDrillStartConsumed,
      onStart,
    }, '/post/launcher?mode=train&drill=wit-comeback');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    expect(onStart).not.toHaveBeenCalled();

    // Simulate PostTab stripping ?drill from the URL after onDrillStartConsumed.
    rerender(
      <MemoryRouter initialEntries={['/post/launcher?mode=train']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          startDrill={null}
          onDrillStartConsumed={onDrillStartConsumed}
          onStart={onStart}
        />
      </MemoryRouter>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Cannot start Wit & Comeback/i);
    expect(alert).toHaveTextContent(/no AI provider is configured/i);
    const link = screen.getByRole('link', { name: /Configure AI provider/i });
    expect(link).toHaveAttribute('href', '/post/config?tab=ai-drills');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows memory-load-failed reason and /post/memory link when memory items fail to load', async () => {
    getMemoryItems.mockRejectedValue(new Error('network down'));
    const onDrillStartConsumed = vi.fn();

    const { rerender } = renderWithProps({
      startDrill: 'memory-sequence',
      onDrillStartConsumed,
    }, '/post/launcher?mode=train&drill=memory-sequence');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    rerender(
      <MemoryRouter initialEntries={['/post/launcher?mode=train']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          startDrill={null}
          onDrillStartConsumed={onDrillStartConsumed}
          onStart={vi.fn()}
        />
      </MemoryRouter>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Cannot start Memory Sequence/i);
    expect(alert).toHaveTextContent(/memory items could not be loaded/i);
    expect(screen.getByRole('link', { name: /Open Memory/i })).toHaveAttribute('href', '/post/memory');
  });

  it('shows no-memory-items reason and /post/memory link when no compatible memory items are enabled', async () => {
    getMemoryItems.mockResolvedValue([]);
    const onDrillStartConsumed = vi.fn();

    renderWithProps({
      startDrill: 'memory-sequence',
      onDrillStartConsumed,
    }, '/post/launcher?mode=train&drill=memory-sequence');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Cannot start Memory Sequence/i);
    expect(alert).toHaveTextContent(/no compatible memory items are enabled/i);
    expect(screen.getByRole('link', { name: /Open Memory/i })).toHaveAttribute('href', '/post/memory');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows learn-load-failed reason and /post/learn link when Learn cards fail to load', async () => {
    getLearnDecks.mockRejectedValue(new Error('network down'));
    const onDrillStartConsumed = vi.fn();

    renderWithProps({
      startDrill: 'learn-cards',
      onDrillStartConsumed,
    }, '/post/launcher?mode=train&drill=learn-cards');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Cannot start Learn Cards/i);
    expect(alert).toHaveTextContent(/Learn cards could not be loaded/i);
    expect(alert).not.toHaveTextContent(/no Learn cards are due or available today/i);
    expect(screen.getByRole('link', { name: /Open Learn/i })).toHaveAttribute('href', '/post/learn');
  });

  it('shows providers-load-failed reason instead of claiming no provider is configured when provider read fails', async () => {
    getProviders.mockRejectedValue(new Error('providers unavailable'));
    const onDrillStartConsumed = vi.fn();

    renderWithProps({
      startDrill: 'wit-comeback',
      onDrillStartConsumed,
    }, '/post/launcher?mode=train&drill=wit-comeback');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Cannot start Wit & Comeback/i);
    expect(alert).toHaveTextContent(/AI providers could not be loaded/i);
    expect(alert).not.toHaveTextContent(/no AI provider is configured/i);
    expect(screen.getByRole('link', { name: /Configure AI provider/i })).toHaveAttribute(
      'href',
      '/post/config?tab=ai-drills',
    );
  });

  it('preserves validated returnTo (including nested query/fragment) on remediation links while keeping destination query params', async () => {
    getProviders.mockResolvedValue({ activeProvider: null, providers: [] });
    const onDrillStartConsumed = vi.fn();
    const returnTo = '/review?view=today&filter=due#section-2';
    const encodedReturnTo = encodeURIComponent(returnTo);

    const { rerender } = renderWithProps({
      startDrill: 'wit-comeback',
      onDrillStartConsumed,
    }, `/post/launcher?mode=train&drill=wit-comeback&returnTo=${encodedReturnTo}`);

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));

    // Simulate PostTab stripping ?drill while preserving returnTo in the URL.
    rerender(
      <MemoryRouter initialEntries={[`/post/launcher?mode=train&returnTo=${encodedReturnTo}`]}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          startDrill={null}
          onDrillStartConsumed={onDrillStartConsumed}
          onStart={vi.fn()}
        />
      </MemoryRouter>,
    );

    const link = screen.getByRole('link', { name: /Configure AI provider/i });
    expect(link).toHaveAttribute(
      'href',
      `/post/config?tab=ai-drills&returnTo=${encodedReturnTo}`,
    );
  });

  it('rejects invalid off-origin returnTo values on remediation links', async () => {
    getProviders.mockResolvedValue({ activeProvider: null, providers: [] });
    const onDrillStartConsumed = vi.fn();
    const evilReturnTo = encodeURIComponent('https://evil.example/phish?x=1#frag');

    renderWithProps({
      startDrill: 'wit-comeback',
      onDrillStartConsumed,
    }, `/post/launcher?mode=train&drill=wit-comeback&returnTo=${evilReturnTo}`);

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('link', { name: /Configure AI provider/i })).toHaveAttribute(
      'href',
      '/post/config?tab=ai-drills',
    );
  });

  it('shows no-learn-cards reason and /post/learn link when zero Learn cards are available', async () => {
    getLearnDecks.mockResolvedValue([{ id: 'deck-1', title: 'Spanish', dueCount: 0, newCount: 0 }]);
    const onDrillStartConsumed = vi.fn();

    renderWithProps({
      startDrill: 'learn-cards',
      onDrillStartConsumed,
    }, '/post/launcher?mode=train&drill=learn-cards');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Cannot start Learn Cards/i);
    expect(alert).toHaveTextContent(/no Learn cards are due or available today/i);
    expect(screen.getByRole('link', { name: /Open Learn/i })).toHaveAttribute('href', '/post/learn');
  });

  it('shows unknown-drill reason and /post/explore link for unknown or non-session drills', async () => {
    const onDrillStartConsumed = vi.fn();

    renderWithProps({
      startDrill: 'not-a-real-drill',
      onDrillStartConsumed,
    }, '/post/launcher?mode=train&drill=not-a-real-drill');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Cannot start not-a-real-drill/i);
    expect(alert).toHaveTextContent(/not available as a launcher session/i);
    expect(screen.getByRole('link', { name: /Browse Practice Library/i })).toHaveAttribute('href', '/post/explore');
  });

  it('clears the unavailable notice when starting another session or opening a valid startDrill link', async () => {
    const onStart = vi.fn();
    const onDrillStartConsumed = vi.fn();

    const { rerender } = renderWithProps({
      startDrill: 'not-a-real-drill',
      onDrillStartConsumed,
      onStart,
    }, '/post/launcher?mode=train&drill=not-a-real-drill');

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/not-a-real-drill/i));

    // Starting another session clears the banner.
    fireEvent.click(screen.getByRole('button', { name: 'Full Training' }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();

    // Trigger another unavailable notice, then navigate to a valid startDrill link.
    onStart.mockClear();
    rerender(
      <MemoryRouter initialEntries={['/post/launcher?mode=train&drill=morse-copy']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          startDrill="morse-copy"
          onDrillStartConsumed={onDrillStartConsumed}
          onStart={onStart}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Cannot start Morse Copy/i));

    rerender(
      <MemoryRouter initialEntries={['/post/launcher?mode=train&drill=multiplication']}>
        <PostSessionLauncher
          config={launcherConfig}
          recentSessions={[]}
          stats={null}
          statsWeek={null}
          startDrill="multiplication"
          onDrillStartConsumed={onDrillStartConsumed}
          onStart={onStart}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the unavailable banner alongside an activeRun without blocking Resume/Discard or triggering overwrite', async () => {
    const onDrillStartConsumed = vi.fn();
    const onResumeRun = vi.fn();

    renderWithProps({
      activeRun: { state: 'between-drills', completedCount: 1, totalCount: 3, runType: 'Scored' },
      startDrill: 'learn-cards',
      onDrillStartConsumed,
      onResumeRun,
    }, '/post/launcher?mode=train&drill=learn-cards');

    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(/Cannot start Learn Cards/i);
    expect(screen.queryByRole('button', { name: 'Replace & start' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onResumeRun).toHaveBeenCalledTimes(1);
  });

  it('does not flash the unavailable banner while prerequisite data is still loading', async () => {
    let resolveMemory;
    getMemoryItems.mockImplementationOnce(() => new Promise((resolve) => {
      resolveMemory = resolve;
    }));
    const onDrillStartConsumed = vi.fn();

    renderWithProps({
      startDrill: 'memory-sequence',
      onDrillStartConsumed,
    }, '/post/launcher?mode=train&drill=memory-sequence');

    await act(async () => {});
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onDrillStartConsumed).not.toHaveBeenCalled();

    await act(async () => {
      resolveMemory([]);
    });
    await waitFor(() => expect(onDrillStartConsumed).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('alert')).toHaveTextContent(/Cannot start Memory Sequence/i);
  });
});
