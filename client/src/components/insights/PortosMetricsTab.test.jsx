import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { getPortosMetrics } from '../../services/apiSystem.js';
import PortosMetricsTab from './PortosMetricsTab.jsx';

vi.mock('../../services/apiSystem.js', () => ({
  getPortosMetrics: vi.fn(),
  getStitchReporting: vi.fn(async () => ({ enabled: false })),
  saveStitchWorkspace: vi.fn(),
  sendStitchReport: vi.fn(),
}));

const report = (post) => ({
  schema: 'portos.metrics',
  version: 1,
  generatedAt: '2026-08-30T12:00:00.000Z',
  today: '2026-08-30',
  post,
  creativeCommissions: { status: 'ok', feedbackCoverageLast30Percent: 50, unreviewedRenders: 1, completedRendersLast30: 2, oldestUnreviewedAgeDays: 3 },
  daily: [
    { date: '2026-08-29', postActive: false, postScore: null, postMinutes: 0 },
    { date: '2026-08-30', postActive: true, postScore: 72, postMinutes: 9 },
  ],
});

const renderTab = () => render(<MemoryRouter><PortosMetricsTab /></MemoryRouter>);

beforeEach(() => vi.clearAllMocks());

it('shows adherence, domain trends and creative coverage from one report', async () => {
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok', completedToday: false, adherenceLast30Percent: 67, activeDaysLast30: 2, activeDaysLast7: 2, currentStreak: 1, longestStreak: 4,
    learning: { status: 'ok', minutesLast30: 42, domains: [{ domain: 'math', recentScore: 85, priorScore: 65, change: 20, recentDays: 2 }], memory: { items: 2, due: 1, averageMasteryPct: 60 }, skillRetentionPct: 75 },
  }));
  renderTab();
  expect(await screen.findByText('67%')).toBeTruthy();
  expect(screen.getByText('Brain Training not done today')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Start Brain Training' }).getAttribute('href')).toBe('/post/launcher');
  expect(screen.getByText('+20')).toBeTruthy();
  expect(screen.getByRole('img', { name: 'Brain Training used on 1 of the last 2 days' })).toBeTruthy();
  expect(screen.getByText('50%')).toBeTruthy();
});

it('never shows an unreadable POST history as zero activity', async () => {
  getPortosMetrics.mockResolvedValue(report({ status: 'unavailable', reason: 'post-read-failed' }));
  renderTab();
  const notice = await screen.findByText(/Brain Training history could not be read — the training history store could not be read\. This is not zero activity\./);
  expect(notice).toBeTruthy();
  expect(notice.textContent).not.toContain('post-read-failed');
  expect(screen.queryByText('Adherence (30 days)')).toBeNull();
});

it('shows the prompt funnel per surface and never an unreadable one as zeros', async () => {
  const window = { shown: 4, opened: 2, started: 1, completed: 1, conversionPct: { opened: 50, started: 50, completed: 100 } };
  const post = { status: 'ok', completedToday: false, learning: { status: 'unavailable' } };
  getPortosMetrics.mockResolvedValue(report({ ...post, funnel: { status: 'ok', surfaces: { reminder: { last7: window, last30: window } } } }));
  const view = renderTab();
  expect((await screen.findByRole('row', { name: /Reminder/ })).textContent).toBe('Reminder4 / 42 / 250%1 / 150%1 / 1100%');
  view.unmount();

  getPortosMetrics.mockResolvedValue(report({
    ...post,
    funnel: {
      status: 'ok',
      surfaces: {
        reminder: { status: 'disabled' },
        dashboard: { last7: window, last30: window },
      },
    },
  }));
  const disabledView = renderTab();
  expect((await screen.findByRole('row', { name: /Reminder/ })).textContent).toBe('ReminderDisabled');
  disabledView.unmount();

  getPortosMetrics.mockResolvedValue(report({ ...post, funnel: { status: 'unavailable' } }));
  renderTab();
  expect(await screen.findByText(/funnel could not be read/)).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});

it('shows delayed recall and new-material outcomes, with a dash where nothing was measured', async () => {
  const learning = (memory, newMaterial) => ({
    status: 'ok', completedToday: true,
    learning: { status: 'ok', minutesLast30: 1, domains: [], memory: { items: 1, due: 0, averageMasteryPct: 100, ...memory }, newMaterial, skillRetentionPct: 100 },
  });
  const statValue = (label) => screen.getByText(label).nextSibling.textContent;

  getPortosMetrics.mockResolvedValue(report(learning(
    { delayedRecallPct: 58 },
    { status: 'ok', windowDays: 30, cardsAdded: 12, reviews: 40, recallPct: 83, cardsCheckedAt7Days: 9, cardsRetainedAt7Days: 7 },
  )));
  const { unmount } = renderTab();
  await screen.findByText('Cards added');
  expect(['Delayed recall (30 days)', 'Cards added', 'Recalled on first try', 'Retained at 7 days'].map(statValue)).toEqual(['58%', '12', '83%', '7']);
  unmount();

  getPortosMetrics.mockResolvedValue(report(learning(
    { delayedRecallPct: null },
    { status: 'ok', windowDays: 30, cardsAdded: 0, reviews: 0, recallPct: null, cardsCheckedAt7Days: 0, cardsRetainedAt7Days: null },
  )));
  renderTab();
  await screen.findByText('Cards added');
  expect(['Delayed recall (30 days)', 'Recalled on first try', 'Retained at 7 days'].map(statValue)).toEqual(['—', '—', '—']);
});

it('says unreadable Learn cards are not zero progress', async () => {
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    learning: { status: 'ok', domains: [], memory: { items: 0, due: 0 }, newMaterial: { status: 'unavailable', reason: 'learn-cards-read-failed' } },
  }));
  renderTab();
  expect(await screen.findByText(/Learn cards could not be read/)).toBeTruthy();
});

