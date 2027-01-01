import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../../lib/router/index.js';

vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostProgress: vi.fn(),
  getPostSessions: vi.fn().mockResolvedValue([]),
  getPostStats: vi.fn().mockResolvedValue(null),
}));
vi.mock('../../../services/apiSystem.js', () => ({
  getSettings: vi.fn().mockResolvedValue({ timezone: 'UTC' }),
}));

import PostProgress from './PostProgress';
import { getPostProgress } from '../../../services/apiMeatspace.js';

const PROGRESS = {
  days: 90,
  series: {
    byDay: [
      { date: '2026-06-01', score: 70, accuracy: 0.7, avgResponseMs: 3000, minutes: 5, sessions: 1 },
      { date: '2026-06-02', score: 82, accuracy: 0.85, avgResponseMs: 2500, minutes: 6, sessions: 1 },
      { date: '2026-06-03', score: 90, accuracy: 0.9, avgResponseMs: 2000, minutes: 4, sessions: 1 },
    ],
    byDomain: { 'mental-math': [] },
    byDrill: {
      multiplication: [
        { date: '2026-06-01', score: 70, accuracy: 0.7, avgResponseMs: 3000 },
        { date: '2026-06-02', score: 82, accuracy: 0.85, avgResponseMs: 2500 },
      ],
    },
  },
  totals: { minutesTrained: 135, sessions: 3, practiceEntries: 2 },
  streak: { current: 3, longest: 5, lastActiveDate: '2026-06-03' },
  mastery: {
    multiplication: {
      type: 'multiplication',
      level: 2,
      description: '1×1×1-digit',
      label: '1×1×1-digit',
      floorLevel: 2,
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'questions',
      levels: [
        { level: 0, label: '1×1-digit', samples: 12, accuracy: 0.96, avgResponseMs: 2800, targetMs: 4400, mastered: true },
        { level: 1, label: '1×2-digit', samples: 12, accuracy: 0.92, avgResponseMs: 5200, targetMs: 6600, mastered: true },
        { level: 2, label: '1×1×1-digit', samples: 8, accuracy: 0.88, avgResponseMs: 6100, targetMs: 6600, mastered: false },
      ],
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: false },
    },
    powers: {
      type: 'powers',
      level: 0,
      description: 'Powers of 2 — recall table',
      label: 'Powers of 2 — recall table',
      floorLevel: 0,
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'questions',
      levels: [
        { level: 0, label: 'Powers of 2 — recall table', samples: 10, accuracy: 0.83, avgResponseMs: 3600, targetMs: 4000, mastered: false },
        { level: 1, label: 'Small squares & cubes', samples: 0, accuracy: 0, avgResponseMs: 0, targetMs: 5000, mastered: false },
      ],
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: false },
    },
    appliedNumeracy: {
      type: 'applied-numeracy',
      level: 0,
      floorLevel: 0,
      difficulty: 1,
      label: 'Level 1',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'runs',
      levels: [
        { level: 0, difficulty: 1, label: 'Level 1', samples: 2, accuracy: 0.5, completion: 1, incompleteSamples: 0, mastered: false },
        { level: 1, difficulty: 2, label: 'Level 2', samples: 0, accuracy: 0, completion: 0, incompleteSamples: 0, mastered: false },
        { level: 2, difficulty: 3, label: 'Level 3', samples: 0, accuracy: 0, completion: 0, incompleteSamples: 0, mastered: false },
      ],
      thresholds: { minSamples: 3, targetAccuracy: 0.8, minCompletion: 0.75 },
      recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: false },
    },
    mathLadders: {
      'doubling-chain': {
        type: 'doubling-chain',
        level: 1,
        floorLevel: 1,
        label: '8 steps',
        sampleUnit: 'runs',
        levels: [
          { level: 0, label: '4 steps', samples: 3, accuracy: 0.98, completion: 1, incompleteSamples: 0, mastered: true },
          { level: 1, label: '8 steps', samples: 1, accuracy: 0.95, completion: 1, incompleteSamples: 0, mastered: false },
        ],
        thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
        decision: { action: 'hold', reasons: ['samples'] },
      },
      'serial-subtraction': {
        type: 'serial-subtraction',
        level: 2,
        floorLevel: 2,
        label: '10 steps',
        sampleUnit: 'runs',
        levels: [
          { level: 0, label: '6 steps', samples: 3, accuracy: 1, completion: 1, incompleteSamples: 0, mastered: true },
          { level: 1, label: '8 steps', samples: 3, accuracy: 0.96, completion: 1, incompleteSamples: 0, mastered: true },
          { level: 2, label: '10 steps', samples: 1, accuracy: 0.92, completion: 0.9, incompleteSamples: 0, mastered: false },
        ],
        thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
        decision: { action: 'hold', reasons: ['samples'] },
      },
      estimation: {
        type: 'estimation',
        level: 0,
        floorLevel: 0,
        label: '±15% tolerance',
        sampleUnit: 'runs',
        levels: [
          { level: 0, label: '±15% tolerance', samples: 1, accuracy: 0.85, completion: 0.8, incompleteSamples: 0, mastered: false },
        ],
        thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
        decision: { action: 'hold', reasons: ['samples', 'accuracy'] },
      },
    },
    cognitive: {
      stroop: {
        type: 'stroop',
        level: 1,
        label: '12 trials · 65% incongruent',
        levels: [
          { level: 0, samples: 3, accuracy: 0.9, completion: 1, incompleteSamples: 0, avgResponseMs: 1350, targetMs: 1500 },
          { level: 1, samples: 2, accuracy: 0.88, completion: 0.92, incompleteSamples: 1, avgResponseMs: 1450, targetMs: 1400 },
        ],
        thresholds: { minSamples: 3, targetAccuracy: 0.85, minCompletion: 0.75 },
        decision: { action: 'hold', reasons: ['samples', 'speed'] },
      },
    },
    memoryItems: [{ id: 'm1', title: 'Elements', overallPct: 42, dueCount: 1 }],
  },
};

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname}{loc.search}</div>;
}

