import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import PipelineSeries from './PipelineSeries';
import { LOGLINE_MAX, PREMISE_MAX, STYLE_NOTES_MAX } from '../../../server/lib/universe/universeBibleLimits.js';

const getPipelineSeries = vi.fn();
const listPipelineIssues = vi.fn();
const listUniverseNames = vi.fn();
let mockBibleDirty = false;

vi.mock('../services/apiPipeline.js', () => ({
  getPipelineSeries: (...args) => getPipelineSeries(...args),
  updatePipelineSeries: vi.fn(),
  listPipelineIssues: (...args) => listPipelineIssues(...args),
  generateSeriesTitleLogo: vi.fn(),
  discoverSeriesVoice: vi.fn(),
  SERIES_TITLE_LOGO_MAX: 1_000,
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({
  listUniverseNames: (...args) => listUniverseNames(...args),
  getUniverse: vi.fn().mockResolvedValue({ characters: [] }),
}));

vi.mock('../hooks/useArcCanvasSync', () => ({
  useArcCanvasSync: () => ({
    updateSeriesFromServer: vi.fn(),
    handleIssuesUpdate: vi.fn(),
    flushPending: vi.fn(async () => false),
    isDirty: mockBibleDirty,
  }),
}));
vi.mock('../hooks/useLocalStorageBool', () => ({ useLocalStorageBool: () => [false, vi.fn()] }));
vi.mock('../components/pipeline/ArcCanvas', () => ({ default: () => <div>arc canvas</div> }));
vi.mock('../components/pipeline/useAutopilotSession', () => ({ default: () => ({}) }));
vi.mock('../components/pipeline/SeriesReviewPanel', () => ({ default: () => <div>series review</div> }));
vi.mock('../components/pipeline/SeriesLoomsPanel', () => ({ default: () => <div>branching narratives</div> }));
vi.mock('../components/CatalogCastPanel', () => ({ default: () => <div>cast</div> }));
vi.mock('../components/pipeline/AuthorPicker', () => ({ default: () => <div>author</div> }));
vi.mock('../components/VoiceExemplarEditor', () => ({ default: () => <div>voice exemplars</div>, VOICE_EXEMPLARS_MAX: 5 }));
vi.mock('../components/imageGen/RecordRenderPinRow', () => ({ default: () => <div>render backend</div> }));
vi.mock('../components/ui/Toast');

function renderPage() {
  const router = createMemoryRouter(
    [{ path: '/pipeline/series/:seriesId', element: <PipelineSeries /> }],
    { initialEntries: ['/pipeline/series/series-1'] },
  );
  return { router, ...render(<RouterProvider router={router} />) };
}

describe('Pipeline series detail — responsive layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBibleDirty = false;
    getPipelineSeries.mockResolvedValue({ id: 'series-1', name: 'Example Series' });
    listPipelineIssues.mockResolvedValue([]);
    listUniverseNames.mockResolvedValue([]);
  });

  it('opens on issues, exposes direct destinations, and keeps inactive panels mounted', async () => {
    listPipelineIssues.mockResolvedValue([{ id: 'issue-1', number: 1 }]);
    getPipelineSeries.mockResolvedValue({ id: 'series-1', name: 'Example Series', universeId: 'universe-1' });
    await act(async () => { renderPage(); });
    expect(screen.getByRole('link', { name: /open first issue/i })).toHaveAttribute('href', '/pipeline/issues/issue-1');
    expect(screen.getByRole('link', { name: /universe bible/i })).toHaveAttribute('href', '/universes/universe-1');
    expect(screen.getByRole('tabpanel', { name: /issues/i })).toHaveAttribute('id', 'series-editor-issues');
    fireEvent.click(screen.getByRole('tab', { name: 'Autopilot' }));
    expect(screen.getByRole('tabpanel', { name: /autopilot/i })).toHaveAttribute('id', 'series-editor-autopilot');
    expect(screen.getByText('arc canvas')).toBeInTheDocument();
    expect(screen.getByText('arc canvas').closest('[role="tabpanel"]')).toHaveAttribute('hidden');
  });

  it('owns a page scroll region below lg after the bible reflows above the canvas', async () => {
    renderPage();

    const page = (await screen.findByRole('heading', { name: 'Example Series' })).closest('.h-full');
    expect(page).toHaveClass('overflow-y-auto');
    expect(page).toHaveClass('lg:overflow-hidden');
  });

  it('keeps the series title and save action outside the desktop canvas scroller', async () => {
    renderPage();

    const title = await screen.findByRole('heading', { name: 'Example Series', level: 1 });
    const canvasPane = screen.getByRole('tabpanel', { name: /issues/i }).closest('section');
    expect(canvasPane).toHaveClass('lg:overflow-y-auto');
    expect(canvasPane).not.toContainElement(title);
    expect(canvasPane).not.toContainElement(screen.getByRole('button', { name: 'Save series' }));
  });

  it('preserves over-limit premise and style drafts and blocks series saves (#9140)', async () => {
    getPipelineSeries.mockResolvedValue({ id: 'series-1', name: 'Example Series', premise: 'x'.repeat(12_000) });
    renderPage();
    await screen.findByRole('heading', { name: 'Example Series' });
    const premise = screen.getByPlaceholderText(/Longer free-form premise/);
    expect(premise).not.toHaveAttribute('maxlength');
    expect(premise.value).toHaveLength(12_000);
    const save = screen.getByRole('button', { name: 'Save series' });
    const style = screen.getByPlaceholderText(/moebius linework/);
    for (const [field, limit] of [[premise, PREMISE_MAX], [style, STYLE_NOTES_MAX]]) {
      const text = 'x'.repeat(limit + 1);
      fireEvent.change(field, { target: { value: text } });
      expect(field).toHaveValue(text);
      expect(field).toHaveAccessibleDescription(/1 character over the limit/);
      expect(save).toBeDisabled();
      fireEvent.change(field, { target: { value: 'A short draft' } });
      expect(save).toBeEnabled();
    }
    expect(document.querySelector(`[maxlength="${LOGLINE_MAX}"]`)).not.toBeNull();
  });

  it('shows a retriable universe read error in the linked-universe picker', async () => {
    listUniverseNames.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Example Series' })).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load universes');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});

describe('Pipeline series detail — unsaved bible edits (#8423)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBibleDirty = true;
    getPipelineSeries.mockResolvedValue({ id: 'series-1', name: 'Example Series' });
    listPipelineIssues.mockResolvedValue([]);
    listUniverseNames.mockResolvedValue([]);
  });

  it('parks a switch to another series behind the discard prompt', async () => {
    const { router } = renderPage();
    await screen.findByRole('heading', { name: 'Example Series' });

    await act(async () => { router.navigate('/pipeline/series/series-2'); });
    expect(screen.getByText('Discard your unsaved series bible changes?')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/pipeline/series/series-1');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
    expect(router.state.location.pathname).toBe('/pipeline/series/series-2');
  });
});
