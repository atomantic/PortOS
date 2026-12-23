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
