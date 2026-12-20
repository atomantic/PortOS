import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';

vi.mock('../components/threads/RecordThreadsStrip.jsx', () => ({ default: ({ kind, id }) => <div data-testid="thread-strip" data-kind={kind} data-id={id} /> }));
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
const progress = vi.hoisted(() => ({ latest: null, latestUrl: '/sse', closed: false, frames: [] }));
vi.mock('../hooks/usePipelineProgress', () => ({ usePipelineProgress: () => progress }));
vi.mock('../services/apiPipeline.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPipelineConfig: vi.fn(async () => ({ arcRoles: [] })),
  getPipelineIssue: vi.fn(),
  getPipelineSeries: vi.fn(),
  updatePipelineIssue: vi.fn(),
  startPipelineAutoRunText: vi.fn(),
  cancelPipelineAutoRunText: vi.fn(async () => ({})),
  pipelineAutoRunSseUrl: () => '/sse',
}));
vi.mock('../components/ui/Toast');
vi.mock('../components/pipeline/stages/IdeaStage', () => ({ default: () => <div>Idea stage</div> }));
vi.mock('../components/pipeline/stages/ProseStage', () => ({ default: () => <div>Prose stage</div> }));
vi.mock('../components/pipeline/stages/NounsStage', () => ({ default: () => null }));
vi.mock('../components/pipeline/stages/ComicScriptStage', () => ({ default: () => null }));
vi.mock('../components/pipeline/stages/TeleplayStage', () => ({ default: () => null }));
vi.mock('../components/pipeline/stages/ComicPagesStage', () => ({ default: () => null }));
vi.mock('../components/pipeline/stages/StoryboardsStage', () => ({ default: () => <div>Storyboards stage</div> }));
vi.mock('../components/pipeline/stages/EpisodeVideoStage', () => ({ default: () => null }));
vi.mock('../components/pipeline/stages/AudioStage', () => ({ default: () => null }));
vi.mock('../components/pipeline/IssueJudgePanel', () => ({ default: () => null }));
vi.mock('../components/pipeline/SeriesLlmPicker', () => ({ default: () => null }));
vi.mock('../components/pipeline/LengthProfilePicker', () => ({ default: () => null }));
vi.mock('../components/pipeline/ArcRolePicker', () => ({
  default: ({ onChange }) => <button type="button" onClick={() => onChange('climax')}>Set arc role</button>,
}));
vi.mock('../components/CatalogCastPanel', () => ({ default: () => null }));
vi.mock('../components/pipeline/stages/VisualGenSettings', () => ({ VisualGenSettingsPanel: () => <div>Visual settings form</div> }));

import {
  getPipelineIssue,
  getPipelineSeries,
  updatePipelineIssue,
  startPipelineAutoRunText,
  cancelPipelineAutoRunText,
} from '../services/apiPipeline.js';
import PipelineIssue from './PipelineIssue';
import socket from '../services/socket';
import { getRecordTitles } from '../lib/recordTitles.js';

const issueWith = (stages) => ({
  id: 'issue-example', seriesId: 'series-example', number: 3, title: 'Example issue',
  stages: Object.fromEntries(Object.entries(stages).map(([id, status]) => [id, typeof status === 'string' ? { status } : status])),
});

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <div data-testid="location">{pathname}{search}</div>;
}

const renderIssue = async (issue, path = '/pipeline/issues/issue-example/idea') => {
  getPipelineIssue.mockResolvedValue(issue);
  getPipelineSeries.mockResolvedValue({ id: 'series-example', name: 'Example series', targetFormat: 'video' });
  render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes><Route path="/pipeline/issues/:issueId/:stage" element={<PipelineIssue />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: /Example issue/ });
};
const statusLine = () => screen.getByRole('status', { name: 'Record status' });

