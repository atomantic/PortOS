import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { INSTANCE_FEATURES_CHANGED } from '../../../constants/events.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';

const mock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  getPostConfig: vi.fn(),
  getPostRecommendations: vi.fn(),
}));

vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostStats: mock.getPostStats,
  getPostConfig: mock.getPostConfig,
  getPostRecommendations: mock.getPostRecommendations,
}));
// useInstanceFeatures reads apiAppShell.js directly, not the api barrel (#16562).
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: mock.getInstanceFeatures,
}));

vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: vi.fn() }));

import DailyPostWidget from './DailyPostWidget';
import { reportPostFunnelStep } from '../../../services/apiPostFunnel.js';

describe('DailyPostWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetInstanceFeatureCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    mock.getInstanceFeatures.mockResolvedValue({
      features: [{ id: 'post', enabled: false }],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [false, [['One drill, about a minute', '/post/launcher?start=one&from=dashboard&returnTo=%2F'], ['More options', '/post/launcher?from=dashboard&returnTo=%2F']], [['shown', 'dashboard']]],
    [true, [['Open Daily Brain Training', '/post/launcher']], []],
  ])('starts one drill, and reports the prompt as shown, only while POST is open (done: %s)', async (completedToday, links, calls) => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday, currentStreak: 2 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });
    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    for (const [name, href] of links) expect(await screen.findByRole('link', { name })).toHaveAttribute('href', href);
    expect(screen.getAllByRole('link')).toHaveLength(links.length);
    // The report is sent from an effect, which can run after the link is in the document.
    await waitFor(() => expect(reportPostFunnelStep.mock.calls).toEqual(calls));
  });

  it.each([false, true])('shows the top recommended drill with an honest label for completion state (done: %s)', async (completedToday) => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday, currentStreak: 3 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Mental Math: 2-digit multiplication' }],
    });
    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    const expectedLabel = completedToday ? 'Up next' : 'Suggested practice';
    const omittedLabel = completedToday ? 'Suggested practice' : 'Up next';
    expect(await screen.findByText(expectedLabel)).toBeInTheDocument();
    expect(screen.queryByText(omittedLabel)).toBeNull();
    expect(screen.getByText('Mental Math: 2-digit multiplication')).toBeInTheDocument();
    if (!completedToday) {
      expect(screen.getByRole('link', { name: 'One drill, about a minute' })).toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F');
      await waitFor(() => expect(reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard'));
    } else {
      expect(screen.getByRole('link', { name: 'Open Daily Brain Training' })).toHaveAttribute('href', '/post/launcher');
      expect(reportPostFunnelStep).not.toHaveBeenCalled();
    }
  });

  it('omits Suggested practice cleanly when recommendations fail before completion', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 1 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockRejectedValue(new Error('rec error'));
    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    expect(await screen.findByRole('link', { name: 'One drill, about a minute' })).toBeInTheDocument();
    expect(screen.queryByText('Suggested practice')).toBeNull();
    expect(screen.queryByText('Up next')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Benchmark due' })).toBeNull();
  });

  it('shows secondary optional Benchmark due link when recs.benchmark.due is true while keeping primary one-drill link unchanged', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 2 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Mental Math: Multiplication' }],
      benchmark: { due: true },
    });
    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    expect(await screen.findByRole('link', { name: 'One drill, about a minute' }))
      .toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F');
    expect(screen.getByRole('link', { name: 'Benchmark due' }))
      .toHaveAttribute('href', '/post/launcher?start=benchmark');
  });

  it('hides Benchmark due link when recs.benchmark.due is false', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 2 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [],
      benchmark: { due: false },
    });
    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    expect(await screen.findByRole('link', { name: 'One drill, about a minute' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Benchmark due' })).toBeNull();
  });

  it('shows no zero streak after a break', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 0, longestStreak: 11 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });
    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'One drill, about a minute' })).toBeInTheDocument();
    expect(screen.queryByText(/days|streak/i)).toBeNull();
  });

  it('offers a retry instead of a zero streak when stats fail', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockRejectedValue(new Error('Offline'));
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });
    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    expect(await screen.findByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('0 days')).not.toBeInTheDocument();
    mock.getPostStats.mockResolvedValue({ currentStreak: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('2 days')).toBeInTheDocument();
  });

  it('does not collect or render POST metrics when the feature is disabled', async () => {
    const { container } = render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    await waitFor(() => expect(mock.getInstanceFeatures).toHaveBeenCalledWith({ silent: true }));
    expect(mock.getPostStats).not.toHaveBeenCalled();
    expect(mock.getPostConfig).not.toHaveBeenCalled();
    expect(mock.getPostRecommendations).not.toHaveBeenCalled();
    expect(reportPostFunnelStep).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('does not collect POST metrics when feature participation cannot be read', async () => {
    mock.getInstanceFeatures.mockRejectedValue(new Error('offline'));

    const { container } = render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    await waitFor(() => expect(mock.getInstanceFeatures).toHaveBeenCalledWith({ silent: true }));
    expect(mock.getPostStats).not.toHaveBeenCalled();
    expect(mock.getPostConfig).not.toHaveBeenCalled();
    expect(mock.getPostRecommendations).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('refreshes the mounted widget after POST participation changes', async () => {
    mock.getInstanceFeatures
      .mockResolvedValueOnce({ features: [{ id: 'post', enabled: true }] })
      .mockResolvedValueOnce({ features: [{ id: 'post', enabled: false }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 2 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });

    const { container } = render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    await waitFor(() => expect(mock.getPostStats).toHaveBeenCalled());

    act(() => window.dispatchEvent(new CustomEvent(INSTANCE_FEATURES_CHANGED, {
      detail: { featureId: 'post', enabled: false },
    })));

    await waitFor(() => expect(mock.getInstanceFeatures).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });

  it('ignores an in-flight POST read that started before opt-out', async () => {
    let resolveStats;
    const stats = new Promise((resolve) => { resolveStats = resolve; });
    mock.getInstanceFeatures
      .mockResolvedValueOnce({ features: [{ id: 'post', enabled: true }] })
      .mockResolvedValueOnce({ features: [{ id: 'post', enabled: false }] });
    mock.getPostStats.mockReturnValue(stats);
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });

    const { container } = render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    await waitFor(() => expect(mock.getPostStats).toHaveBeenCalled());

    act(() => window.dispatchEvent(new CustomEvent(INSTANCE_FEATURES_CHANGED, {
      detail: { featureId: 'post', enabled: false },
    })));
    await waitFor(() => expect(mock.getInstanceFeatures).toHaveBeenCalledTimes(2));

    await act(async () => { resolveStats({ completedToday: false, currentStreak: 9 }); });
    expect(container).toBeEmptyDOMElement();
  });
});