it('renders drill difficulty, recall horizons, and benchmark trends when data is present', async () => {
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 55,
      domains: [],
      drills: [
        { drill: 'multiplication', recentScore: 91, priorScore: 84, change: 7, recentDays: 4 },
        { drill: 'doubling-chain', recentScore: 99, priorScore: 95, change: 4, recentDays: 5 },
        { drill: 'serial-subtraction', recentScore: 99, priorScore: 92, change: 7, recentDays: 5 },
      ],
      difficulty: {
        multiplication: { level: 3, floorLevel: 2 },
        powers: { level: 1, floorLevel: 1 },
        appliedNumeracy: { level: null, floorLevel: null },
        mathLadders: {
          'doubling-chain': { level: 2, floorLevel: 2 },
          'serial-subtraction': { level: 1, floorLevel: 0 },
          estimation: { level: 0, floorLevel: 0 },
        },
        cognitive: { 'n-back': { level: 4, floorLevel: 3 } },
      },
      memory: { items: 2, due: 0, averageMasteryPct: 80, delayedRecallPct: 75 },
      skillRetentionPct: 80,
      recallHorizons: {
        skills: {
          status: 'ok',
          windowDays: 90,
          trackedCount: 4,
          dueCount: 1,
          retentionPct: 80,
          states: { fresh: 1, due: 1, 'needs-refresh': 1, permanent: 1 },
          stages: [
            { intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
            { intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 1, reviewsPassed: 0, retentionPct: 0 },
            { intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
          ],
        },
        learn: {
          status: 'ok',
          windowDays: 30,
          intervals: [
            { intervalDays: 1, cards: 3, reviews: 4, passed: 3, recallPct: 75 },
            { intervalDays: 3, cards: 1, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 7, cards: 2, reviews: 2, passed: 2, recallPct: 100 },
            { intervalDays: 30, cards: 0, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 90, cards: 0, reviews: 0, passed: 0, recallPct: null },
          ],
        },
        memory: {
          status: 'ok',
          horizons: [
            { windowDays: 30, reviews: 2, recallPct: 75 },
            { windowDays: 90, reviews: 5, recallPct: 82 },
          ],
        },
      },
      benchmark: {
        protocolId: 'post-foundation-battery',
        protocolVersion: 1,
        scorerVersion: 'post-deterministic-v2',
        sessions: 3,
        firstDate: '2026-07-15',
        latestDate: '2026-08-30',
        latestScore: 88,
        deltaFromFirst: 12,
        excludedCount: 2,
        byDomain: {
          'mental-math': { sessions: 3, latestScore: 90, deltaFromFirst: 14 },
          cognitive: { sessions: 3, latestScore: 86, deltaFromFirst: null },
        },
      },
    },
  }));
  renderTab();
  expect(await screen.findByText('Score by drill (last 14 days vs 14 before)')).toBeTruthy();
  expect(screen.getByText('L3 (floor L2)')).toBeTruthy();
  expect(screen.getByText('L2 (floor L2)')).toBeTruthy();
  expect(screen.getByText('L1 (floor L0)')).toBeTruthy();
  expect(screen.getAllByText('+7')).toHaveLength(2);
  expect(screen.getByText('Difficulty ladders')).toBeTruthy();
  expect(screen.getByText('Estimation')).toBeTruthy();
  expect(screen.getByText('Applied Numeracy')).toBeTruthy();
  expect(screen.getByText('N-Back')).toBeTruthy();
  expect(screen.getByText('L4')).toBeTruthy();
  expect(screen.getByText('Recall horizons')).toBeTruthy();
  expect(screen.getByText('Skill 7d')).toBeTruthy();
  expect(screen.getByText('Learn 1d')).toBeTruthy();
  expect(screen.getByText('Memory recall (90d)')).toBeTruthy();
  expect(screen.getByText('82%')).toBeTruthy();
  expect(screen.getByText('Benchmark trend')).toBeTruthy();
  expect(screen.getByText('Foundation battery v1 · Deterministic scorer v2')).toBeTruthy();
  expect(screen.getByText('+12')).toBeTruthy();
  expect(screen.getByText('Mental Math')).toBeTruthy();
  expect(screen.getByText('+14')).toBeTruthy();
  const cognitiveRow = screen.getByText('Cognitive').closest('li');
  expect(cognitiveRow?.textContent).toContain('86');
  expect(cognitiveRow?.textContent).toContain('—');
});

it('renders unavailable warnings and null dashes cleanly for recall horizons and empty benchmarks', async () => {
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: false,
    learning: {
      status: 'ok',
      minutesLast30: 0,
      domains: [],
      drills: [],
      difficulty: { multiplication: null, powers: null, appliedNumeracy: { level: null, floorLevel: null }, cognitive: {} },
      memory: { items: 0, due: 0, averageMasteryPct: null, delayedRecallPct: null },
      skillRetentionPct: null,
      recallHorizons: {
        skills: { status: 'unavailable', reason: 'review-schedule-read-failed' },
        learn: { status: 'unavailable', reason: 'learn-cards-read-failed' },
        memory: { status: 'unavailable', reason: 'memory-items-read-failed' },
      },
      benchmark: {
        protocolId: 'post-foundation-battery',
        protocolVersion: 1,
        scorerVersion: 'post-deterministic-v2',
        sessions: 0,
        firstDate: null,
        latestDate: null,
        latestScore: null,
        deltaFromFirst: null,
        excludedCount: 0,
        byDomain: {
          'mental-math': { sessions: 0, latestScore: null, deltaFromFirst: null },
          cognitive: { sessions: 0, latestScore: null, deltaFromFirst: null },
        },
      },
    },
  }));
  renderTab();
  expect(await screen.findByText(/Skill review schedule could not be read — the review schedule store could not be read\. This is not zero retention\./)).toBeTruthy();
  expect(screen.getByText(/Learn recall horizons could not be read — the Learn cards store could not be read\. This is not zero progress\./)).toBeTruthy();
  expect(screen.getByText(/Memory recall checks could not be read — the memory items store could not be read\. This is not zero retention\./)).toBeTruthy();
  expect(screen.getByText('Latest benchmark').nextSibling.textContent).toBe('—');
  expect(screen.getByText('Delta from first').nextSibling.textContent).toBe('—');
  expect(screen.queryByText('Mental Math')).toBeNull();
  expect(screen.queryByText('Cognitive')).toBeNull();
});

it('shows unavailable memory and skill retention as dashes instead of zero', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 25,
      domains: [{ domain: 'math', recentScore: 80, priorScore: 70, change: 10, recentDays: 2 }],
      memory: { status: 'unavailable', reason: 'memory-items-read-failed' },
      skillRetention: { status: 'unavailable', reason: 'review-schedule-read-failed' },
      skillRetentionPct: null,
    },
  }));
  renderTab();
  await screen.findByText(/Memory items could not be read/);

  expect(statCard('Memory items')).toEqual({ value: '—', hint: 'Unavailable' });
  expect(statCard('Memory mastery')).toEqual({ value: '—', hint: 'Unavailable' });
  expect(statCard('Skill retention')).toEqual({ value: '—', hint: 'Unavailable' });
  expect(statCard('Delayed recall (30 days)')).toEqual({ value: '—', hint: 'Unavailable' });
  expect(screen.getByText(/Skill retention could not be read/)).toBeTruthy();
  expect(screen.queryByText('0 due')).toBeNull();
  expect(screen.getByText('+10')).toBeTruthy();
});

