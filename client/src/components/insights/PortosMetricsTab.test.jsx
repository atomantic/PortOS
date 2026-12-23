import { render, screen } from '@testing-library/react';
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
  expect(screen.getByText('POST not done today')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Start POST' }).getAttribute('href')).toBe('/post/launcher');
  expect(screen.getByText('+20')).toBeTruthy();
  expect(screen.getByRole('img', { name: 'POST used on 1 of the last 2 days' })).toBeTruthy();
  expect(screen.getByText('50%')).toBeTruthy();
});

it('never shows an unreadable POST history as zero activity', async () => {
  getPortosMetrics.mockResolvedValue(report({ status: 'unavailable', reason: 'post-read-failed' }));
  renderTab();
  expect(await screen.findByText(/could not be read \(post-read-failed\)/)).toBeTruthy();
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
