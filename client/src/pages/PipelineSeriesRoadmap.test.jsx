import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { analyzeSeriesEditorial, getIssueEditorial, getSeriesEditorial } from '../services/apiPipeline.js';
import { MockEventSource, lastEventSource } from '../test/mockEventSource';
import PipelineSeriesRoadmap from './PipelineSeriesRoadmap';

vi.mock('../services/apiPipeline.js', async (importOriginal) => ({
  ...await importOriginal(),
  analyzeSeriesEditorial: vi.fn(),
  getIssueEditorial: vi.fn(),
  getPipelineSeries: vi.fn(async () => ({ name: 'The short series' })),
  getSeriesEditorial: vi.fn(),
  getSeriesEditorialStatus: vi.fn(async () => ({ active: false })),
  getSeriesJudge: vi.fn(async () => ({ scores: [] })),
}));
vi.mock('../components/pipeline/ReaderPanelView', () => ({ default: () => <h2>Panel results</h2> }));
vi.mock('../components/pipeline/ComparativeRankView', () => ({ default: () => <h2>Comparative rankings</h2> }));

const issue = { issueId: 'issue-1', label: '#1', title: 'First issue', hasContent: true };
const coverage = { analyzed: 0, total: 1, withContent: 1, stale: 0, noContent: 0 };
const analyzed = { ...issue, analyzed: true, analyzedAt: '2026-03-01T12:00:00Z' };
const aggregate = { coverage: { ...coverage, analyzed: 1 }, roadmap: [analyzed] };
const path = '/pipeline/series/series-1/roadmap';

beforeEach(() => {
  vi.clearAllMocks();
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
  getSeriesEditorial.mockResolvedValue(aggregate);
  getIssueEditorial.mockResolvedValue({ sections: [{ label: 'Opening beat', tension: 15, valence: 2 }] });
  analyzeSeriesEditorial.mockResolvedValue({});
});

afterEach(() => vi.unstubAllGlobals());

function mountRoadmap(search = '') {
  const router = createMemoryRouter(
    [{ path: '/pipeline/series/:seriesId/roadmap', element: <PipelineSeriesRoadmap /> }],
    { initialEntries: [path + search] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

it('opens deep-linked tabs and preserves unrelated URL parameters when switching views', async () => {
  const router = mountRoadmap('?tab=panel&view=compact');
  expect(await screen.findByRole('heading', { name: 'Panel results' })).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Reader Panel' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.queryByRole('button', { name: 'Re-run all' })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('tab', { name: 'Rankings' }));
  expect(screen.getByRole('heading', { name: 'Comparative rankings' })).toBeVisible();
  expect(new URLSearchParams(router.state.location.search).get('tab')).toBe('rank');
  fireEvent.click(screen.getByRole('tab', { name: 'Reader Map' }));
  expect(router.state.location.search).toBe('?view=compact');
  expect(screen.getByRole('heading', { name: 'Per-issue reader journey' })).toBeVisible();

  await act(() => router.navigate(path + '?tab=unknown'));
  expect(screen.getByRole('tab', { name: 'Reader Map' })).toHaveAttribute('aria-selected', 'true');
});

it('fetches editorial sections only on expansion and refreshes detail when the snapshot changes', async () => {
  getIssueEditorial.mockRejectedValueOnce(new Error('Detail offline'))
    .mockResolvedValueOnce({ sections: [{ label: 'Opening beat', tension: 15, valence: 2 }] })
    .mockResolvedValueOnce({ sections: [{ label: 'Revised beat', tension: 25, valence: -2 }] });
  mountRoadmap();
  const row = await screen.findByRole('button', { name: /First issue/ });
  expect(getIssueEditorial).not.toHaveBeenCalled();
  fireEvent.click(row);
  expect(await screen.findByText('No section detail available.')).toBeVisible();
  fireEvent.click(row);
  fireEvent.click(row);
  expect(await screen.findByText('1. Opening beat')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Re-run all' }));
  await screen.findByRole('button', { name: /Analyzing.*cancel/i });
  await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
  getSeriesEditorial.mockResolvedValueOnce({
    ...aggregate, roadmap: [{ ...analyzed, analyzedAt: '2026-03-01T13:00:00Z' }],
  });
  act(() => lastEventSource().emit({ type: 'complete' }));
  expect(await screen.findByText('1. Revised beat')).toBeVisible();
  expect(screen.queryByText('1. Opening beat')).not.toBeInTheDocument();
  expect(getIssueEditorial).toHaveBeenLastCalledWith(issue.issueId, { silent: true });
});

it('streams batch progress and reloads coverage when analysis completes', async () => {
  getSeriesEditorial.mockResolvedValueOnce({ coverage, roadmap: [issue] });
  mountRoadmap();
  const start = await screen.findByRole('button', { name: 'Run analysis' });
  await waitFor(() => expect(start).toBeEnabled());
  expect(screen.getByRole('button', { name: /First issue/ })).toBeDisabled();
  expect(MockEventSource.instances).toHaveLength(0);

  fireEvent.click(start);
  await screen.findByRole('button', { name: /Analyzing.*cancel/i });
  await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
  const stream = lastEventSource();
  expect(analyzeSeriesEditorial).toHaveBeenCalledExactlyOnceWith('series-1', { force: true }, { silent: true });
  expect(stream.url).toBe('/api/pipeline/series/series-1/editorial/analyze/progress');
  act(() => stream.emit({ type: 'progress', done: 1, total: 1 }));
  expect(screen.getByRole('button', { name: /Analyzing 1\/1.*cancel/i })).toBeVisible();
  act(() => stream.emit({ type: 'complete' }));

  expect(await screen.findByText('1/1 analyzed')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Re-run all' })).toBeEnabled();
  expect(stream.closed).toBe(true);
  expect(getSeriesEditorial).toHaveBeenCalledTimes(2);
});