it('retains zero counts for real empty memory and supports older reports without status', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 10,
      domains: [],
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null, delayedRecallPct: null, delayedRecallReviews: 0 },
      skillRetention: { status: 'ok', retentionPct: null },
      skillRetentionPct: null,
    },
  }));
  const { unmount } = renderTab();
  await screen.findByText('Memory items');
  expect(statCard('Memory items')).toEqual({ value: '0', hint: '0 due' });
  expect(statCard('Memory mastery')).toEqual({ value: '—', hint: null });
  expect(statCard('Skill retention')).toEqual({ value: '—', hint: null });
  expect(statCard('Delayed recall (30 days)')).toEqual({ value: '—', hint: 'First try on due items' });
  expect(screen.queryByText(/Memory items could not be read/)).toBeNull();
  expect(screen.queryByText(/Skill retention could not be read/)).toBeNull();
  unmount();

  // Older report without status fields on memory or skillRetention.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 10,
      domains: [],
      memory: { items: 0, due: 0, averageMasteryPct: null },
      skillRetentionPct: 82,
    },
  }));
  renderTab();
  await screen.findByText('Memory items');
  expect(statCard('Memory items')).toEqual({ value: '0', hint: '0 due' });
  expect(statCard('Skill retention')).toEqual({ value: '82%', hint: null });
  expect(screen.queryByText(/could not be read/)).toBeNull();
});

it('renders disabled labels for disabled ladders/modules and an unavailable warning for dailyStatus', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue({
    ...report({
      status: 'ok',
      completedToday: true,
      learning: {
        status: 'ok',
        minutesLast30: 15,
        domains: [],
        drills: [],
        difficulty: {
          multiplication: { status: 'ok', level: 0, floorLevel: 0 },
          powers: null,
          appliedNumeracy: null,
          cognitive: {
            'n-back': { status: 'ok', level: 0, floorLevel: 0 },
            flanker: { status: 'disabled', level: 0, floorLevel: 0 },
          },
        },
        memory: { status: 'disabled' },
        newMaterial: { status: 'disabled' },
        skillRetention: { status: 'ok', retentionPct: null },
        skillRetentionPct: null,
        recallHorizons: {
          skills: { status: 'ok', windowDays: 90, trackedCount: 0, dueCount: 0, retentionPct: null, states: {}, stages: [] },
          learn: { status: 'disabled' },
          memory: { status: 'disabled' },
        },
      },
    }),
    daily: [],
    dailyStatus: { status: 'unavailable', reason: 'post-progress-read-failed' },
  });

  renderTab();
  expect(await screen.findByText(/Daily activity strip could not be read — progress data could not be loaded\. This is not zero activity\./)).toBeTruthy();
  expect(statCard('Flanker Control')).toEqual({ value: 'Disabled', hint: 'Off in Brain Training config' });
  expect(statCard('N-Back')).toEqual({ value: 'L0', hint: 'Floor L0' });
  expect(statCard('Memory items')).toEqual({ value: 'Disabled', hint: 'Off in Brain Training config' });
  expect(screen.getByText('Learn recall horizons: Disabled in Brain Training config.')).toBeTruthy();
  expect(screen.getByText('Memory recall checks: Disabled in Brain Training config.')).toBeTruthy();
  expect(screen.getByText('Disabled in Brain Training config.')).toBeTruthy();
});

it('renders Morse Koch difficulty in the difficulty grid and beside morse-* drill rows across ok, disabled, and unavailable states', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  // Active Koch level with morse-copy, morse-head-copy, and morse-send drill rows.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 30,
      domains: [],
      drills: [
        { drill: 'morse-copy', recentScore: 88, priorScore: 80, change: 8, recentDays: 3 },
        { drill: 'morse-head-copy', recentScore: 76, priorScore: 72, change: 4, recentDays: 2 },
        { drill: 'morse-send', recentScore: 92, priorScore: null, change: null, recentDays: 1 },
      ],
      difficulty: {
        morse: { status: 'ok', level: 12, maxLevel: 41, levelSet: true },
      },
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
    },
  }));
  const activeView = renderTab();
  await screen.findByText('Difficulty ladders');
  expect(statCard('Morse')).toEqual({ value: 'Koch 12/41', hint: 'Koch ladder' });
  for (const drill of ['Morse Copy', 'Morse Head Copy', 'Morse Send']) {
    expect(screen.getByText(drill).closest('li')?.textContent).toContain('Koch 12/41');
  }
  activeView.unmount();

  // Fresh install (levelSet: false).
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: false,
    learning: {
      status: 'ok',
      minutesLast30: 0,
      domains: [],
      drills: [],
      difficulty: {
        morse: { status: 'ok', level: 2, maxLevel: 41, levelSet: false },
      },
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
    },
  }));
  const freshView = renderTab();
  await screen.findByText('Difficulty ladders');
  expect(statCard('Morse')).toEqual({ value: 'Koch 2/41', hint: 'Default Koch start' });
  freshView.unmount();

  // Disabled Morse retains config hint and inline Disabled label.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: false,
    learning: {
      status: 'ok',
      minutesLast30: 0,
      domains: [],
      drills: [{ drill: 'morse-copy', recentScore: 85, priorScore: null, change: null, recentDays: 1 }],
      difficulty: {
        morse: { status: 'disabled', level: 12, maxLevel: 41, levelSet: true },
      },
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
    },
  }));
  const disabledView = renderTab();
  await screen.findByText('Difficulty ladders');
  expect(statCard('Morse')).toEqual({ value: 'Disabled', hint: 'Off in Brain Training config' });
  expect(screen.getByText('Morse Copy').closest('li')?.textContent).toContain('Disabled');
  disabledView.unmount();

  // Unreadable Morse progress store distinguishes Morse store failure from config failure.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: false,
    learning: {
      status: 'ok',
      minutesLast30: 0,
      domains: [],
      drills: [{ drill: 'morse-copy', recentScore: 85, priorScore: null, change: null, recentDays: 1 }],
      difficulty: {
        morse: { status: 'unavailable', reason: 'morse-progress-read-failed', level: null, maxLevel: null, levelSet: null },
      },
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
    },
  }));
  renderTab();
  await screen.findByText('Difficulty ladders');
  expect(statCard('Morse')).toEqual({ value: '—', hint: 'Morse progress unavailable' });
  expect(screen.getByText('Morse Copy').closest('li')?.textContent).toContain('Unavailable');
});