function renderProgress(subtab) {
  return render(
    <MemoryRouter initialEntries={['/post/progress']}>
      <PostProgress subtab={subtab} onBack={() => {}} />
      <LocationProbe />
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getPostProgress.mockResolvedValue(PROGRESS);
});

describe('PostProgress', () => {
  it('renders stat cards, trend charts, and the mastery panel', async () => {
    renderProgress();
    await waitFor(() => expect(screen.getByText('Time in Training')).toBeInTheDocument());
    // Unified streak + time in training cards.
    expect(screen.getByText('Current Streak')).toBeInTheDocument();
    expect(screen.getByText('2h 15m')).toBeInTheDocument(); // 135 minutes
    // Trend chart headings.
    expect(screen.getByRole('heading', { name: 'Score Trend' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Accuracy Trend' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Response Time/ })).toBeInTheDocument();
    // Mastery panel: all six math ladders + performance-valid cognitive rung + memory.
    expect(screen.queryByText('Multiplication Ladder')).not.toBeInTheDocument();
    expect(screen.getByText('Math Ladders')).toBeInTheDocument();
    expect(screen.getByText('Multiplication')).toBeInTheDocument();
    expect(screen.getByText('Powers')).toBeInTheDocument();
    expect(screen.getByText('Doubling Chain')).toBeInTheDocument();
    expect(screen.getByText('Serial Subtraction')).toBeInTheDocument();
    expect(screen.getByText('Estimation')).toBeInTheDocument();
    expect(screen.getByText('Applied Numeracy')).toBeInTheDocument();
    expect(screen.getByText('L2 · Level 3 of 3 · 1×1×1-digit')).toBeInTheDocument();
    expect(screen.getByText('8/12 answered questions')).toBeInTheDocument();
    expect(screen.getByText('10/12 answered questions')).toBeInTheDocument();
    expect(screen.getByText('L0 · Level 1 of 3 · Level 1')).toBeInTheDocument();
    expect(screen.getByText('L1 · Level 2 of 2 · 8 steps')).toBeInTheDocument();
    expect(screen.getAllByText('Earned floor: L2').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Cognitive Ladders')).toBeInTheDocument();
    expect(screen.getByText('Stroop')).toBeInTheDocument();
    expect(screen.getAllByText('2/3 exact-rung runs').length).toBe(2);
    expect(screen.getByText('1 incomplete excluded')).toBeInTheDocument();
    expect(screen.getByText('1.4s / ≤1.4s')).toBeInTheDocument();
    expect(screen.getByText('Elements')).toBeInTheDocument();
  });

  it('replaces raw recover pill with shared soft-recovery and re-probe explanations in LadderGroupCard', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        powers: {
          ...PROGRESS.mastery.powers,
          level: 1,
          floorLevel: 2,
          label: 'Small squares & cubes',
          decision: { action: 'recover', reasons: ['recovery'] },
          recovery: { active: true, fromLevel: 2, thresholdAccuracy: 0.55, reprobe: false },
        },
        appliedNumeracy: {
          ...PROGRESS.mastery.appliedNumeracy,
          level: 1,
          floorLevel: 1,
          difficulty: 2,
          label: 'Level 2',
          recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: true },
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('Soft recovery')).toBeInTheDocument());
    expect(screen.queryByText('recover')).not.toBeInTheDocument();
    expect(screen.getByText('Difficulty eased from L2 for a recovery rep; Earned floor: L2 stays protected.')).toBeInTheDocument();
    expect(screen.getByText('Re-probe ready')).toBeInTheDocument();
    expect(screen.getByText('Recovery complete — next qualifying run re-probes L1. Earned floor: L1 stays protected.')).toBeInTheDocument();
  });

  it('shows timed Test progress in LadderGroupCard when speed-gated rungs lack timedSamples and hides it when met or accuracy-only', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        multiplication: {
          ...PROGRESS.mastery.multiplication,
          level: 0,
          floorLevel: 0,
          label: '1×1-digit',
          levels: [
            { level: 0, label: '1×1-digit', samples: 12, timedSamples: 0, accuracy: 1, avgResponseMs: 0, targetMs: 4400, mastered: false },
          ],
        },
        powers: {
          ...PROGRESS.mastery.powers,
          level: 0,
          floorLevel: 0,
          label: 'Powers of 2 — recall table',
          levels: [
            { level: 0, label: 'Powers of 2 — recall table', samples: 16, timedSamples: 4, accuracy: 0.95, avgResponseMs: 2800, targetMs: 4000, mastered: false },
          ],
        },
        cognitive: {
          stroop: {
            type: 'stroop',
            level: 0,
            label: '50% conflict · 10 trials',
            levels: [
              { level: 0, samples: 3, timedSamples: 3, accuracy: 0.95, completion: 1, incompleteSamples: 0, avgResponseMs: 1800, targetMs: 1500 },
            ],
            thresholds: { minSamples: 3, targetAccuracy: 0.85, minCompletion: 0.75 },
            decision: { action: 'hold', reasons: ['speed'] },
          },
          'n-back': {
            type: 'n-back',
            level: 0,
            label: '1-back @ 2500ms',
            levels: [
              { level: 0, samples: 3, timedSamples: 0, accuracy: 0.8, completion: 1, incompleteSamples: 0, avgResponseMs: 0, targetMs: null },
            ],
            thresholds: { minSamples: 3, targetAccuracy: 0.85, minCompletion: 0.75 },
            decision: { action: 'hold', reasons: ['accuracy'] },
          },
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('0/12 timed Test (≤4.4s target)')).toBeInTheDocument());
    expect(screen.getByText('2.8s / ≤4.0s')).toBeInTheDocument();
    expect(screen.getByText('4/12 timed Test')).toBeInTheDocument();
    expect(screen.getByText('1.8s / ≤1.5s')).toBeInTheDocument();
    expect(screen.queryByText('3/3 timed Test')).not.toBeInTheDocument();
    expect(screen.queryByText('0/3 timed Test')).not.toBeInTheDocument();
    expect(screen.getAllByText(/Timed Test mode is needed to unlock the speed check/)).toHaveLength(2);
  });

  it('suppresses timed-Test note during active recovery and explains missing valid response timing in LadderGroupCard', async () => {
    const { resolveCognitiveProgression } = await import('../../../../../server/lib/post/postProgression.js');
    const { resolveMultiplicationLevel } = await import('../../../../../server/lib/post/postMultiplicationLadder.js');
    const recoveryStroop = resolveCognitiveProgression(
      'stroop',
      {
        0: { samples: 3, timedSamples: 0, accuracy: 1, avgResponseMs: 0 },
        1: { samples: 3, timedSamples: 3, accuracy: 0.2, avgResponseMs: 6000 },
      },
      1
    );
    const missingTimingMul = resolveMultiplicationLevel({
      0: { samples: 12, timedSamples: 12, accuracy: 1, avgResponseMs: 0 },
    });

    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        multiplication: missingTimingMul,
        powers: null,
        cognitive: {
          stroop: recoveryStroop,
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('Soft recovery')).toBeInTheDocument());
    expect(screen.queryByText(/0\/3 timed Test/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Timed Test mode is needed to unlock the speed check/)).not.toBeInTheDocument();
    expect(screen.getByText('No response timing recorded (≤4.4s target)')).toBeInTheDocument();
    expect(screen.getByText(/missing valid response timing — run timed Test mode/)).toBeInTheDocument();
    expect(screen.queryByText('— / ≤4.4s')).not.toBeInTheDocument();
    expect(screen.queryByText(/0\/12 timed Test/)).not.toBeInTheDocument();
  });

  it('offers a per-domain trend selector', async () => {
    renderProgress();
    await waitFor(() => expect(screen.getByText('Trend focus:')).toBeInTheDocument());
    // The "All domains" focus button plus the domain derived from byDrill (Mental Math).
    expect(screen.getByRole('button', { name: 'All domains' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Mental Math/ })).toBeInTheDocument();
  });

  it('shows an empty state when there is no activity', async () => {
    getPostProgress.mockResolvedValue({
      days: 90,
      series: { byDay: [], byDomain: {}, byDrill: {} },
      totals: { minutesTrained: 0, sessions: 0, practiceEntries: 0 },
      streak: { current: 0, longest: 0, lastActiveDate: null },
      mastery: { multiplication: null, cognitive: {}, memoryItems: [] },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText(/No training activity yet/)).toBeInTheDocument());
  });

  it('renders the session-list sub-view when subtab is "sessions"', async () => {
    renderProgress('sessions');
    // PostHistory renders its own "Brain Training History" heading.
    await waitFor(() => expect(screen.getByText('Brain Training History')).toBeInTheDocument());
    // The progress endpoint is not fetched on the sessions sub-view.
    expect(getPostProgress).not.toHaveBeenCalled();
  });

  it('renders unavailable memory and skill retention states distinctly from a real empty read', async () => {
    getPostProgress.mockResolvedValueOnce({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        memoryItems: null,
        reviews: null,
      },
    });
    const view = renderProgress();
    await waitFor(() => expect(screen.getByText('Memory items could not be read. This is not zero progress.')).toBeInTheDocument());
    expect(screen.queryByText('No memory items yet.')).not.toBeInTheDocument();
    expect(screen.getByText('Skill retention could not be read.')).toBeInTheDocument();
    view.unmount();

    getPostProgress.mockResolvedValueOnce({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        memoryItems: [],
        reviews: { trackedCount: 0, dueCount: 0, retentionPct: null, skills: [] },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('No memory items yet.')).toBeInTheDocument());
    expect(screen.queryByText(/Memory items could not be read/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Skill retention could not be read/)).not.toBeInTheDocument();
  });
});

