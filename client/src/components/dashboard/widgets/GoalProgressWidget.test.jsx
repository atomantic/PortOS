import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';
import { __resetTimeTickForTests } from '../../../hooks/useTimeTick.js';
import GoalProgressWidget from './GoalProgressWidget';

const mocks = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
  resource: { data: null, loading: false },
  socketEvents: new Map(),
}));

vi.mock('../../../hooks/useSocketResource', () => ({
  useSocketResource: () => mocks.resource,
}));
vi.mock('../../../hooks/useSocketEvent', () => ({
  useSocketEvent: (event, handler, options = {}) => {
    mocks.socketEvents.set(event, { handler, options });
  },
}));
vi.mock('../../../services/apiGoals.js', () => ({ getGoals: vi.fn() }));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostStats: mocks.getPostStats,
}));
vi.mock('../../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: mocks.reportPostFunnelStep,
}));
// useInstanceFeatures reads apiAppShell.js directly, not the api barrel (#16562).
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: mocks.getInstanceFeatures,
}));

const goal = (overrides) => ({
  status: 'active',
  horizon: '1-year',
  progress: 40,
  progressHistory: [],
  createdAt: new Date().toISOString(),
  ...overrides,
});

// Settle the instance-feature read so its state update lands inside the test.
const renderWidget = async (initialEntries = ['/']) => {
  render(
    <MemoryRouter initialEntries={initialEntries}>
      <GoalProgressWidget />
    </MemoryRouter>
  );
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetInstanceFeatureCache();
  __resetTimeTickForTests();
  mocks.socketEvents.clear();
  mocks.getInstanceFeatures.mockResolvedValue({
    features: [{ id: 'post', enabled: true }, { id: 'health', enabled: false }],
  });
  mocks.getPostStats.mockResolvedValue({ completedToday: false });
  mocks.resource = {
    loading: false,
    data: {
      goals: [
        goal({ id: 'g-film', title: 'Finish the film', category: 'creative' }),
        goal({ id: 'g-tribe', title: 'Call the family', category: 'health', featureAreas: ['tribe'] }),
        goal({ id: 'g-fit', title: 'Stay fit', category: 'health', featureAreas: ['post', 'bodyHealth'] }),
      ],
    },
  };
});