it('shows Ladder progress unavailable distinct from Config unavailable and surfaces recovering states', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label, { selector: 'div' });
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 20,
      domains: [],
      drills: [
        { drill: 'doubling-chain', recentScore: 74, priorScore: 88, change: -14, recentDays: 2 },
        { drill: 'n-back', recentScore: 70, priorScore: 82, change: -12, recentDays: 2 },
        { drill: 'stroop', recentScore: 80, priorScore: null, change: null, recentDays: 1 },
      ],
      difficulty: {
        multiplication: { status: 'unavailable', reason: 'post-config-read-failed', level: 2, floorLevel: 1 },
        mathLadders: {
          'doubling-chain': { status: 'ok', level: 1, floorLevel: 2, recovering: true },
          'serial-subtraction': { status: 'unavailable', reason: 'ladder-progress-unavailable', level: null, floorLevel: null },
        },
        cognitive: {
          'n-back': { status: 'ok', level: 2, floorLevel: null, recovering: true },
          stroop: { status: 'unavailable', reason: 'ladder-progress-unavailable', level: null, floorLevel: null },
        },
      },
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
    },
  }));

  renderTab();
  await screen.findByText('Difficulty ladders');

  expect(statCard('Multiplication')).toEqual({ value: '—', hint: 'Config unavailable' });
  expect(statCard('Serial Subtraction')).toEqual({ value: '—', hint: 'Ladder progress unavailable' });
  expect(statCard('Doubling Chain')).toEqual({ value: 'L1', hint: 'Floor L2 · Recovering' });
  expect(statCard('N-Back')).toEqual({ value: 'L2', hint: 'Recovering' });

  expect(screen.getByText('Doubling Chain', { selector: 'li span' }).closest('li')?.textContent).toContain('L1 (floor L2 · recovering)');
  expect(screen.getByText('N-Back', { selector: 'li span' }).closest('li')?.textContent).toContain('L2 (recovering)');
  expect(screen.getByText('Stroop', { selector: 'li span' }).closest('li')?.textContent).toContain('Unavailable');
});

it('renders benchmark and cross-domain transfer ok, disabled, and unavailable states with role="status" warnings', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  // Measured transfer state + ok benchmark.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 40,
      domains: [],
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
      benchmark: {
        status: 'ok',
        protocolId: 'post-foundation-battery',
        protocolVersion: 1,
        scorerVersion: 'post-deterministic-v2',
        sessions: 2,
        firstDate: '2026-07-01',
        latestDate: '2026-08-20',
        latestScore: 86,
        deltaFromFirst: 12,
        excludedCount: 0,
        byDomain: {
          'mental-math': { sessions: 2, latestScore: 88, deltaFromFirst: 16 },
          cognitive: { sessions: 2, latestScore: 84, deltaFromFirst: 8 },
        },
      },
      transfer: {
        status: 'ok',
        benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
        trainedDomainsCount: 1,
        bothBenchmarkDomainsImproved: true,
        untrainedBenchmarkDomainsCount: 1,
        untrainedDomainBenchmarkDelta: 8,
        untrainedDeltaState: 'measured',
      },
    },
  }));
  const measuredView = renderTab();
  expect(await screen.findByText('Cross-domain transfer')).toBeTruthy();
  expect(statCard('Trained domains')).toEqual({ value: '1', hint: 'Between baseline and retest' });
  expect(statCard('Both benchmark domains improved')).toEqual({ value: 'Yes', hint: null });
  expect(statCard('Untrained domain delta')).toEqual({ value: '+8', hint: '1 untrained benchmark domain' });
  measuredView.unmount();

  // All benchmark domains trained -> dash with explicit hint (not missing data).
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 40,
      domains: [],
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
      transfer: {
        status: 'ok',
        benchmarkDomainDeltas: { 'mental-math': 16, cognitive: 8 },
        trainedDomainsCount: 2,
        bothBenchmarkDomainsImproved: true,
        untrainedBenchmarkDomainsCount: 0,
        untrainedDomainBenchmarkDelta: null,
        untrainedDeltaState: 'all-benchmark-domains-trained',
      },
    },
  }));
  const allTrainedView = renderTab();
  await screen.findByText('Cross-domain transfer');
  expect(statCard('Trained domains')).toEqual({ value: '2', hint: 'Between baseline and retest' });
  expect(statCard('Untrained domain delta')).toEqual({ value: '—', hint: 'Both benchmark domains trained' });
  allTrainedView.unmount();

  // Exposure unknown -> dash with exposure-unknown hint.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 40,
      domains: [],
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
      transfer: {
        status: 'ok',
        benchmarkDomainDeltas: { 'mental-math': 16, cognitive: -4 },
        trainedDomainsCount: null,
        bothBenchmarkDomainsImproved: false,
        untrainedBenchmarkDomainsCount: null,
        untrainedDomainBenchmarkDelta: null,
        untrainedDeltaState: 'exposure-unknown',
      },
    },
  }));
  const unknownExposureView = renderTab();
  await screen.findByText('Cross-domain transfer');
  expect(statCard('Trained domains')).toEqual({ value: '—', hint: 'Training exposure unknown' });
  expect(statCard('Both benchmark domains improved')).toEqual({ value: 'No', hint: null });
  expect(statCard('Untrained domain delta')).toEqual({ value: '—', hint: 'Training exposure unknown' });
  unknownExposureView.unmount();

  // Insufficient benchmark days -> dash with insufficient-benchmark-days hint.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 40,
      domains: [],
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
      transfer: {
        status: 'ok',
        benchmarkDomainDeltas: { 'mental-math': null, cognitive: null },
        trainedDomainsCount: null,
        bothBenchmarkDomainsImproved: null,
        untrainedBenchmarkDomainsCount: null,
        untrainedDomainBenchmarkDelta: null,
        untrainedDeltaState: 'insufficient-benchmark-days',
      },
    },
  }));
  const insufficientView = renderTab();
  await screen.findByText('Cross-domain transfer');
  expect(statCard('Trained domains')).toEqual({ value: '—', hint: 'Need 2+ benchmark days' });
  expect(statCard('Both benchmark domains improved')).toEqual({ value: '—', hint: 'Need 2+ benchmark days' });
  expect(statCard('Untrained domain delta')).toEqual({ value: '—', hint: 'Need 2+ benchmark days' });
  insufficientView.unmount();

  // Unavailable benchmark and transfer -> role="status" warning banners.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 40,
      domains: [],
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
      benchmark: { status: 'unavailable', reason: 'benchmark-series-unavailable' },
      transfer: { status: 'unavailable', reason: 'benchmark-series-unavailable' },
    },
  }));
  const unavailableView = renderTab();
  const statusBanners = await screen.findAllByRole('status');
  const statusTexts = statusBanners.map((el) => el.textContent);
  expect(statusTexts.some((text) => /Benchmark trend could not be read — benchmark history is currently unavailable\. This is not zero progress\./.test(text))).toBe(true);
  expect(statusTexts.some((text) => /Cross-domain transfer could not be read — benchmark history is currently unavailable\. This is not zero progress\./.test(text))).toBe(true);
  unavailableView.unmount();

  // Disabled benchmark and transfer -> muted notices.
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 40,
      domains: [],
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
      benchmark: { status: 'disabled' },
      transfer: { status: 'disabled' },
    },
  }));
  const disabledView = renderTab();
  await screen.findByText('Benchmark trend');
  expect(screen.getByText('Cross-domain transfer')).toBeTruthy();
  expect(screen.getAllByText('Disabled in Brain Training config.')).toHaveLength(2);
  disabledView.unmount();

  // Disabled POST -> neither benchmark nor transfer renders.
  getPortosMetrics.mockResolvedValue(report({ status: 'disabled' }));
  renderTab();
  await screen.findByText(/is turned off on this install/);
  expect(screen.queryByText('Benchmark trend')).toBeNull();
  expect(screen.queryByText('Cross-domain transfer')).toBeNull();
});

