import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, fn) => { if (!socketHandlers.has(event)) socketHandlers.set(event, new Set()); socketHandlers.get(event).add(fn); },
    off: (event, fn) => socketHandlers.get(event)?.delete(fn),
    emit: vi.fn(),
    connected: true,
  },
}));
const emitRun = async (payload) => act(async () => {
  for (const fn of socketHandlers.get('html-page-run:changed') || []) fn(payload);
});

const api = vi.hoisted(() => ({
  listHtmlPageRuns: vi.fn(),
  getHtmlPageRun: vi.fn(),
  listCodeAnimationTasks: vi.fn(),
  startCodeAnimationTask: vi.fn(),
  patchSettingsSlice: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock('../../services/apiCodeAnimation.js', () => ({
  listCodeAnimationTasks: api.listCodeAnimationTasks,
  startCodeAnimationTask: api.startCodeAnimationTask,
}));
vi.mock('../../services/apiHtmlPages.js', () => ({ listHtmlPageRuns: api.listHtmlPageRuns, getHtmlPageRun: api.getHtmlPageRun }));
vi.mock('../../services/apiSystem.js', () => ({
  patchSettingsSlice: api.patchSettingsSlice,
  getSettings: api.getSettings,
}));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { MemoryRouter } from '../../lib/router/index.js';
import BenchmarkTaskPanel from './BenchmarkTaskPanel';

const renderPanel = (props) => render(<MemoryRouter><BenchmarkTaskPanel {...props} /></MemoryRouter>);

const catalog = {
  providerPolicy: 'local-free',
  tasks: [
    { id: 'story-baseline-v4', label: 'The Last Resort: fixed benchmark', summary: 'Locked brief.', acceptsSeed: false, assetMode: 'music', storyChallenge: 'last-resort' },
    { id: 'story-last-resort-variations-v3', label: 'The Last Resort: variations', summary: 'Each model writes a variation.', acceptsSeed: true, assetMode: 'music', storyChallenge: 'last-resort-variations' },
  ],
};

describe('BenchmarkTaskPanel', () => {
  it('queues the fixed benchmark on the selected provider and shows the variation seed only for that task', async () => {
    api.listCodeAnimationTasks.mockResolvedValue(catalog);
    api.listHtmlPageRuns.mockResolvedValue([]);
    api.startCodeAnimationTask.mockResolvedValue({ runs: [{ id: 'run-1' }], task: { label: 'The Last Resort: fixed benchmark' } });
    const user = userEvent.setup();
    renderPanel({ providerId: 'codex', model: 'gpt-5.6-terra', effort: 'high' });
    expect(await screen.findByRole('heading', { name: 'Benchmark task' })).toBeTruthy();
    expect(screen.getByText(/30, 60, 90 or 150 seconds/i)).toBeTruthy();
    expect(screen.queryByLabelText(/Variation seed/)).toBeNull();
    await user.selectOptions(screen.getByLabelText('Task'), 'story-last-resort-variations-v3');
    expect(screen.getByLabelText(/Variation seed/)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('Task'), 'story-baseline-v4');
    expect(screen.getByLabelText('Length')).toHaveProperty('value', '30');
    await user.selectOptions(screen.getByLabelText('Length'), '90');
    await user.selectOptions(screen.getByLabelText('This run'), 'allow-paid');
    await user.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(api.startCodeAnimationTask).toHaveBeenCalledWith({
      taskId: 'story-baseline-v4',
      durationSec: 90,
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra', effort: 'high' }],
      providerPolicy: 'allow-paid',
    }, { silent: true });
  });

  it('shows a queued benchmark run on the page and follows it to completion over the socket', async () => {
    const queued = { id: 'run-1', status: 'queued', modelId: 'example-model', route: { providerName: 'Example CLI' }, storyChallenge: 'last-resort', pageCount: 1, progress: { done: 0, total: 1 }, createdAt: new Date().toISOString() };
    api.listCodeAnimationTasks.mockResolvedValue(catalog);
    api.listHtmlPageRuns.mockResolvedValue([
      // Another bench's run and a finished benchmark run from earlier are not this page's live work.
      { id: 'other', status: 'generating', modelId: 'other-model', pageCount: 3, progress: { done: 1, total: 3 } },
      { id: 'old', status: 'complete', modelId: 'old-model', storyChallenge: 'last-resort', pageCount: 1 },
    ]);
    api.startCodeAnimationTask.mockResolvedValue({ runs: [queued], task: { label: 'The Last Resort: fixed benchmark' } });
    const user = userEvent.setup();
    renderPanel({ providerId: 'codex', model: 'example-model' });
    await screen.findByRole('heading', { name: 'Benchmark task' });
    expect(screen.queryByText('Benchmark runs')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Run benchmark' }));
    const row = (await screen.findByText('Example CLI · example-model')).closest('li');
    expect(within(row).getByText('Queued')).toBeTruthy();
    expect(screen.queryByText('other-model')).toBeNull();
    expect(screen.queryByText(/old-model/)).toBeNull();
    expect(screen.getByRole('link', { name: /Open gallery/ }).getAttribute('href')).toBe('/code-animation/gallery');

    api.getHtmlPageRun.mockResolvedValue({ ...queued, status: 'generating', startedAt: new Date().toISOString(), prompts: ['big'] });
    await emitRun({ id: 'run-1' });
    expect(await within(row).findByText(/^Generating/)).toBeTruthy();

    api.getHtmlPageRun.mockResolvedValue({ ...queued, status: 'complete', detail: { verdict: 'failed' }, finishedAt: new Date().toISOString() });
    await emitRun({ id: 'run-1' });
    // Same verdict label HTML Pages shows for this run.
    expect(await within(row).findByText('No usable pages')).toBeTruthy();
    // Events read the one changed run; the full history is read only on load.
    expect(api.listHtmlPageRuns).toHaveBeenCalledTimes(1);
    expect(api.getHtmlPageRun).toHaveBeenCalledTimes(2);
    await emitRun({ id: 'other' });
    expect(api.getHtmlPageRun).toHaveBeenCalledTimes(2);
  });
});
