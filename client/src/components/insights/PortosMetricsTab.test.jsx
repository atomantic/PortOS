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

  getPortosMetrics.mockResolvedValue(report({ ...post, funnel: { status: 'unavailable' } }));
  renderTab();
  expect(await screen.findByText(/funnel could not be read/)).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});