it('renders Learn inventory backlog, Learn state strip, skill refresh, unattributed reviews, and skill retention sample counts', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 35,
      domains: [],
      memory: { status: 'ok', items: 4, due: 1, averageMasteryPct: 80, delayedRecallPct: 75 },
      skillRetention: { status: 'ok', reviewsTaken: 10, reviewsPassed: 8, retentionPct: 80 },
      skillRetentionPct: 80,
      recallHorizons: {
        skills: {
          status: 'ok',
          windowDays: 90,
          trackedCount: 6,
          dueCount: 2,
          reviewsTaken: 10,
          reviewsPassed: 8,
          retentionPct: 80,
          states: { fresh: 2, due: 1, 'needs-refresh': 2, permanent: 1 },
          stages: [
            { intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 4, reviewsPassed: 3, retentionPct: 75 },
            { intervalDays: 30, tracked: 2, due: 1, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
            { intervalDays: 90, tracked: 2, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
          ],
          refresh: { reviewsTaken: 4, reviewsPassed: 3, retentionPct: 75 },
          unattributed: { reviewsTaken: 3, reviewsPassed: 2 },
        },
        learn: {
          status: 'ok',
          windowDays: 30,
          totalCards: 94,
          dueCount: 94,
          states: { new: 94, due: 0, scheduled: 0, learned: 0 },
          intervals: [
            { intervalDays: 1, cards: 0, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 3, cards: 0, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 7, cards: 0, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 30, cards: 0, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 90, cards: 0, reviews: 0, passed: 0, recallPct: null },
          ],
        },
      },
      newMaterial: {
        status: 'ok',
        windowDays: 30,
        deckCount: 3,
        totalCards: 94,
        newCards: 94,
        dueCards: 94,
        learnedCards: 0,
        cardsAdded: 0,
        reviews: 0,
        recallPct: null,
        cardsCheckedAt7Days: 0,
        cardsRetainedAt7Days: null,
      },
    },
  }));

  renderTab();
  await screen.findByText('Skill refresh (3d)');

  // Skill retention sample count hint.
  expect(statCard('Skill retention')).toEqual({ value: '80%', hint: '8/10 passed' });

  // Skill refresh (3d) tile and unattributed count in Skills summary strip.
  expect(statCard('Skill refresh (3d)')).toEqual({ value: '75%', hint: '3/4 passed' });
  const skillsStrip = screen.getByText('Skills:').parentElement;
  expect(skillsStrip?.textContent).toContain('Unattributed 2/3');

  // Learn state strip surfaces unpracticed backlog even when interval buckets are empty.
  const learnStrip = screen.getByText('Learn:').parentElement;
  expect(learnStrip?.textContent).toContain('Total 94');
  expect(learnStrip?.textContent).toContain('Due now 94');
  expect(learnStrip?.textContent).toContain('New 94');
  expect(learnStrip?.textContent).toContain('Review due 0');
  expect(learnStrip?.textContent).toContain('Scheduled 0');
  expect(learnStrip?.textContent).toContain('Learned 0');

  // NewMaterial inventory strip and Total cards tile.
  const inventoryStrip = screen.getByText('Inventory:').parentElement;
  expect(inventoryStrip?.textContent).toContain('Decks 3');
  expect(inventoryStrip?.textContent).toContain('Total 94');
  expect(inventoryStrip?.textContent).toContain('New 94');
  expect(inventoryStrip?.textContent).toContain('Due 94');
  expect(inventoryStrip?.textContent).toContain('Learned 0');
  expect(statCard('Total cards')).toEqual({ value: '94', hint: '94 new · 94 due' });
  expect(statCard('Cards added')).toEqual({ value: '0', hint: null });
});

it('guards missing optional Learn inventory, state strip, skill refresh, and sample count fields without zeros or NaN', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 10,
      domains: [],
      memory: { status: 'ok', items: 1, due: 0, averageMasteryPct: 100, delayedRecallPct: 100 },
      skillRetention: { status: 'ok', retentionPct: 90 },
      recallHorizons: {
        skills: {
          status: 'ok',
          windowDays: 90,
          trackedCount: 1,
          dueCount: 0,
          states: { fresh: 1, due: 0, 'needs-refresh': 0, permanent: 0 },
          stages: [
            { intervalDays: 7, tracked: 1, due: 0, reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 },
          ],
          unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
        },
        learn: {
          status: 'ok',
          windowDays: 30,
          intervals: [
            { intervalDays: 1, cards: 0, reviews: 0, passed: 0, recallPct: null },
          ],
        },
      },
      newMaterial: {
        status: 'ok',
        windowDays: 30,
        cardsAdded: 5,
        reviews: 0,
        recallPct: null,
        cardsCheckedAt7Days: 0,
        cardsRetainedAt7Days: null,
      },
    },
  }));

  const { container } = renderTab();
  await screen.findByText('Total cards');

  expect(statCard('Skill retention')).toEqual({ value: '90%', hint: null });
  expect(statCard('Total cards')).toEqual({ value: '—', hint: null });
  expect(screen.queryByText('Skill refresh (3d)')).toBeNull();
  expect(screen.queryByText(/Unattributed/)).toBeNull();
  expect(screen.queryByText('Learn:')).toBeNull();
  expect(screen.queryByText('Inventory:')).toBeNull();
  expect(container.textContent).not.toContain('NaN');
});

