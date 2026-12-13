import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import socket from '../services/socket';
import PipelineSeries from './PipelineSeries';

const getPipelineSeries = vi.fn();
const listPipelineIssues = vi.fn();

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../services/apiPipeline.js', () => ({
  getPipelineSeries: (...args) => getPipelineSeries(...args),
  updatePipelineSeries: vi.fn(),
  listPipelineIssues: (...args) => listPipelineIssues(...args),
  generateSeriesTitleLogo: vi.fn(),
  discoverSeriesVoice: vi.fn(),
  SERIES_TITLE_LOGO_MAX: 1_000,
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({
  listUniverseNames: vi.fn().mockResolvedValue([]),
  getUniverse: vi.fn().mockResolvedValue({ characters: [] }),
}));
vi.mock('../hooks/useLocalStorageBool', () => ({ useLocalStorageBool: () => [false, vi.fn()] }));
vi.mock('../components/pipeline/ArcCanvas', () => ({
  default: ({ issues }) => <ul aria-label="episodes">{issues.map((i) => <li key={i.id}>{i.title}</li>)}</ul>,
}));
vi.mock('../components/pipeline/useAutopilotSession', () => ({ default: () => ({}) }));
vi.mock('../components/pipeline/SeriesReviewPanel', () => ({ default: () => <div>series review</div> }));
vi.mock('../components/pipeline/SeriesLoomsPanel', () => ({ default: () => <div>branching narratives</div> }));
vi.mock('../components/CatalogCastPanel', () => ({ default: () => <div>cast</div> }));
vi.mock('../components/pipeline/AuthorPicker', () => ({ default: () => <div>author</div> }));
vi.mock('../components/VoiceExemplarEditor', () => ({ default: () => <div>voice exemplars</div>, VOICE_EXEMPLARS_MAX: 5 }));
vi.mock('../components/imageGen/RecordRenderPinRow', () => ({ default: () => <div>render backend</div> }));
vi.mock('../components/ui/Toast');

const renderPage = async () => {
  const router = createMemoryRouter(
    [{ path: '/pipeline/series/:seriesId', element: <PipelineSeries /> }],
    { initialEntries: ['/pipeline/series/series-1'] },
  );
  await act(async () => { render(<RouterProvider router={router} />); });
};

describe('Pipeline series page — live refresh on pipeline-series:changed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPipelineSeries.mockResolvedValue({ id: 'series-1', name: 'Example Series', premise: 'Saved premise' });
    listPipelineIssues.mockResolvedValue([{ id: 'issue-1', number: 1, title: 'First episode' }]);
  });

  it('shows an episode added elsewhere and ignores another series', async () => {
    await renderPage();
    expect(screen.getByText('First episode')).toBeInTheDocument();
    getPipelineSeries.mockClear();

    await act(async () => { socket.emit('pipeline-series:changed', { id: 'series-other' }); });
    expect(getPipelineSeries).not.toHaveBeenCalled();
    expect(listPipelineIssues).toHaveBeenCalledTimes(1);

    listPipelineIssues.mockResolvedValue([
      { id: 'issue-1', number: 1, title: 'First episode' },
      { id: 'issue-2', number: 2, title: 'Added by autopilot' },
    ]);
    await act(async () => { socket.emit('pipeline-series:changed', { id: 'series-1' }); });
    expect(await screen.findByText('Added by autopilot')).toBeInTheDocument();
  });

  it('keeps an unsaved premise edit across the refresh', async () => {
    await renderPage();
    const premise = await screen.findByDisplayValue('Saved premise');
    fireEvent.change(premise, { target: { value: 'Unsaved premise' } });
    getPipelineSeries.mockResolvedValue({ id: 'series-1', name: 'Renamed elsewhere', premise: 'Saved premise' });

    await act(async () => { socket.emit('pipeline-series:changed', { id: 'series-1' }); });
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Renamed elsewhere' })).toBeInTheDocument());
    expect(screen.getByDisplayValue('Unsaved premise')).toBeInTheDocument();
  });
});
