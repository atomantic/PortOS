import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import LearningTab from './LearningTab';

const api = vi.hoisted(() => ({
  getCosLearningDashboard: vi.fn(),
  getReviewerVerdictStats: vi.fn(),
  backfillCosLearning: vi.fn(),
}));

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    },
    off: (event, handler) => handlers.get(event)?.delete(handler),
    emit: vi.fn(),
    receive: (event, payload) => handlers.get(event)?.forEach(handler => handler(payload)),
  };
});

vi.mock('../../../services/apiAgents.js', () => ({
  getCosLearningDashboard: api.getCosLearningDashboard,
  backfillCosLearning: api.backfillCosLearning,
}));
vi.mock('../../../services/apiReview.js', () => ({ getReviewerVerdictStats: api.getReviewerVerdictStats }));
vi.mock('../../../services/socket', () => ({ default: socket }));
vi.mock('../../ui/Toast');

const dashboard = {};

const renderTab = () => render(<MemoryRouter><LearningTab /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  dashboard.totals = { completed: 12, succeeded: 10, failed: 2, successRate: 83, avgDurationMin: 1 };
  dashboard.tasks = [];
  dashboard.feedback = { total: 0 };
  dashboard.reviewerVerdicts = { runs: 0, reports: 0, byReviewer: [], bySize: [] };
  api.getCosLearningDashboard.mockImplementation(async () => ({ ...dashboard }));
  api.getReviewerVerdictStats.mockImplementation(async () => dashboard.reviewerVerdicts);
});