it('renders Disabled states for skillRetention and recallHorizons.skills when skill modules are off', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 15,
      domains: [],
      memory: { status: 'ok', items: 1, due: 0, averageMasteryPct: 80, delayedRecallPct: 80 },
      skillRetention: { status: 'disabled' },
      skillRetentionPct: null,
      recallHorizons: {
        skills: { status: 'disabled' },
        learn: { status: 'disabled' },
        memory: { status: 'ok', horizons: [{ windowDays: 30, reviews: 1, recallPct: 80 }] },
      },
    },
  }));

  renderTab();
  await screen.findByText('Skill recall horizons: Disabled in Brain Training config.');

  expect(statCard('Skill retention')).toEqual({ value: 'Disabled', hint: 'Off in Brain Training config' });
  expect(screen.queryByText(/Skill retention could not be read/)).toBeNull();
  expect(screen.queryByText('Skill 7d')).toBeNull();
});

it('renders partial skill retention and partial skills/learn recall horizons alongside role="status" warnings', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 25,
      domains: [],
      memory: { status: 'ok', items: 1, due: 0, averageMasteryPct: 90, delayedRecallPct: 90 },
      skillRetention: {
        status: 'partial',
        reason: 'truncated-review-history',
        unreconstructableCount: 2,
        reviewsTaken: 3,
        reviewsPassed: 2,
        retentionPct: 67,
      },
      skillRetentionPct: 67,
      recallHorizons: {
        skills: {
          status: 'partial',
          reason: 'truncated-review-history',
          unreconstructableCount: 2,
          windowDays: 90,
          trackedCount: 4,
          dueCount: 1,
          reviewsTaken: 3,
          reviewsPassed: 2,
          retentionPct: 67,
          states: { fresh: 2, due: 1, 'needs-refresh': 0, permanent: 1 },
          stages: [
            { intervalDays: 7, tracked: 2, due: 1, reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 },
            { intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
            { intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
          ],
          refresh: { reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
          unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
        },
        learn: {
          status: 'partial',
          reason: 'historical-state-partial',
          unreconstructableCount: 3,
          windowDays: 30,
          totalCards: 12,
          dueCount: 4,
          states: { new: 2, due: 2, scheduled: 5, learned: 3 },
          intervals: [
            { intervalDays: 1, cards: 4, reviews: 5, passed: 4, recallPct: 80 },
            { intervalDays: 3, cards: 2, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 7, cards: 3, reviews: 2, passed: 2, recallPct: 100 },
            { intervalDays: 30, cards: 2, reviews: 0, passed: 0, recallPct: null },
            { intervalDays: 90, cards: 1, reviews: 0, passed: 0, recallPct: null },
          ],
        },
        memory: { status: 'ok', horizons: [{ windowDays: 30, reviews: 1, recallPct: 90 }] },
      },
    },
  }));

  renderTab();
  await screen.findByText('Skill 7d');

  expect(statCard('Skill retention')).toEqual({ value: '67%', hint: '2/3 passed' });
  expect(statCard('Skill 7d')).toEqual({ value: '67%', hint: '2 tracked · 3 rev' });
  expect(statCard('Learn 1d')).toEqual({ value: '80%', hint: '5 rev · 4 cards' });
  expect(screen.getByText('Learn:').parentElement?.textContent).toContain('Total 12');

  const statusTexts = screen.getAllByRole('status').map((el) => el.textContent);
  expect(statusTexts).toContain('Skill retention is partial — older review history is truncated (2 older records could not be rebuilt). Missing history is not zero progress.');
  expect(statusTexts).toContain('Skill recall horizons are partial — older review history is truncated (2 older records could not be rebuilt). Missing history is not zero progress.');
  expect(statusTexts).toContain('Learn recall horizons are partial — some older history is incomplete (3 older records could not be rebuilt). Missing history is not zero progress.');
  for (const text of statusTexts) {
    expect(text).not.toContain('truncated-review-history');
    expect(text).not.toContain('historical-state-partial');
    expect(text).not.toContain('unreconstructable');
  }
});

it('formats domain rows, unknown slugs, unknown reason codes, and benchmark metadata without raw kebab-case tokens', async () => {
  getPortosMetrics.mockResolvedValue({
    ...report({
      status: 'ok',
      completedToday: true,
      learning: {
        status: 'ok',
        configStatus: { status: 'unavailable', reason: 'future-config-error' },
        minutesLast30: 20,
        domains: [
          { domain: 'mental-math', recentScore: 91, priorScore: 85, change: 6, recentDays: 3 },
          { domain: 'llm-drills', recentScore: 84, priorScore: 80, change: 4, recentDays: 2 },
          { domain: 'rhetoric', recentScore: 78, priorScore: null, change: null, recentDays: 1 },
          { domain: 'custom-domain-slug', recentScore: 70, priorScore: null, change: null, recentDays: 1 },
        ],
        drills: [
          { drill: 'applied-numeracy', recentScore: 88, priorScore: 82, change: 6, recentDays: 2 },
          { drill: 'future-custom-drill', recentScore: 75, priorScore: null, change: null, recentDays: 1 },
        ],
        difficulty: {
          appliedNumeracy: { status: 'ok', level: 2, floorLevel: 1 },
          morse: { status: 'ok', level: 6, maxLevel: 41, levelSet: true },
        },
        memory: { status: 'ok', items: 1, due: 0, averageMasteryPct: 80, delayedRecallPct: 80 },
        skillRetention: {
          status: 'partial',
          reason: 'mystery-partial-code',
          unreconstructableCount: 1,
          reviewsTaken: 4,
          reviewsPassed: 3,
          retentionPct: 75,
        },
        recallHorizons: {
          skills: { status: 'unavailable', reason: 'unknown-skills-error' },
          learn: { status: 'unavailable', reason: 'unknown-learn-error' },
          memory: {
            status: 'partial',
            reason: 'truncated-recall-history',
            horizons: [{ windowDays: 30, reviews: 2, recallPct: 80 }],
          },
        },
        benchmark: {
          status: 'ok',
          protocolId: 'post-extended-battery',
          protocolVersion: 2,
          scorerVersion: 'post-adaptive-v3',
          sessions: 2,
          latestScore: 85,
          deltaFromFirst: 5,
          excludedCount: 0,
          byDomain: {
            'mental-math': { sessions: 2, latestScore: 87, deltaFromFirst: 7 },
            cognitive: { sessions: 2, latestScore: 83, deltaFromFirst: 3 },
          },
        },
        transfer: { status: 'unavailable', reason: 'mystery-transfer-error' },
      },
    }),
    daily: [],
    dailyStatus: { status: 'unavailable', reason: 'unknown-daily-error' },
  });

  const { container } = renderTab();
  await screen.findByText('Extended Battery v2 · Adaptive v3 scorer');

  expect(screen.getAllByText('Mental Math').length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText('Wit & Memory (AI)')).toBeTruthy();
  expect(screen.getByText('Rhetoric')).toBeTruthy();
  expect(screen.getByText('Custom Domain Slug')).toBeTruthy();
  expect(screen.getByText('Future Custom Drill')).toBeTruthy();
  expect(screen.getAllByText('Applied Numeracy')).toHaveLength(2);
  expect(screen.getByText('Morse')).toBeTruthy();

  const statusTexts = screen.getAllByRole('status').map((el) => el.textContent);
  expect(statusTexts).toContain('Daily activity strip could not be read — the underlying data is temporarily unavailable. This is not zero activity.');
  expect(statusTexts).toContain('Brain Training config could not be read — the underlying data is temporarily unavailable. Enabled/disabled drill states are unknown.');
  expect(statusTexts).toContain('Skill retention is partial — some historical records are incomplete (1 older record could not be rebuilt). Missing history is not zero progress.');
  expect(statusTexts).toContain('Skill review schedule could not be read — the underlying data is temporarily unavailable. This is not zero retention.');
  expect(statusTexts).toContain('Learn recall horizons could not be read — the underlying data is temporarily unavailable. This is not zero progress.');
  expect(statusTexts).toContain('Memory recall checks are partial — older recall history is truncated. Missing history is not zero progress.');
  expect(statusTexts).toContain('Cross-domain transfer could not be read — the underlying data is temporarily unavailable. This is not zero progress.');

  for (const rawToken of [
    'future-config-error',
    'mystery-partial-code',
    'unknown-skills-error',
    'unknown-learn-error',
    'mystery-transfer-error',
    'unknown-daily-error',
    'truncated-recall-history',
    'custom-domain-slug',
    'future-custom-drill',
    'post-extended-battery',
    'post-adaptive-v3',
    'unreconstructable',
  ]) {
    expect(container.textContent).not.toContain(rawToken);
  }
});