describe('PipelineIssue status line', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    progress.latest = null;
    progress.frames = [];
  });

  it('puts the issue title in Recent once it loads', async () => {
    localStorage.clear();
    await renderIssue(issueWith({ idea: 'done' }));
    await waitFor(() => expect(getRecordTitles()['/pipeline/issues/issue-example/idea']).toBe('Example issue'));
  });

  it('names the next waiting stage above the tabs and opens it from the next-action button', async () => {
    const user = userEvent.setup();
    await renderIssue(issueWith({ idea: 'ready', prose: 'empty' }));
    expect(statusLine()).toHaveTextContent('Next up: Prose · waiting for you to start it');
    await user.click(screen.getByRole('button', { name: 'Open Prose' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/pipeline/issues/issue-example/prose');
  });

  it('describes a running auto-run in words and cancels it from the status line', async () => {
    const user = userEvent.setup();
    startPipelineAutoRunText.mockResolvedValue({});
    await renderIssue(issueWith({ idea: 'ready', prose: 'empty' }));
    progress.latest = { type: 'stage:start', stage: 'prose' };
    await user.click(screen.getByRole('button', { name: /Auto-run text/ }));
    expect(statusLine()).toHaveTextContent('Auto-run in progress · Generating Prose…');
    await user.click(within(statusLine().parentElement).getByRole('button', { name: 'Cancel auto-run' }));
    expect(cancelPipelineAutoRunText).toHaveBeenCalledWith('issue-example', { silent: true });
  });

  it('reports a failed stage with its reason', async () => {
    await renderIssue(issueWith({ idea: 'ready', prose: { status: 'error', errorMessage: 'Provider timed out' } }));
    expect(statusLine()).toHaveTextContent('Prose failed · Provider timed out');
    expect(screen.getByRole('button', { name: 'Open Prose' })).toBeInTheDocument();
  });

  it('keeps raw progress frames inside a named debug disclosure', async () => {
    progress.frames = [{ type: 'stage:start', stage: 'prose' }];
    await renderIssue(issueWith({ idea: 'ready' }));
    const disclosure = screen.getByText(/Debug details/).closest('details');
    expect(disclosure).not.toHaveAttribute('open');
    expect(disclosure).toHaveTextContent('"type":"stage:start"');
    expect(document.body.textContent.split('"type":"stage:start"')).toHaveLength(2);
  });

  it('opens per-stage generation settings in a deep-linkable drawer', async () => {
    const user = userEvent.setup();
    await renderIssue(issueWith({ idea: 'ready', storyboards: 'ready' }), '/pipeline/issues/issue-example/storyboards');
    expect(screen.queryByText('Visual settings form')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Storyboards generation settings' }));
    expect(screen.getByTestId('location')).toHaveTextContent('?settings=1');
    expect(screen.getByText('Visual settings form')).toBeInTheDocument();
    expect(screen.getByText('Storyboards — Generation settings')).toBeInTheDocument();
  });
});

describe('PipelineIssue live refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    progress.latest = null;
    progress.frames = [];
  });

  it('re-reads the issue when its series changes elsewhere, and only then', async () => {
    await renderIssue(issueWith({ idea: 'ready', prose: 'empty' }));
    getPipelineIssue.mockClear();

    await act(async () => { socket.emit('pipeline-series:changed', { id: 'series-other' }); });
    expect(getPipelineIssue).not.toHaveBeenCalled();

    getPipelineIssue.mockResolvedValue(issueWith({ idea: 'ready', prose: 'ready' }));
    await act(async () => { socket.emit('pipeline-series:changed', { id: 'series-example' }); });
    expect(getPipelineIssue).toHaveBeenCalledWith('issue-example', { silent: true });
    await waitFor(() => expect(statusLine()).not.toHaveTextContent('Next up: Prose'));
  });

  it('keeps a later write\'s read when an older PATCH response arrives while it is in flight', async () => {
    const user = userEvent.setup();
    await renderIssue(issueWith({ idea: 'ready', prose: 'empty' }));
    getPipelineIssue.mockClear();
    let resolvePatch;
    updatePipelineIssue.mockReturnValue(new Promise((r) => { resolvePatch = r; }));
    let resolveRead;
    getPipelineIssue.mockReturnValueOnce(new Promise((r) => { resolveRead = r; }));

    await user.click(screen.getByRole('button', { name: 'Set arc role' }));
    // A later write (auto-run, render completion) emits while the PATCH is unanswered.
    await act(async () => { socket.emit('pipeline-series:changed', { id: 'series-example' }); });
    expect(getPipelineIssue).toHaveBeenCalledTimes(1);

    await act(async () => resolvePatch(issueWith({ idea: 'ready', prose: 'empty' })));
    await act(async () => resolveRead(issueWith({ idea: 'ready', prose: 'ready' })));
    await waitFor(() => expect(statusLine()).not.toHaveTextContent('Next up: Prose'));
  });
});

describe('PipelineIssue threads', () => {
  it('attaches threads to this issue under the issue kind', async () => {
    await renderIssue(issueWith({ idea: 'done' }));
    const strip = screen.getByTestId('thread-strip');
    expect(strip.dataset.kind).toBe('issue');
    expect(strip.dataset.id).toBe('issue-example');
  });
});