describe('GoalProgressWidget related pages', () => {
  it('links each goal to the pages for its category on its own row', async () => {
    await renderWidget();

    expect(screen.getByRole('link', { name: 'Writers Room' }).getAttribute('href')).toBe('/writers-room');
    expect(screen.getByRole('link', { name: 'Music Video' }).getAttribute('href')).toBe('/music-video');
    expect(screen.getByRole('link', { name: 'Film' }).getAttribute('href')).toBe('/film');
    expect(screen.getByRole('link', { name: 'Music' }).getAttribute('href')).toBe('/music');
    await waitFor(() => expect(screen.getByRole('link', { name: 'Daily POST' })).toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F'));
  });

  it('preserves the current route query in the Daily POST chip returnTo', async () => {
    await renderWidget(['/?layout=daily-focus']);

    await waitFor(() => expect(screen.getByRole('link', { name: 'Daily POST' }))
      .toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F%3Flayout%3Ddaily-focus'));
  });

  it('uses the per-goal override instead of the category default', async () => {
    await renderWidget();

    expect(screen.getByRole('link', { name: 'Tribe' }).getAttribute('href')).toBe('/tribe');
    // Health's category default includes Body Health; the override on this goal replaces it.
    expect(screen.queryAllByRole('link', { name: 'Body Health' })).toHaveLength(0);
  });

  it('hides an overridden page whose feature is switched off', async () => {
    await renderWidget();

    await waitFor(() => expect(screen.getByRole('link', { name: 'Daily POST' })).toBeTruthy());
    expect(screen.queryAllByRole('link', { name: 'Body Health' })).toHaveLength(0);
  });

  it('keeps each goal title linked to its detail page', async () => {
    await renderWidget();

    expect(screen.getByRole('link', { name: /Finish the film/ }).getAttribute('href')).toBe('/goals/list/g-film');
  });

  it('reports a dashboard POST shown impression only when the post goal link enters the viewport', async () => {
    const observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
      trigger(isIntersecting) {
        this.callback([{ isIntersecting }]);
      }
    });
    try {
      await renderWidget();
      await waitFor(() => expect(screen.getByRole('link', { name: 'Daily POST' })).toBeTruthy());
      await waitFor(() => expect(observers).toHaveLength(1));
      expect(mocks.getPostStats).toHaveBeenCalledWith(undefined, { silent: true });
      expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

      act(() => observers[0].trigger(true));
      expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
      expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('suppresses dashboard POST shown impressions when POST is already completed today', async () => {
    mocks.getPostStats.mockResolvedValue({ completedToday: true });
    const observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {
        this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
    });
    try {
      await renderWidget();
      await waitFor(() => expect(mocks.getPostStats).toHaveBeenCalledWith(undefined, { silent: true }));
      expect(screen.getByRole('link', { name: 'Daily POST' })).toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F');
      expect(observers).toHaveLength(0);
      expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fails closed on dashboard POST shown impressions when POST stats are unavailable', async () => {
    mocks.getPostStats.mockRejectedValue(new Error('offline'));
    const observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {
        this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
    });
    try {
      await renderWidget();
      await waitFor(() => expect(mocks.getPostStats).toHaveBeenCalledWith(undefined, { silent: true }));
      expect(screen.getByRole('link', { name: 'Daily POST' })).toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F');
      expect(observers).toHaveLength(0);
      expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not report a POST shown impression or fetch POST stats when the post feature is disabled', async () => {
    mocks.getInstanceFeatures.mockResolvedValue({
      features: [{ id: 'post', enabled: false }, { id: 'health', enabled: false }],
    });
    await renderWidget();

    expect(screen.queryByRole('link', { name: 'Daily POST' })).toBeNull();
    expect(mocks.getPostStats).not.toHaveBeenCalled();
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('does not fetch POST stats when no active goal links to post', async () => {
    mocks.resource = {
      loading: false,
      data: {
        goals: [
          goal({ id: 'g-film', title: 'Finish the film', category: 'creative' }),
        ],
      },
    };
    await renderWidget();

    expect(screen.queryByRole('link', { name: 'Daily POST' })).toBeNull();
    expect(mocks.getPostStats).not.toHaveBeenCalled();
    expect(mocks.socketEvents.get('review:queue:changed')?.options?.enabled).toBe(false);
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('invalidates POST completion state on review:queue:changed so a hidden goal card becoming visible after completion does not report a stale shown impression', async () => {
    mocks.getPostStats
      .mockResolvedValueOnce({ completedToday: false })
      .mockResolvedValueOnce({ completedToday: true });
    const observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        this.disconnected = false;
        observers.push(this);
      }
      observe() {}
      disconnect() {
        this.disconnected = true;
      }
      trigger(isIntersecting) {
        if (!this.disconnected) this.callback([{ isIntersecting }]);
      }
    });
    try {
      await renderWidget();
      await waitFor(() => expect(observers).toHaveLength(1));
      expect(mocks.socketEvents.get('review:queue:changed')?.options?.enabled).toBe(true);
      expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

      // POST completes elsewhere while the goal card is still below the fold.
      await act(async () => {
        mocks.socketEvents.get('review:queue:changed').handler();
      });

      await waitFor(() => expect(mocks.getPostStats).toHaveBeenCalledTimes(2));
      expect(observers[0].disconnected).toBe(true);
      // Even if the card scrolls into view now, no PostPromptShown is mounted.
      act(() => observers[0].trigger(true));
      expect(observers).toHaveLength(1);
      expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('discards a stale in-flight POST stats read that resolves after a newer completion refresh', async () => {
    let resolveFirst;
    const firstRead = new Promise((resolve) => { resolveFirst = resolve; });
    mocks.getPostStats
      .mockReturnValueOnce(firstRead)
      .mockResolvedValueOnce({ completedToday: true });
    const observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {
        this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
    });
    try {
      await renderWidget();
      await waitFor(() => expect(mocks.getPostStats).toHaveBeenCalledTimes(1));

      // Completion event arrives while the initial read is still in flight.
      await act(async () => {
        mocks.socketEvents.get('review:queue:changed').handler();
      });
      await waitFor(() => expect(mocks.getPostStats).toHaveBeenCalledTimes(2));

      // Stale pre-completion response finally resolves with completedToday: false.
      await act(async () => {
        resolveFirst({ completedToday: false });
      });

      expect(observers).toHaveLength(0);
      expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('re-fetches POST completion state when the local day rolls over on an open dashboard', async () => {
    vi.useFakeTimers();
    const observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {
        this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
    });
    try {
      // 23:30 local time on day 1 — POST already done today.
      vi.setSystemTime(new Date(2026, 11, 26, 23, 30, 0));
      mocks.getPostStats
        .mockResolvedValueOnce({ completedToday: true })
        .mockResolvedValueOnce({ completedToday: false });

      render(
        <MemoryRouter initialEntries={['/']}>
          <GoalProgressWidget />
        </MemoryRouter>
      );
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await Promise.resolve(); });

      expect(mocks.getPostStats).toHaveBeenCalledTimes(1);
      expect(observers).toHaveLength(0);
      expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

      // Advance 1 hour across local midnight to 00:30 on day 2.
      await act(async () => {
        vi.advanceTimersByTime(3600000);
        await Promise.resolve();
      });
      await act(async () => { await Promise.resolve(); });

      expect(mocks.getPostStats).toHaveBeenCalledTimes(2);
      expect(observers).toHaveLength(1);
      expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
      expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('GoalProgressWidget stalled goals', () => {
  it('counts companion-app goals from their creation date and check-ins, except a deferred one', async () => {
    const phoneGoal = (id, extra) => ({ id, title: `Example ${id}`, status: 'active', createdDate: '2020-01-01', progressHistory: [], ...extra });
    mocks.resource = {
      loading: false,
      data: {
        goals: [
          phoneGoal('a'),
          phoneGoal('later', { deferredUntil: '2999-01-01' }),
          phoneGoal('b', { checkIns: [{ date: '2020-02-01', progressPct: 10 }] }),
          phoneGoal('c', { checkIns: [{ date: new Date().toISOString().slice(0, 10), progressPct: 10 }] }),
          phoneGoal('d', { progressLog: [{ id: 'prog-1', date: new Date().toISOString().slice(0, 10), note: 'Two hours' }] }),
        ],
      },
    };

    await renderWidget();

    expect(screen.getByText('2 goals stalled (14+ days without an update)')).toBeTruthy();
  });
});