it('preserves the loaded dashboard and shows an inline retry alert when manual refresh fails', async () => {
  const initialReport = report({
    status: 'ok',
    completedToday: false,
    adherenceLast30Percent: 67,
    activeDaysLast30: 2,
    activeDaysLast7: 2,
    currentStreak: 1,
    longestStreak: 4,
    learning: {
      status: 'ok',
      minutesLast30: 42,
      domains: [{ domain: 'mental-math', recentScore: 85, priorScore: 75, change: 10, recentDays: 2 }],
      memory: { status: 'ok', items: 2, due: 1, averageMasteryPct: 60 },
      skillRetentionPct: 75,
    },
  });
  const refreshedReport = report({
    status: 'ok',
    completedToday: true,
    adherenceLast30Percent: 73,
    activeDaysLast30: 3,
    activeDaysLast7: 3,
    currentStreak: 2,
    longestStreak: 4,
    learning: {
      status: 'ok',
      minutesLast30: 55,
      domains: [{ domain: 'mental-math', recentScore: 90, priorScore: 75, change: 15, recentDays: 3 }],
      memory: { status: 'ok', items: 2, due: 0, averageMasteryPct: 70 },
      skillRetentionPct: 80,
    },
  });

  getPortosMetrics
    .mockResolvedValueOnce(initialReport)
    .mockRejectedValueOnce(new Error('Server temporarily unreachable'))
    .mockResolvedValueOnce(refreshedReport);

  renderTab();
  expect(await screen.findByText('67%')).toBeTruthy();
  expect(screen.getByText('Mental Math')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Could not refresh PortOS metrics');
  expect(alert.textContent).toContain('Server temporarily unreachable');
  // Existing dashboard remains visible.
  expect(screen.getByText('67%')).toBeTruthy();
  expect(screen.getByText('Mental Math')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('73%')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('renders full ListLoadError on initial load failure when no report exists and recovers on Retry', async () => {
  getPortosMetrics
    .mockRejectedValueOnce(new Error('Network offline'))
    .mockResolvedValueOnce(report({
      status: 'ok',
      completedToday: true,
      adherenceLast30Percent: 80,
      activeDaysLast30: 4,
      activeDaysLast7: 4,
      currentStreak: 4,
      longestStreak: 4,
      learning: { status: 'ok', minutesLast30: 30, domains: [], memory: { status: 'ok', items: 0, due: 0 } },
    }));

  renderTab();
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Could not load PortOS metrics');
  expect(alert.textContent).toContain('Network offline');
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('80%')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('renders partial banners with unreconstructable counts on Memory and New Material alongside aggregate stats', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label);
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 30,
      domains: [],
      memory: {
        status: 'partial',
        reason: 'deleted-history-unreconstructable',
        unreconstructableCount: 4,
        items: 5,
        due: 2,
        averageMasteryPct: 78,
        delayedRecallPct: 65,
      },
      skillRetention: { status: 'ok', retentionPct: 85, reviewsTaken: 4, reviewsPassed: 3 },
      newMaterial: {
        status: 'partial',
        reason: 'truncated-review-history,deleted-history-unreconstructable',
        unreconstructableCount: 3,
        windowDays: 30,
        deckCount: 2,
        totalCards: 40,
        newCards: 10,
        dueCards: 5,
        learnedCards: 25,
        cardsAdded: 6,
        reviews: 18,
        recallPct: 83,
        cardsCheckedAt7Days: 8,
        cardsRetainedAt7Days: 7,
      },
    },
  }));

  const { container } = renderTab();
  await screen.findByText('Cards added');

  expect(statCard('Memory items')).toEqual({ value: '5', hint: '2 due' });
  expect(statCard('Memory mastery')).toEqual({ value: '78%', hint: null });
  expect(statCard('Delayed recall (30 days)')).toEqual({ value: '65%', hint: 'First try on due items' });
  expect(statCard('Cards added')).toEqual({ value: '6', hint: null });
  expect(statCard('Total cards')).toEqual({ value: '40', hint: '10 new · 5 due' });

  const statusTexts = screen.getAllByRole('status').map((el) => el.textContent);
  expect(statusTexts).toContain('Memory items are partial — some deleted history cannot be rebuilt (4 older records could not be rebuilt). Missing history is not zero progress.');
  expect(statusTexts).toContain('New material is partial — older review history is truncated and some deleted history cannot be rebuilt (3 older records could not be rebuilt). Missing history is not zero progress.');
  for (const rawToken of ['deleted-history-unreconstructable', 'truncated-review-history', 'unreconstructable']) {
    expect(container.textContent).not.toContain(rawToken);
  }
});