// Protocol-scoped benchmark trend (issue #4442) — a narrower comparison than
// the blended Score Trend above, visibly separate from legacy/excluded runs.
describe('PostProgress — benchmark trend', () => {
  it('renders the benchmark trend chart with its protocol id/version in the title', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      series: {
        ...PROGRESS.series,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v1',
          byDay: [{ date: '2026-06-03', score: 88, sessions: 1 }],
          excludedCount: 0,
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByRole('heading', { name: /Benchmark Trend/ })).toBeInTheDocument());
    expect(screen.getByText(/post-foundation-battery v1/)).toBeInTheDocument();
  });

  it('shows a single-point summary instead of the empty state for exactly one compatible run (issue #4442 codex review)', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      series: {
        ...PROGRESS.series,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v1',
          byDay: [{ date: '2026-06-03', score: 88, sessions: 1 }],
          excludedCount: 0,
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByRole('heading', { name: /Benchmark Trend/ })).toBeInTheDocument());
    // The one real result must be visible, not masked by the "no runs yet" text
    // TrendChart's own multi-point chart would otherwise fall back to.
    expect(screen.getByText(/Latest compatible run:/)).toHaveTextContent('Latest compatible run: 88 on 2026-06-03.');
    expect(screen.queryByText(/No compatible benchmark runs yet/)).not.toBeInTheDocument();
  });

  it('labels a single displayed point as a day average when it aggregates multiple same-day runs (issue #4442 codex review round 2)', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      series: {
        ...PROGRESS.series,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v2',
          byDay: [{ date: '2026-06-03', score: 70, sessions: 2 }],
          excludedCount: 0,
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByRole('heading', { name: /Benchmark Trend/ })).toBeInTheDocument());
    expect(screen.getByText(/Day average \(2 runs\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Latest compatible run/)).not.toBeInTheDocument();
  });

  it('surfaces the excluded-legacy-runs note when excludedCount is set', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      series: {
        ...PROGRESS.series,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v1',
          byDay: [],
          excludedCount: 2,
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByRole('heading', { name: /Benchmark Trend/ })).toBeInTheDocument());
    expect(screen.getByText(/2 earlier benchmark runs excluded/)).toBeInTheDocument();
  });

  it('omits the benchmark trend section entirely when the server sends no benchmark field', async () => {
    renderProgress();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Score Trend' })).toBeInTheDocument());
    expect(screen.queryByText(/Benchmark Trend/)).not.toBeInTheDocument();
  });

  it('offers a Start Fixed Benchmark button in the zero-run empty state routing to /post/launcher?start=benchmark', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      series: {
        ...PROGRESS.series,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v2',
          byDay: [],
          excludedCount: 0,
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Fixed Benchmark' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Start Fixed Benchmark' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/post/launcher?start=benchmark');
  });

  it('offers a Start Fixed Benchmark button in the single-run card routing to /post/launcher?start=benchmark', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      series: {
        ...PROGRESS.series,
        benchmark: {
          protocolId: 'post-foundation-battery',
          protocolVersion: 1,
          scorerVersion: 'post-deterministic-v2',
          byDay: [{ date: '2026-06-03', score: 88, sessions: 1 }],
          excludedCount: 0,
        },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Fixed Benchmark' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Start Fixed Benchmark' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/post/launcher?start=benchmark');
  });
});

