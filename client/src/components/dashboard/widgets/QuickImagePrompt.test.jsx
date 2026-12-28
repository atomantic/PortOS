import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../../meatspace/post/RenderPracticeOffer.jsx';
import QuickImagePrompt from './QuickImagePrompt';
import CosDashboardWidget from './CosDashboardWidget.jsx';

// generateImage + listUniverseStyles are the only network calls; MediaJobThumb
// subscribes to sockets (irrelevant here) so stub it with a controllable onStatus bridge.
const { generateImage, listUniverseStyles, postMock, mockUseSocketResource, thumbBridge } = vi.hoisted(() => ({
  generateImage: vi.fn(),
  listUniverseStyles: vi.fn(),
  postMock: {
    getInstanceFeatures: vi.fn(),
    getPostStats: vi.fn(),
    reportPostFunnelStep: vi.fn(),
  },
  mockUseSocketResource: vi.fn(),
  thumbBridge: { onStatus: null },
}));
vi.mock('../../../services/apiImageVideo.js', () => ({
  generateImage: (...args) => generateImage(...args),
}));
vi.mock('../../../services/apiUniverseBuilder.js', () => ({
  listUniverseStyles: (...args) => listUniverseStyles(...args),
}));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));
vi.mock('../../../hooks/useSocketResource', () => ({
  useSocketResource: (...args) => mockUseSocketResource(...args),
}));
vi.mock('../../../services/apiAgents.js', () => ({
  getCosQuickSummary: vi.fn(),
  getCosLearningSummary: vi.fn(),
  getCosRecentTasks: vi.fn(),
  getCosActivityCalendar: vi.fn(),
}));
vi.mock('../../pipeline/MediaJobThumb', () => ({
  default: ({ onStatus }) => {
    thumbBridge.onStatus = onStatus || null;
    return <div data-testid="job-thumb" />;
  },
}));
vi.mock('../../ui/Toast');

// Settles the mount fetch before returning so no test has to remember to — a
// state update from it after the test body starts trips the act() guard.
const renderWidget = async () => {
  render(
    <MemoryRouter>
      <QuickImagePrompt />
    </MemoryRouter>,
  );
  await waitFor(() => expect(listUniverseStyles).toHaveBeenCalled());
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetInstanceFeatureCache();
  __resetRenderPracticeOfferCache();
  thumbBridge.onStatus = null;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  generateImage.mockReset();
  generateImage.mockResolvedValue({ jobId: 'job-1', status: 'queued' });
  listUniverseStyles.mockReset();
  listUniverseStyles.mockResolvedValue([]);
  postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
  postMock.getPostStats.mockResolvedValue({ completedToday: false });
  mockUseSocketResource.mockReturnValue({
    data: {
      summary: {
        today: { completed: 1, succeeded: 1, failed: 0, running: 1, timeWorked: '4m' },
        queue: { total: 0, pendingApprovals: 0 },
        status: { running: true, paused: false, lastEvaluation: '2026-07-13T10:00:00.000Z' },
      },
      learningSummary: { status: 'good', overallSuccessRate: 100, skipped: 0, totalCompleted: 1 },
      recentTasks: { tasks: [], summary: { total: 0, succeeded: 0 } },
      activityCalendar: { weeks: [], maxTasks: 1, summary: { totalTasks: 0, activeDays: 0, avgTasksPerActiveDay: 0 } },
    },
    loading: false,
    error: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('QuickImagePrompt — resolution control', () => {
  it('offers a Custom… option alongside the universal presets', async () => {
    await renderWidget();
    expect(screen.getByRole('option', { name: 'Custom…' })).toBeTruthy();
    expect(screen.getByRole('option', { name: '1024×1024' })).toBeTruthy();
  });

  it('reveals width/height inputs when Custom… is selected and generates with the typed size', async () => {
    await renderWidget();
    // Default 1024×1024 matches a preset → no custom inputs yet.
    expect(screen.queryByLabelText('Width')).toBeNull();

    fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: '__custom__' } });
    const widthInput = screen.getByLabelText('Width');
    const heightInput = screen.getByLabelText('Height');
    expect(widthInput.value).toBe('1024');

    fireEvent.change(widthInput, { target: { value: '704' } });
    fireEvent.change(heightInput, { target: { value: '1280' } });

    fireEvent.change(screen.getByLabelText('Image prompt'), { target: { value: 'a neon alley' } });
    fireEvent.click(screen.getByTitle('Generate with these settings'));

    await waitFor(() => expect(generateImage).toHaveBeenCalled());
    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'a neon alley', width: 704, height: 1280 }),
    );
  });

  it('keeps an off-preset size visible in the inputs rather than a blank select', async () => {
    await renderWidget();
    // Land on an off-preset size via the custom flow, then confirm it round-trips
    // to the visible inputs (the old inline <select> rendered a blank option).
    fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: '__custom__' } });
    fireEvent.change(screen.getByLabelText('Width'), { target: { value: '900' } });
    expect(screen.getByLabelText('Width').value).toBe('900');
    // Select still reflects the custom sentinel, not an empty value.
    expect(screen.getByLabelText('Resolution').value).toBe('__custom__');
  });
});