it('routes all five previously hardcoded unavailable panels through formatUnavailableNotice with role="status"', async () => {
  getPortosMetrics.mockResolvedValue({
    ...report({
      status: 'ok',
      completedToday: false,
      learning: {
        status: 'ok',
        minutesLast30: 12,
        domains: [],
        memory: { status: 'unavailable', reason: 'memory-items-read-failed' },
        skillRetention: { status: 'unavailable', reason: 'truncated-review-history' },
        newMaterial: { status: 'unavailable', reason: 'incomplete-review-history,deleted-history-unreconstructable,incomplete-review-history' },
      },
    }),
    creativeCommissions: { status: 'unavailable', reason: 'creative-read-failed' },
  });

  const view = renderTab();
  const statusTexts = (await screen.findAllByRole('status')).map((el) => el.textContent);
  expect(statusTexts).toContain('Memory items could not be read — the memory items store could not be read. This is not zero progress.');
  expect(statusTexts).toContain('Skill retention could not be read — older review history is truncated. This is not zero progress.');
  expect(statusTexts).toContain('Learn cards could not be read — review history is incomplete and deleted history cannot be rebuilt. This is not zero progress.');
  expect(statusTexts).toContain('Creative commissions could not be read — creative commission data could not be loaded. This is not zero activity.');
  for (const rawToken of ['memory-items-read-failed', 'truncated-review-history', 'incomplete-review-history', 'deleted-history-unreconstructable', 'creative-read-failed']) {
    expect(view.container.textContent).not.toContain(rawToken);
  }
  view.unmount();

  // Learning-level unavailable banner also uses formatUnavailableNotice with role="status".
  getPortosMetrics.mockResolvedValue({
    ...report({
      status: 'ok',
      completedToday: false,
      learning: { status: 'unavailable', reason: 'post-progress-read-failed' },
    }),
    creativeCommissions: { status: 'unavailable', reason: 'creative-read-failed' },
  });

  const learningView = renderTab();
  const learningStatusTexts = (await screen.findAllByRole('status')).map((el) => el.textContent);
  expect(learningStatusTexts).toContain('Learning progress could not be read — progress data could not be loaded. This is not zero progress.');
  expect(learningStatusTexts).toContain('Creative commissions could not be read — creative commission data could not be loaded. This is not zero activity.');
  expect(learningView.container.textContent).not.toContain('post-progress-read-failed');
});

it('translates incomplete-review-history, truncated-koch-level-history, and deduplicated compound reasons without generic fallback', async () => {
  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: true,
    learning: {
      status: 'ok',
      minutesLast30: 20,
      domains: [],
      memory: { status: 'ok', items: 1, due: 0, averageMasteryPct: 90, delayedRecallPct: 90 },
      skillRetention: {
        status: 'partial',
        reason: 'incomplete-review-history, incomplete-review-history',
        unreconstructableCount: 1,
        reviewsTaken: 2,
        reviewsPassed: 2,
        retentionPct: 100,
      },
      recallHorizons: {
        skills: { status: 'unavailable', reason: 'truncated-koch-level-history' },
        learn: {
          status: 'partial',
          reason: 'incomplete-review-history,deleted-history-unreconstructable,post-cutoff-mutation',
          unreconstructableCount: 2,
          windowDays: 30,
          intervals: [{ intervalDays: 1, cards: 1, reviews: 1, passed: 1, recallPct: 100 }],
        },
        memory: { status: 'ok', horizons: [{ windowDays: 30, reviews: 1, recallPct: 90 }] },
      },
    },
  }));

  const { container } = renderTab();
  const statusTexts = (await screen.findAllByRole('status')).map((el) => el.textContent);
  expect(statusTexts).toContain('Skill retention is partial — some review history is incomplete (1 older record could not be rebuilt). Missing history is not zero progress.');
  expect(statusTexts).toContain('Skill review schedule could not be read — Koch level history is truncated. This is not zero retention.');
  expect(statusTexts).toContain('Learn recall horizons are partial — some review history is incomplete, some deleted history cannot be rebuilt, and some records changed after the report cutoff (2 older records could not be rebuilt). Missing history is not zero progress.');
  for (const rawToken of ['incomplete-review-history', 'truncated-koch-level-history', 'deleted-history-unreconstructable', 'post-cutoff-mutation']) {
    expect(container.textContent).not.toContain(rawToken);
  }
});

it('distinguishes Morse historical Koch level gaps from config errors in difficulty ladder hints', async () => {
  const statCard = (label) => {
    const labelEl = screen.getByText(label, { selector: 'div' });
    return {
      value: labelEl.nextSibling?.textContent,
      hint: labelEl.nextSibling?.nextSibling?.textContent ?? null,
    };
  };

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: false,
    learning: {
      status: 'ok',
      minutesLast30: 0,
      domains: [],
      drills: [{ drill: 'morse-copy', recentScore: 80, priorScore: null, change: null, recentDays: 1 }],
      difficulty: {
        morse: { status: 'unavailable', reason: 'untracked-koch-level-history', level: null, maxLevel: null, levelSet: null },
      },
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
    },
  }));
  const untrackedView = renderTab();
  await screen.findByText('Difficulty ladders');
  expect(statCard('Morse')).toEqual({ value: '—', hint: 'Koch history untracked' });
  expect(untrackedView.container.textContent).not.toContain('Config unavailable');
  untrackedView.unmount();

  getPortosMetrics.mockResolvedValue(report({
    status: 'ok',
    completedToday: false,
    learning: {
      status: 'ok',
      minutesLast30: 0,
      domains: [],
      drills: [{ drill: 'morse-copy', recentScore: 80, priorScore: null, change: null, recentDays: 1 }],
      difficulty: {
        morse: { status: 'unavailable', reason: 'truncated-koch-level-history', level: null, maxLevel: null, levelSet: null },
      },
      memory: { status: 'ok', items: 0, due: 0, averageMasteryPct: null },
    },
  }));
  const truncatedView = renderTab();
  await screen.findByText('Difficulty ladders');
  expect(statCard('Morse')).toEqual({ value: '—', hint: 'Koch history truncated' });
  expect(truncatedView.container.textContent).not.toContain('Config unavailable');
  truncatedView.unmount();
});
