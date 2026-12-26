import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CODE_ANIMATION_BEAT_VIDEO } from '../../../../server/lib/codeAnimation/benchmarkCatalog.js';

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
  getHtmlPageRunSummary: vi.fn(),
  listCodeAnimationTasks: vi.fn(),
  startCodeAnimationTask: vi.fn(),
  patchSettingsSlice: vi.fn(),
  getSettings: vi.fn(),
  listHtmlStoryTasks: vi.fn(async () => ({ builtIn: [], tasks: [] })),
  createHtmlStoryTask: vi.fn(),
  updateHtmlStoryTask: vi.fn(),
  deleteHtmlStoryTask: vi.fn(),
}));

vi.mock('../../services/apiCodeAnimation.js', () => ({
  listCodeAnimationTasks: api.listCodeAnimationTasks,
  startCodeAnimationTask: api.startCodeAnimationTask,
}));
vi.mock('../../services/apiHtmlPages.js', () => ({
  listHtmlPageRuns: api.listHtmlPageRuns,
  getHtmlPageRunSummary: api.getHtmlPageRunSummary,
  listHtmlStoryTasks: api.listHtmlStoryTasks,
  createHtmlStoryTask: api.createHtmlStoryTask,
  updateHtmlStoryTask: api.updateHtmlStoryTask,
  deleteHtmlStoryTask: api.deleteHtmlStoryTask,
}));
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
    { id: 'story-baseline-v5', label: 'The Last Resort: fixed benchmark', summary: 'Locked brief.', acceptsSeed: false, assetMode: 'music', storyChallenge: 'last-resort' },
    { id: 'story-last-resort-variations-v4', label: 'The Last Resort: variations', summary: 'Each model writes a variation.', acceptsSeed: true, assetMode: 'music', storyChallenge: 'last-resort-variations' },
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
    await user.selectOptions(screen.getByLabelText('Task'), 'story-last-resort-variations-v4');
    expect(screen.getByLabelText(/Variation seed/)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('Task'), 'story-baseline-v5');
    expect(screen.getByLabelText('Length')).toHaveProperty('value', '30');
    await user.selectOptions(screen.getByLabelText('Length'), '90');
    await user.selectOptions(screen.getByLabelText('This run'), 'allow-paid');
    await user.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(api.startCodeAnimationTask).toHaveBeenCalledWith({
      taskId: 'story-baseline-v5',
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

    api.getHtmlPageRunSummary.mockResolvedValue({ ...queued, status: 'generating', startedAt: new Date().toISOString(), prompts: ['big'] });
    await emitRun({ id: 'run-1' });
    expect(await within(row).findByText(/^Generating/)).toBeTruthy();

    api.getHtmlPageRunSummary.mockResolvedValue({ ...queued, status: 'complete', detail: { verdict: 'failed' }, finishedAt: new Date().toISOString() });
    await emitRun({ id: 'run-1' });
    // Same verdict label HTML Pages shows for this run.
    expect(await within(row).findByText('No usable pages')).toBeTruthy();
    // Events read the one changed run; the full history is read only on load.
    expect(api.listHtmlPageRuns).toHaveBeenCalledTimes(1);
    expect(api.getHtmlPageRunSummary).toHaveBeenCalledTimes(2);
    await emitRun({ id: 'other' });
    expect(api.getHtmlPageRunSummary).toHaveBeenCalledTimes(2);
  });

  it('selects the music video from the library and queues its chosen length without a seed', async () => {
    const id = 'story-beat-video-v2';
    const task = { ...CODE_ANIMATION_BEAT_VIDEO, assetMode: 'pure-code', acceptsSeed: false };
    api.listCodeAnimationTasks.mockResolvedValueOnce({ ...catalog, tasks: [...catalog.tasks, task] });
    api.listHtmlStoryTasks.mockResolvedValueOnce({
      builtIn: [{ id: 'story-beat-video-v2-75s', mode: 'fixed', durationSec: 75, label: 'Beat-aware music video (45–90 s)', brief: 'Write music and picture in code.' }],
      tasks: [],
    });
    api.listHtmlPageRuns.mockResolvedValueOnce([]);
    api.startCodeAnimationTask.mockResolvedValueOnce({ runs: [], task });
    const user = userEvent.setup();
    renderPanel({ providerId: 'example' });
    await screen.findByRole('option', { name: task.label });
    await user.selectOptions(screen.getByLabelText('Task'), 'story-last-resort-variations-v4');
    await user.type(screen.getByLabelText(/Variation seed/), 'Keep private');
    await user.click(screen.getByText('Task library'));
    const builtIn = screen.getByRole('region', { name: 'Built-in tasks' });
    await user.click(within(builtIn).getByRole('button', { name: 'Use' }));
    expect(screen.getByLabelText('Task')).toHaveValue(id);
    expect(screen.getByLabelText('Length')).toHaveValue('75');
    expect(within(screen.getByLabelText('Length')).getAllByRole('option')).toHaveLength(46);
    await user.selectOptions(screen.getByLabelText('Length'), '63');
    expect(within(builtIn).getByRole('button', { name: 'Selected' })).toBeInTheDocument();
    await user.click(within(builtIn).getByText('Show the brief'));
    expect(await within(builtIn).findByText(/make it exactly 63 seconds/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Variation seed/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(api.startCodeAnimationTask).toHaveBeenLastCalledWith({
      taskId: id, durationSec: 63, routes: [{ providerId: 'example' }],
    }, { silent: true });
  });

  it('runs a task saved from the library at its own length, and lists the built-in briefs it can run', async () => {
    const id = 'custom-0f8a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
    const saved = { id, custom: true, mode: 'fixed', durationSec: 45, label: 'Paper Boats (45 s)', runLabel: 'Paper Boats', brief: 'Boats cross a flooded street.' };
    const customRow = { id, label: 'Paper Boats', summary: 'Your task. Every model gets your locked brief.', acceptsSeed: false, assetMode: 'music', durations: [45], defaultDurationSec: 45, custom: true };
    api.listCodeAnimationTasks.mockResolvedValueOnce(catalog).mockResolvedValue({ ...catalog, tasks: [...catalog.tasks, customRow] });
    api.listHtmlStoryTasks.mockResolvedValue({
      builtIn: [
        { id: 'story-baseline-v7-60s', mode: 'fixed', durationSec: 60, label: 'The Last Resort: fixed benchmark (60 s)', brief: 'The Last Resort brief' },
        { id: 'story-director-v1', mode: 'director', durationSec: 50, label: 'Animated story: model directs', brief: 'Invent a film.' },
      ],
      tasks: [],
    });
    api.listHtmlPageRuns.mockResolvedValue([]);
    api.createHtmlStoryTask.mockResolvedValue(saved);
    api.startCodeAnimationTask.mockResolvedValue({ runs: [], task: { label: 'Paper Boats' } });
    const user = userEvent.setup();
    renderPanel({ providerId: 'codex' });
    await screen.findByRole('heading', { name: 'Benchmark task' });

    await user.click(screen.getByText('Task library'));
    const builtIn = screen.getByRole('region', { name: 'Built-in tasks' });
    // HTML Pages-only challenges are not offered where they cannot run.
    expect(within(builtIn).queryByText('Animated story: model directs')).toBeNull();
    await user.click(within(builtIn).getByRole('button', { name: 'Use' }));
    expect(screen.getByLabelText('Length')).toHaveProperty('value', '60');

    await user.click(screen.getByRole('button', { name: 'New task' }));
    await user.type(screen.getByLabelText('Title'), 'Paper Boats');
    await user.clear(screen.getByLabelText('Length (s)'));
    await user.type(screen.getByLabelText('Length (s)'), '45');
    await user.type(screen.getByLabelText('Brief'), 'Boats cross a flooded street.');
    await user.click(screen.getByRole('button', { name: 'Save task' }));
    expect(api.createHtmlStoryTask).toHaveBeenCalledWith({ title: 'Paper Boats', mode: 'fixed', durationSec: 45, brief: 'Boats cross a flooded street.' }, { silent: true });
    const yours = screen.getByRole('region', { name: 'Your tasks' });
    expect(await within(yours).findByRole('button', { name: 'Selected' })).toBeTruthy();
    expect(screen.getByLabelText('Task')).toHaveProperty('value', id);

    await user.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(api.startCodeAnimationTask).toHaveBeenCalledWith({ taskId: id, durationSec: 45, routes: [{ providerId: 'codex' }] }, { silent: true });
  });

  it('keeps a seed with its own task, so switching directed tasks never sends the other task\'s seed', async () => {
    const id = 'custom-0f8a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
    const customRow = { id, label: 'Paper Boats', summary: 'Your task.', acceptsSeed: true, assetMode: 'music', durations: [45], defaultDurationSec: 45, custom: true };
    api.listCodeAnimationTasks.mockResolvedValue({ ...catalog, tasks: [...catalog.tasks, customRow] });
    api.listHtmlPageRuns.mockResolvedValue([]);
    api.startCodeAnimationTask.mockResolvedValue({ runs: [], task: { label: 'x' } });
    const user = userEvent.setup();
    renderPanel({ providerId: 'codex' });
    await screen.findByRole('heading', { name: 'Benchmark task' });
    await user.selectOptions(screen.getByLabelText('Task'), 'story-last-resort-variations-v4');
    await user.type(screen.getByLabelText(/Variation seed/), 'A quieter factory.');
    await user.selectOptions(screen.getByLabelText('Task'), id);
    expect(screen.getByLabelText(/^Seed/)).toHaveProperty('value', '');
    await user.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(api.startCodeAnimationTask).toHaveBeenLastCalledWith({ taskId: id, durationSec: 45, routes: [{ providerId: 'codex' }] }, { silent: true });
    await user.selectOptions(screen.getByLabelText('Task'), 'story-last-resort-variations-v4');
    expect(screen.getByLabelText(/Variation seed/)).toHaveProperty('value', 'A quieter factory.');
  });
});
