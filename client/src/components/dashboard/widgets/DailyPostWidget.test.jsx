import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { INSTANCE_FEATURES_CHANGED } from '../../../constants/events.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';
import { __resetVisibilityEventForTests } from '../../../hooks/useVisibilityEvent.js';

const mock = vi.hoisted(() => {
  const handlers = new Map();
  return {
    getInstanceFeatures: vi.fn(),
    getPostStats: vi.fn(),
    getPostConfig: vi.fn(),
    getPostRecommendations: vi.fn(),
    socket: {
      on: vi.fn((event, fn) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(fn);
      }),
      off: vi.fn((event, fn) => {
        handlers.get(event)?.delete(fn);
      }),
      emit: vi.fn(),
      receive: (event, data = {}) => {
        for (const fn of [...(handlers.get(event) || [])]) fn(data);
      },
      hasListener: (event) => (handlers.get(event)?.size || 0) > 0,
      reset: () => {
        handlers.clear();
      },
    },
  };
});

vi.mock('../../../services/socket', () => ({ default: mock.socket }));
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

const setVisibilityState = (state) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('DailyPostWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getInstanceFeatures.mockReset();
    mock.getPostStats.mockReset();
    mock.getPostConfig.mockReset();
    mock.getPostRecommendations.mockReset();
    mock.socket.reset();
    __resetInstanceFeatureCache();
    __resetVisibilityEventForTests();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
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
      .toHaveAttribute('href', '/post/launcher?start=benchmark&from=dashboard&returnTo=%2F');
  });

  it('threads the current location path into More options, one-drill, and Benchmark due links', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 2 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Mental Math: Multiplication' }],
      benchmark: { due: true },
    });
    render(
      <MemoryRouter initialEntries={['/?layout=daily-focus']}>
        <DailyPostWidget />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('link', { name: 'One drill, about a minute' }))
      .toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F%3Flayout%3Ddaily-focus');
    expect(screen.getByRole('link', { name: 'More options' }))
      .toHaveAttribute('href', '/post/launcher?from=dashboard&returnTo=%2F%3Flayout%3Ddaily-focus');
    expect(screen.getByRole('link', { name: 'Benchmark due' }))
      .toHaveAttribute('href', '/post/launcher?start=benchmark&from=dashboard&returnTo=%2F%3Flayout%3Ddaily-focus');
  });

  it.each([false, 'true', 1, null, undefined])('hides Benchmark due link when recs.benchmark.due is not strictly true (%s)', async (dueValue) => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 2 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [],
      benchmark: { due: dueValue },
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

  it('refreshes in place on post:completed without unmounting the card and pauses PostPromptShown while refreshing', async () => {
    let resolveRefreshStats;
    const observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        this.disconnected = false;
        observers.push(this);
      }
      observe() {}
      disconnect() { this.disconnected = true; }
      trigger(isIntersecting) {
        if (!this.disconnected) this.callback([{ isIntersecting }]);
      }
    });

    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockImplementation((days) => {
      if (days === 7) return Promise.resolve({ sessionCount: 2 });
      return Promise.resolve({ completedToday: false, currentStreak: 2 });
    });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Mental Math: 2-digit multiplication' }],
    });

    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    expect(await screen.findByRole('link', { name: 'One drill, about a minute' })).toBeInTheDocument();
    expect(screen.getByText('Suggested practice')).toBeInTheDocument();
    expect(mock.socket.hasListener('post:completed')).toBe(true);
    expect(observers).toHaveLength(1);
    expect(reportPostFunnelStep).not.toHaveBeenCalled();

    // Hold the background refresh open to verify the card stays mounted and PostPromptShown pauses.
    const refreshStatsPromise = new Promise((resolve) => { resolveRefreshStats = resolve; });
    mock.getPostStats.mockImplementation((days) => {
      if (days === 7) return Promise.resolve({ sessionCount: 3 });
      return refreshStatsPromise;
    });

    act(() => { mock.socket.receive('post:completed', { completedAt: '2026-12-29T08:00:00Z' }); });

    // Card stays visible in place while refreshing, but PostPromptShown is paused/disconnected.
    expect(screen.getByRole('link', { name: 'One drill, about a minute' })).toBeInTheDocument();
    expect(observers[0].disconnected).toBe(true);
    act(() => observers[0].trigger(true));
    expect(reportPostFunnelStep).not.toHaveBeenCalled();

    await act(async () => {
      resolveRefreshStats({ completedToday: true, currentStreak: 3, todayScore: 95 });
    });

    expect(await screen.findByText('Done today · 95%')).toBeInTheDocument();
    expect(screen.getByText('3 days')).toBeInTheDocument();
    expect(screen.getByText('Up next')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'One drill, about a minute' })).toBeNull();
    expect(observers).toHaveLength(1);
    expect(reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('reconciles on tab return and socket reconnect to flip to Done today', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockImplementation((days) => (
      days === 7
        ? Promise.resolve({ sessionCount: 1 })
        : Promise.resolve({ completedToday: false, currentStreak: 4 })
    ));
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });

    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'One drill, about a minute' })).toBeInTheDocument();

    // Simulate user switching to a cross-tab POST drill, completing it, and returning to the dashboard tab.
    mock.getPostStats.mockImplementation((days) => (
      days === 7
        ? Promise.resolve({ sessionCount: 2 })
        : Promise.resolve({ completedToday: true, currentStreak: 5, todayScore: 88 })
    ));
    act(() => setVisibilityState('hidden'));
    await act(async () => setVisibilityState('visible'));

    expect(await screen.findByText('Done today · 88%')).toBeInTheDocument();
    expect(screen.getByText('5 days')).toBeInTheDocument();

    // Socket reconnect also reconciles when the tab is visible.
    const statsCallsBeforeReconnect = mock.getPostStats.mock.calls.length;
    await act(async () => { mock.socket.receive('connect'); });
    await waitFor(() => expect(mock.getPostStats.mock.calls.length).toBeGreaterThan(statsCallsBeforeReconnect));
  });

  it('does not subscribe to post:completed when the feature is disabled', async () => {
    const { container } = render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);

    await waitFor(() => expect(mock.getInstanceFeatures).toHaveBeenCalledWith({ silent: true }));
    expect(mock.socket.hasListener('post:completed')).toBe(false);
    expect(mock.socket.hasListener('connect')).toBe(false);
    expect(container).toBeEmptyDOMElement();

    // Receiving post:completed or tab return while disabled triggers no POST fetches.
    act(() => { mock.socket.receive('post:completed'); });
    act(() => setVisibilityState('hidden'));
    act(() => setVisibilityState('visible'));
    expect(mock.getPostStats).not.toHaveBeenCalled();
    expect(reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('unsubscribes from post:completed and connect when the feature is toggled off', async () => {
    mock.getInstanceFeatures
      .mockResolvedValueOnce({ features: [{ id: 'post', enabled: true }] })
      .mockResolvedValueOnce({ features: [{ id: 'post', enabled: false }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 2 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });

    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'One drill, about a minute' })).toBeInTheDocument();
    expect(mock.socket.hasListener('post:completed')).toBe(true);

    act(() => window.dispatchEvent(new CustomEvent(INSTANCE_FEATURES_CHANGED, {
      detail: { featureId: 'post', enabled: false },
    })));
    await waitFor(() => expect(mock.socket.hasListener('post:completed')).toBe(false));
    expect(mock.socket.hasListener('connect')).toBe(false);
  });

  it('discards a stale in-flight response that resolves after a newer post:completed refresh', async () => {
    let resolveInitialStats;
    const initialStats = new Promise((resolve) => { resolveInitialStats = resolve; });
    let statsCallCount = 0;

    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockImplementation((days) => {
      if (days === 7) return Promise.resolve({ sessionCount: 1 });
      statsCallCount += 1;
      if (statsCallCount === 1) return initialStats;
      return Promise.resolve({ completedToday: true, currentStreak: 6, todayScore: 100 });
    });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });

    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    await waitFor(() => expect(statsCallCount).toBe(1));

    // Completion event arrives while the initial read is still in flight.
    await act(async () => { mock.socket.receive('post:completed'); });
    expect(await screen.findByText('Done today · 100%')).toBeInTheDocument();
    expect(screen.getByText('6 days')).toBeInTheDocument();

    // Stale initial read resolves afterwards with completedToday: false — must be ignored.
    await act(async () => { resolveInitialStats({ completedToday: false, currentStreak: 1 }); });
    expect(screen.getByText('Done today · 100%')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'One drill, about a minute' })).toBeNull();
    expect(reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('preserves a loaded widget and suppresses stale PostPromptShown analytics when a background refresh fails', async () => {
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 4 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Pattern Recall' }],
    });

    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    expect(await screen.findByText('4 days')).toBeInTheDocument();
    expect(screen.getByText('Pattern Recall')).toBeInTheDocument();
    await waitFor(() => expect(reportPostFunnelStep).toHaveBeenCalledTimes(1));
    reportPostFunnelStep.mockClear();

    // Background refresh fails offline — card must stay rendered instead of switching to WidgetUnavailable,
    // and PostPromptShown must not remount to emit stale shown analytics.
    mock.getPostStats.mockRejectedValue(new Error('Offline blip'));
    mock.getPostConfig.mockRejectedValue(new Error('Offline blip'));
    mock.getPostRecommendations.mockRejectedValue(new Error('Offline blip'));

    await act(async () => { mock.socket.receive('post:completed'); });

    expect(screen.getByText('4 days')).toBeInTheDocument();
    expect(screen.getByText('Pattern Recall')).toBeInTheDocument();
    expect(screen.queryByText('Unavailable')).toBeNull();
    expect(reportPostFunnelStep).not.toHaveBeenCalled();

    // Once a subsequent reconnect refresh succeeds with completedToday: false, PostPromptShown resumes cleanly.
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 4 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Pattern Recall' }],
    });

    await act(async () => { mock.socket.receive('connect'); });
    await waitFor(() => expect(reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard'));
  });

  it('hides Benchmark due CTA while refreshing and after a failed offline refresh, then restores or clears on reconnect', async () => {
    let rejectRefreshStats;
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 4 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Pattern Recall' }],
      benchmark: { due: true },
    });

    render(<MemoryRouter><DailyPostWidget /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Benchmark due' }))
      .toHaveAttribute('href', '/post/launcher?start=benchmark&from=dashboard&returnTo=%2F');

    // Start a background refresh that stays pending, then fails offline.
    const pendingRefreshStats = new Promise((_, reject) => { rejectRefreshStats = reject; });
    mock.getPostStats.mockReturnValue(pendingRefreshStats);
    mock.getPostConfig.mockRejectedValue(new Error('Offline blip'));
    mock.getPostRecommendations.mockRejectedValue(new Error('Offline blip'));

    act(() => { mock.socket.receive('post:completed'); });

    // While refreshing is in flight, the CTA must be hidden while the card stays mounted.
    expect(screen.getByText('4 days')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Benchmark due' })).toBeNull();

    // Once the background refresh fails offline (stale=true), the stale CTA must stay hidden.
    await act(async () => { rejectRefreshStats(new Error('Offline blip')); });
    expect(screen.getByText('4 days')).toBeInTheDocument();
    expect(screen.queryByText('Unavailable')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Benchmark due' })).toBeNull();

    // Reconnect succeeds with benchmark still due -> CTA returns.
    mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 4 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Pattern Recall' }],
      benchmark: { due: true },
    });

    await act(async () => { mock.socket.receive('connect'); });
    expect(await screen.findByRole('link', { name: 'Benchmark due' }))
      .toHaveAttribute('href', '/post/launcher?start=benchmark&from=dashboard&returnTo=%2F');

    // Another offline refresh fails (hides stale CTA), then reconnect resolves with benchmark no longer due -> stays hidden.
    mock.getPostStats.mockRejectedValue(new Error('Offline blip'));
    mock.getPostConfig.mockRejectedValue(new Error('Offline blip'));
    mock.getPostRecommendations.mockRejectedValue(new Error('Offline blip'));

    await act(async () => { mock.socket.receive('post:completed'); });
    expect(screen.queryByRole('link', { name: 'Benchmark due' })).toBeNull();

    mock.getPostStats.mockResolvedValue({ completedToday: true, currentStreak: 5, todayScore: 92 });
    mock.getPostConfig.mockResolvedValue({});
    mock.getPostRecommendations.mockResolvedValue({
      recommendations: [{ title: 'Pattern Recall' }],
      benchmark: { due: false },
    });

    await act(async () => { mock.socket.receive('connect'); });
    expect(await screen.findByText('Done today · 92%')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Benchmark due' })).toBeNull();
  });
});