describe('LearningTab failed reads', () => {
  // A failed summary read used to say "No learning data available yet" and offer
  // Backfill History, as if the install had never recorded a completed task.
  it('shows Retry and hides empty-state controls when the first read fails', async () => {
    api.getCosLearningDashboard.mockRejectedValueOnce(new Error('Synthetic learning failure'));
    renderTab();

    expect(await screen.findByText('Could not load learning analytics')).toBeInTheDocument();
    expect(screen.queryByText('No learning data available yet.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Backfill History/ })).not.toBeInTheDocument();
    expect(api.getCosLearningDashboard).toHaveBeenCalledWith({ silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    expect(screen.queryByText('Could not load learning analytics')).not.toBeInTheDocument();
  });

  it('names a failed section while keeping the rest of the dashboard visible', async () => {
    api.getCosLearningDashboard.mockResolvedValueOnce({ ...dashboard, feedback: null });
    renderTab();

    expect(await screen.findByText(/Could not load some learning sections \(feedback\)/)).toBeInTheDocument();
    expect(screen.getByText('Tasks Analyzed')).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    expect(screen.queryByText(/Could not load some learning sections/)).not.toBeInTheDocument();
  });

  it('uses one dashboard request per load and keeps the snapshot on refresh failure', async () => {
    renderTab();
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    expect(api.getCosLearningDashboard).toHaveBeenCalledTimes(1);
    expect(api.getReviewerVerdictStats).not.toHaveBeenCalled();

    api.getCosLearningDashboard.mockRejectedValueOnce(new Error('Synthetic refresh failure'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Could not load learning analytics')).toBeInTheDocument();
    expect(screen.getByText('Tasks Analyzed')).toBeInTheDocument();
    expect(api.getCosLearningDashboard).toHaveBeenCalledTimes(2);
    expect(api.getReviewerVerdictStats).not.toHaveBeenCalled();
  });

  it('re-reads the dashboard when learning data changes and keeps the last good one on a failed re-read', async () => {
    renderTab();
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    expect(api.getCosLearningDashboard).toHaveBeenCalledTimes(1);

    dashboard.totals = { completed: 13, succeeded: 11, failed: 2, successRate: 85, avgDurationMin: 1 };
    await act(async () => { socket.receive('cos:learning:changed', {}); });
    expect(api.getCosLearningDashboard).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('13')).toBeInTheDocument();

    api.getCosLearningDashboard.mockRejectedValueOnce(new Error('Synthetic refresh failure'));
    await act(async () => { socket.receive('cos:learning:changed', {}); });
    expect(await screen.findByText('Could not load learning analytics')).toBeInTheDocument();
    expect(screen.getByText('13')).toBeInTheDocument();
  });

  it('reloads the dashboard once after backfilling history', async () => {
    api.getCosLearningDashboard.mockResolvedValueOnce({
      ...dashboard, totals: { completed: 0 },
    });
    api.backfillCosLearning.mockResolvedValueOnce({ success: true });
    renderTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Backfill History' }));
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    expect(api.backfillCosLearning).toHaveBeenCalledTimes(1);
    expect(api.getCosLearningDashboard).toHaveBeenCalledTimes(2);
    expect(api.getReviewerVerdictStats).not.toHaveBeenCalled();
  });

  // StrictMode mounts twice, so two batches overlap; the older one failing after
  // the newer one succeeded must not replace the loaded view with an error.
  it('ignores an older batch that fails after a newer one loaded', async () => {
    let failFirst;
    api.getCosLearningDashboard
      .mockImplementationOnce(() => new Promise((_, reject) => { failFirst = reject; }))
      .mockResolvedValueOnce({ ...dashboard });
    render(<StrictMode><MemoryRouter><LearningTab /></MemoryRouter></StrictMode>);

    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    await act(async () => failFirst(new Error('Synthetic stale failure')));
    expect(screen.getByText('Tasks Analyzed')).toBeInTheDocument();
    expect(screen.queryByText('Could not load learning analytics')).not.toBeInTheDocument();
  });
});

describe('LearningTab task table', () => {
  const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const task = (taskType, overrides = {}) => ({
    taskType, completed: 8, succeeded: 6, failed: 2, successRate: 75, rateSource: 'lifetime', windowedCompleted: 0,
    avgDurationMs: 60000, p80DurationMs: 90000, maxDurationMs: 120000, lastCompleted: daysAgo(1),
    lastFailure: null, errors: [], ...overrides,
  });

  it('lists types run in the last 30 days and keeps the others behind Show older', async () => {
    dashboard.tasks = [
      task('example-fresh'),
      task('example-stale', { lastCompleted: daysAgo(31) }),
      task('example-undated', { lastCompleted: null }),
    ];
    renderTab();

    expect(await screen.findByRole('button', { name: 'example-fresh' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'example-stale' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'example-undated' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show older (2)' }));
    expect(screen.getByRole('button', { name: 'example-stale' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'example-undated' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Hide older' }));
    expect(screen.queryByRole('button', { name: 'example-stale' })).not.toBeInTheDocument();
  });

  it('says so when nothing ran recently', async () => {
    dashboard.tasks = [task('example-stale', { lastCompleted: daysAgo(45) })];
    renderTab();

    expect(await screen.findByText('No task type has run in the last 30 days.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show older (1)' })).toBeInTheDocument();
  });

  it('shows the recent rate, both times and the last failure, with the rest in the row details', async () => {
    dashboard.tasks = [task('example-task', {
      completed: 200, successRate: 0, rateSource: 'windowed', windowedCompleted: 6,
      lastFailure: { category: 'timeout', at: daysAgo(2), message: 'Example failure message', provider: 'example-provider', model: 'example-model' },
      errors: [{ category: 'timeout', count: 3, notCounted: 1 }],
    })];
    renderTab();

    const table = within(await screen.findByRole('table', { name: 'Run statistics by task type' }));
    table.getAllByRole('columnheader').forEach(column => expect(column).toHaveAttribute('scope', 'col'));
    const row = within(table.getByRole('rowheader', { name: 'example-task' }).closest('tr'));
    for (const text of ['200', '0%', 'of 6 recent runs', '1m 0s', '2m 0s', 'timeout']) {
      expect(row.getByText(text)).toBeInTheDocument();
    }
    expect(screen.queryByText('Example failure message')).not.toBeInTheDocument();

    const toggle = row.getByRole('button', { name: 'example-task' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Example failure message')).toBeInTheDocument();
    expect(screen.getByText('timeout × 3 (1 outage, not counted)')).toBeInTheDocument();
  });

  it('never presents an unrecorded failure reason as no failure', async () => {
    dashboard.tasks = [task('example-task', { avgDurationMs: null, maxDurationMs: null })];
    renderTab();

    const row = within((await screen.findByRole('rowheader', { name: 'example-task' })).closest('tr'));
    expect(row.getByText('Not recorded')).toBeInTheDocument();
    expect(row.getAllByText('—')).toHaveLength(2);
  });
});

describe('LearningTab reviewer verdicts', () => {
  it('shows clean rate per reviewer and per diff size once runs recorded verdicts', async () => {
    dashboard.reviewerVerdicts = {
      runs: 3, reports: 4,
      byReviewer: [{ reviewer: 'codex', reports: 4, clean: 1, findings: 3, cleanRate: 25, runs: 3, avgRounds: 1.3 }],
      bySize: [
        { bucket: 'xs', label: '0-20 lines', reports: 1, clean: 1, findings: 0, cleanRate: 100 },
        { bucket: 'm', label: '101-500 lines', reports: 3, clean: 0, findings: 3, cleanRate: 0 },
        { bucket: 'unknown', label: 'Size not reported', reports: 0, clean: 0, findings: 0, cleanRate: null },
      ],
    };
    renderTab();

    expect(await screen.findByText('Reviewer Verdicts')).toBeInTheDocument();
    expect(screen.getByText('codex')).toBeInTheDocument();
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(screen.getByText('101-500 lines')).toBeInTheDocument();
    expect(screen.queryByText('Size not reported')).not.toBeInTheDocument();
  });

  it('re-reads the aggregate when a run records a verdict while the tab is open', async () => {
    renderTab();
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    expect(screen.queryByText('Reviewer Verdicts')).not.toBeInTheDocument();

    dashboard.reviewerVerdicts = {
      runs: 1, reports: 1,
      byReviewer: [{ reviewer: 'codex', reports: 1, clean: 0, findings: 1, cleanRate: 0, runs: 1, avgRounds: 1 }],
      bySize: [{ bucket: 's', label: '21-100 lines', reports: 1, clean: 0, findings: 1, cleanRate: 0 }],
    };
    await act(async () => { socket.receive('cos:reviewer-verdict:recorded', { agentId: 'agent-example', reviewer: 'codex', verdict: 'findings' }); });

    expect(await screen.findByText('Reviewer Verdicts')).toBeInTheDocument();
    expect(screen.getByText('21-100 lines')).toBeInTheDocument();
    expect(api.getReviewerVerdictStats).toHaveBeenLastCalledWith({ silent: true });
  });

  it('re-reads after a reconnect, and a failed re-read keeps the last aggregate and names the section', async () => {
    const recorded = {
      runs: 1, reports: 1,
      byReviewer: [{ reviewer: 'codex', reports: 1, clean: 1, findings: 0, cleanRate: 100, runs: 1, avgRounds: 1 }],
      bySize: [{ bucket: 'xs', label: '0-20 lines', reports: 1, clean: 1, findings: 0, cleanRate: 100 }],
    };
    renderTab();
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();

    dashboard.reviewerVerdicts = recorded;
    await act(async () => { socket.receive('connect'); });
    expect(await screen.findByText('Reviewer Verdicts')).toBeInTheDocument();

    api.getReviewerVerdictStats.mockRejectedValueOnce(new Error('Synthetic verdict failure'));
    await act(async () => { socket.receive('cos:reviewer-verdict:recorded', { agentId: 'agent-example', reviewer: 'codex', verdict: 'clean' }); });
    expect(await screen.findByText(/Could not load some learning sections \(reviewer verdicts\)/)).toBeInTheDocument();
    expect(screen.getByText('Reviewer Verdicts')).toBeInTheDocument();

    await act(async () => { socket.receive('cos:reviewer-verdict:recorded', { agentId: 'agent-example', reviewer: 'codex', verdict: 'clean' }); });
    expect(screen.queryByText(/Could not load some learning sections/)).not.toBeInTheDocument();
  });

  it('shows recorded verdicts even before task learning has completed tasks, and names unreadable runs', async () => {
    dashboard.totals = { completed: 0, succeeded: 0, failed: 0, successRate: 0 };
    dashboard.reviewerVerdicts = {
      runs: 1, reports: 1, unreadableRuns: 2,
      byReviewer: [{ reviewer: 'codex', reports: 1, clean: 1, findings: 0, cleanRate: 100, runs: 1, avgRounds: 1 }],
      bySize: [{ bucket: 'xs', label: '0-20 lines', reports: 1, clean: 1, findings: 0, cleanRate: 100 }],
    };
    renderTab();

    expect(await screen.findByText('No learning data available yet.')).toBeInTheDocument();
    expect(screen.getByText('Reviewer Verdicts')).toBeInTheDocument();
    expect(screen.getByText(/2 archived runs could not be read/)).toBeInTheDocument();
  });

  it('keeps a newer socket verdict when the dashboard resolves later', async () => {
    let finishDashboard;
    api.getCosLearningDashboard.mockImplementationOnce(() => new Promise(resolve => {
      finishDashboard = resolve;
    }));
    renderTab();

    api.getReviewerVerdictStats.mockResolvedValueOnce({
      runs: 1, reports: 1,
      byReviewer: [{ reviewer: 'latest-reviewer', reports: 1, clean: 1, findings: 0, cleanRate: 100, runs: 1, avgRounds: 1 }],
      bySize: [],
    });
    await act(async () => socket.receive('cos:agents:changed', {}));
    await act(async () => finishDashboard({ ...dashboard }));
    expect(screen.getByText('latest-reviewer')).toBeInTheDocument();
  });

  it('re-reads reviewer verdicts when agent runs change', async () => {
    renderTab();
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    const initialReads = api.getReviewerVerdictStats.mock.calls.length;

    await act(async () => { socket.receive('cos:agents:changed', {}); });
    expect(api.getReviewerVerdictStats).toHaveBeenCalledTimes(initialReads + 1);
  });

  it('shows no panel when no run has recorded a verdict', async () => {
    renderTab();
    expect(await screen.findByText('Tasks Analyzed')).toBeInTheDocument();
    expect(screen.queryByText('Reviewer Verdicts')).not.toBeInTheDocument();
  });
});

it('uses h2/h3 heading hierarchy and accessible table captions and scopes in ReviewerVerdictSummary', async () => {
  dashboard.reviewerVerdicts = {
    runs: 1,
    reports: 1,
    byReviewer: [{ reviewer: 'codex', reports: 1, clean: 1, findings: 0, cleanRate: 100, runs: 1, avgRounds: 1 }],
    bySize: [{ bucket: 'xs', label: '0-20 lines', reports: 1, clean: 1, findings: 0, cleanRate: 100 }],
  };
  renderTab();
  await screen.findByText('Tasks Analyzed');

  expect(screen.getByRole('heading', { level: 2, name: 'Learning Analytics' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 3, name: 'Reviewer Verdicts' })).toBeInTheDocument();

  const byReviewer = within(screen.getByRole('table', { name: 'Reviewer clean rates by reviewer' }));
  expect(byReviewer.getAllByRole('columnheader')).toHaveLength(4);
  byReviewer.getAllByRole('columnheader').forEach((col) => expect(col).toHaveAttribute('scope', 'col'));
  expect(byReviewer.getByRole('rowheader', { name: 'codex' })).toHaveAttribute('scope', 'row');

  const bySize = within(screen.getByRole('table', { name: 'Reviewer clean rates by diff size' }));
  expect(bySize.getAllByRole('columnheader')).toHaveLength(3);
  bySize.getAllByRole('columnheader').forEach((col) => expect(col).toHaveAttribute('scope', 'col'));
  expect(bySize.getByRole('rowheader', { name: '0-20 lines' })).toHaveAttribute('scope', 'row');
});