describe('PostProgress — partial sub-store unavailability', () => {
  it('shows an unavailable message instead of empty copy when mastery.memoryItems is null', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        memoryItems: null,
        delayedRecall: null,
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('Memory Mastery')).toBeInTheDocument());
    expect(screen.getByText('Memory items could not be read. This is not zero progress.')).toBeInTheDocument();
    expect(screen.queryByText('No memory items yet.')).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ due/)).not.toBeInTheDocument();
    // Healthy sections from the same partial-success payload still render.
    expect(screen.getByText('Time in Training')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Score Trend' })).toBeInTheDocument();
  });

  it('retains the empty-list copy when mastery.memoryItems is an empty array', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        memoryItems: [],
        memoryStoredCount: 0,
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('Memory Mastery')).toBeInTheDocument());
    expect(screen.getByText('No memory items yet.')).toBeInTheDocument();
    expect(screen.queryByText(/Memory items could not be read/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No enabled memory items/)).not.toBeInTheDocument();
  });

  it('distinguishes all-disabled saved memory items from true empty and unavailable states', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        memoryItems: [],
        memoryStoredCount: 3,
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('Memory Mastery')).toBeInTheDocument());
    expect(screen.getByText('No enabled memory items (3 saved items are currently disabled).')).toBeInTheDocument();
    expect(screen.queryByText('No memory items yet.')).not.toBeInTheDocument();
    expect(screen.queryByText(/Memory items could not be read/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ due/)).not.toBeInTheDocument();
  });

  it('keeps unavailable copy when mastery.memoryItems is null even if memoryStoredCount is positive', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        memoryItems: null,
        memoryStoredCount: 3,
        delayedRecall: null,
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('Memory Mastery')).toBeInTheDocument());
    expect(screen.getByText('Memory items could not be read. This is not zero progress.')).toBeInTheDocument();
    expect(screen.queryByText(/No enabled memory items/)).not.toBeInTheDocument();
    expect(screen.queryByText('No memory items yet.')).not.toBeInTheDocument();
  });

  it('renders an unavailable Skill Retention card when mastery.reviews is null', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        reviews: null,
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Skill Retention' })).toBeInTheDocument());
    expect(screen.getByText('Skill retention could not be read.')).toBeInTheDocument();
  });

  it('omits Skill Retention when mastery.reviews is a valid empty report', async () => {
    getPostProgress.mockResolvedValue({
      ...PROGRESS,
      mastery: {
        ...PROGRESS.mastery,
        reviews: { trackedCount: 0, dueCount: 0, retentionPct: null, skills: [] },
      },
    });
    renderProgress();
    await waitFor(() => expect(screen.getByText('Memory Mastery')).toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: 'Skill Retention' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Skill retention could not be read/)).not.toBeInTheDocument();
  });
});

describe('PostProgress load failure', () => {
  it('shows a load error with Retry instead of the empty copy, and Retry recovers', async () => {
    getPostProgress.mockReset();
    getPostProgress.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(PROGRESS);
    render(<MemoryRouter><PostProgress /></MemoryRouter>);
    await screen.findByText(/Could not load Brain Training progress/);
    expect(screen.queryByText(/No training activity yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Could not load Brain Training progress/)).toBeNull());
    expect(screen.queryByText(/No training activity yet/)).toBeNull();
  });
});