describe('QuickImagePrompt — universe styling', () => {
  const STYLES = [
    {
      id: 'u-1',
      name: 'Example Universe',
      influences: { embrace: ['inky linework', 'cold palette'], avoid: ['lowres'] },
    },
  ];

  it('hides the picker when no universe carries style tokens', async () => {
    await renderWidget();
    expect(screen.queryByLabelText('Universe style')).toBeNull();
  });

  it('prefixes the prompt and appends the avoid tokens for the selected universe', async () => {
    listUniverseStyles.mockResolvedValue(STYLES);
    await renderWidget();

    fireEvent.change(await screen.findByLabelText('Universe style'), { target: { value: 'u-1' } });
    fireEvent.change(screen.getByLabelText('Image prompt'), { target: { value: 'a quiet harbor' } });
    fireEvent.click(screen.getByTitle('Generate with these settings'));

    await waitFor(() => expect(generateImage).toHaveBeenCalled());
    const [params] = generateImage.mock.calls[0];
    expect(params.prompt).toBe('inky linework, cold palette. a quiet harbor');
    expect(params.negativePrompt).toContain('lowres');
  });

  it('submits the raw prompt when the picker is left on None', async () => {
    listUniverseStyles.mockResolvedValue(STYLES);
    await renderWidget();

    fireEvent.change(screen.getByLabelText('Image prompt'), { target: { value: 'a quiet harbor' } });
    fireEvent.click(screen.getByTitle('Generate with these settings'));

    await waitFor(() => expect(generateImage).toHaveBeenCalled());
    expect(generateImage.mock.calls[0][0].prompt).toBe('a quiet harbor');
  });

  // A universe deleted since the selection was persisted must not keep styling
  // renders — `stylePreset` resolves against the live list, not the saved id.
  it('ignores a persisted selection whose universe no longer exists', async () => {
    localStorage.setItem('dashboard.quickImage.universeId', JSON.stringify('u-gone'));
    listUniverseStyles.mockResolvedValue(STYLES);
    await renderWidget();

    fireEvent.change(screen.getByLabelText('Image prompt'), { target: { value: 'a quiet harbor' } });
    fireEvent.click(screen.getByTitle('Generate with these settings'));

    await waitFor(() => expect(generateImage).toHaveBeenCalled());
    expect(generateImage.mock.calls[0][0].prompt).toBe('a quiet harbor');
  });
});

describe('QuickImagePrompt — RenderPracticeOffer', () => {
  it('shows RenderPracticeOffer while an async job reports queued or running and hides it when idle or settled', async () => {
    await renderWidget();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

    fireEvent.change(screen.getByLabelText('Image prompt'), { target: { value: 'a neon alley' } });
    fireEvent.click(screen.getByTitle('Generate with these settings'));
    await screen.findByTestId('job-thumb');
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

    await act(async () => { thumbBridge.onStatus?.('queued'); });
    const offerLink = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(offerLink).toHaveAttribute('target', '_blank');
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    await act(async () => { thumbBridge.onStatus?.('running'); });
    expect(screen.getByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();

    await act(async () => { thumbBridge.onStatus?.('completed'); });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it('renders at most one RenderPracticeOffer when mounted alongside CosDashboardWidget', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <QuickImagePrompt />
        <CosDashboardWidget />
      </MemoryRouter>,
    );
    await waitFor(() => expect(listUniverseStyles).toHaveBeenCalled());
    await screen.findByRole('link', { name: 'One-minute drill' });
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('Image prompt'), { target: { value: 'a quiet harbor' } });
    fireEvent.click(screen.getByTitle('Generate with these settings'));
    await screen.findByTestId('job-thumb');
    await act(async () => { thumbBridge.onStatus?.('running'); });

    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
  });
});
