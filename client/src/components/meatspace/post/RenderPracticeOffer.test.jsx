import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';
import { createDockPane } from '../../../lib/dockLayout.js';
import DockWorkspace from '../../ui/dock/DockWorkspace.jsx';
import Drawer from '../../Drawer.jsx';
import Modal from '../../ui/Modal.jsx';

const mock = vi.hoisted(() => ({ getInstanceFeatures: vi.fn(), getPostStats: vi.fn(), reportPostFunnelStep: vi.fn() }));
vi.mock('../../../services/apiMeatspace.js', () => ({ getPostStats: mock.getPostStats }));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getInstanceFeatures: mock.getInstanceFeatures }));
vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: mock.reportPostFunnelStep }));

import RenderPracticeOffer, { __resetRenderPracticeOfferCache } from './RenderPracticeOffer';
import {
  STATUS_CACHE_KEY,
  markPostCompletedToday,
  readCachedPostStatus,
} from '../../../lib/postCompletionCache.js';

const PAGE = '/music-video/example/shots?shot=3';
const show = async () => {
  const view = render(<MemoryRouter initialEntries={[PAGE]}><RenderPracticeOffer /></MemoryRouter>);
  await act(async () => {});
  return view;
};
const link = () => screen.queryByRole('link', { name: 'One-minute drill' });

describe('RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('opens one drill in a new tab without returnTo and counts as shown', async () => {
    await show();
    const offerLink = link();
    const url = new URL(offerLink.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render' });
    expect(url.searchParams.has('returnTo')).toBe(false);
    expect(offerLink).toHaveAttribute('target', '_blank');
    expect(offerLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(mock.reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]);
  });

  it('caches daily POST completion status across repeated mounts without extra getPostStats requests', async () => {
    const first = await show();
    expect(link()).toBeInTheDocument();
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);
    first.unmount();

    // Second mount renders synchronously from cache without waiting on another stats call.
    render(<MemoryRouter initialEntries={[PAGE]}><RenderPracticeOffer /></MemoryRouter>);
    expect(link()).toBeInTheDocument();
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['POST is off', () => mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] })],
    ['the feature list cannot be read', () => mock.getInstanceFeatures.mockRejectedValue(new Error('offline'))],
    ['POST is done today', () => mock.getPostStats.mockResolvedValue({ completedToday: true })],
    ['the POST read fails', () => mock.getPostStats.mockRejectedValue(new Error('offline'))],
  ])('shows nothing when %s', async (_why, arrange) => {
    arrange();
    const { container } = await show();
    expect(container).toBeEmptyDOMElement();
    expect(mock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('renders only one pill across concurrent mounts and promotes the next mount when the owner unmounts', async () => {
    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="first"><RenderPracticeOffer /></div>
        <div data-testid="second"><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('first').querySelector('a')).not.toBeNull();
    expect(screen.getByTestId('second').querySelector('a')).toBeNull();
    expect(mock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    view.rerender(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="first" />
        <div data-testid="second"><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('second').querySelector('a')).not.toBeNull();
    view.unmount();
  });

  it('hides all mounted offers immediately without promoting fallbacks and stays hidden until the next local day', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 4, 6, 9) });
    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <RenderPracticeOffer />
        <RenderPracticeOffer />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);
    expect(mock.reportPostFunnelStep).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryAllByRole('link', { name: 'One-minute drill' })).toHaveLength(0);
    view.unmount();

    vi.setSystemTime(new Date(2026, 4, 6, 23, 59));
    const later = await show();
    expect(link()).toBeNull();
    later.unmount();

    vi.setSystemTime(new Date(2026, 4, 7, 9));
    await show();
    expect(link()).toBeInTheDocument();
  });

  it('hides mounted offers without promoting fallbacks and suppresses new mounts when POST completes after a cached false', async () => {
    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <RenderPracticeOffer />
        <RenderPracticeOffer />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);

    act(() => {
      markPostCompletedToday();
    });
    expect(screen.queryAllByRole('link', { name: 'One-minute drill' })).toHaveLength(0);
    expect(readCachedPostStatus()).toBe(true);
    view.unmount();

    // Opening another render surface the same day stays hidden without refetching.
    const next = await show();
    expect(link()).toBeNull();
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);
    next.unmount();
  });

  it('reconciles cross-tab completion via storage events after a cached false', async () => {
    const view = await show();
    expect(link()).toBeInTheDocument();

    localStorage.setItem(STATUS_CACHE_KEY, JSON.stringify({ day: new Date().toDateString(), completedToday: true }));
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: STATUS_CACHE_KEY }));
    });
    expect(link()).toBeNull();
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('revalidates cached false on focus/visibility return with a single shared request across mounts', async () => {
    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <RenderPracticeOffer />
        <RenderPracticeOffer />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);

    mock.getPostStats.mockResolvedValue({ completedToday: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(mock.getPostStats).toHaveBeenCalledTimes(2);
    expect(screen.queryAllByRole('link', { name: 'One-minute drill' })).toHaveLength(0);

    // Once completedToday is true, further tab returns do not refetch.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(mock.getPostStats).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('ignores stale false responses that resolve after completion or a newer refresh', async () => {
    let resolveStale;
    mock.getPostStats.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStale = resolve;
    }));

    const view = await show();
    expect(link()).toBeNull();

    act(() => {
      markPostCompletedToday();
    });
    await act(async () => {
      resolveStale({ completedToday: false });
    });

    expect(readCachedPostStatus()).toBe(true);
    expect(link()).toBeNull();
    view.unmount();
  });

  it('hands off slot ownership when switching preserved DockWorkspace tabs with both offers mounted', async () => {
    function DockHarness() {
      const [layout, setLayout] = useState(() => createDockPane('main', ['first', 'second'], 'first'));
      return (
        <MemoryRouter initialEntries={[PAGE]}>
          <DockWorkspace
            layout={layout}
            onLayoutChange={setLayout}
            ariaLabel="Test dock"
            panels={[
              { id: 'first', title: 'First', content: <div data-testid="panel-first"><RenderPracticeOffer /></div> },
              { id: 'second', title: 'Second', content: <div data-testid="panel-second"><RenderPracticeOffer /></div> },
            ]}
          />
        </MemoryRouter>
      );
    }

    const view = render(<DockHarness />);
    await act(async () => {});

    // Initially First tab is active and owns the slot.
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('panel-first').querySelector('a')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'One-minute drill' })).toBeVisible();

    // Switch to Second tab: DockWorkspace retains First mounted (hidden) and mounts Second.
    fireEvent.click(screen.getByRole('tab', { name: 'Second' }));
    await act(async () => {});

    expect(screen.getByTestId('panel-first')).toBeInTheDocument();
    expect(screen.getByTestId('panel-second')).toBeInTheDocument();
    expect(screen.getAllByRole('tabpanel', { hidden: true })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('panel-first').querySelector('a')).toBeNull();
    expect(screen.getByTestId('panel-second').querySelector('a')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'One-minute drill' })).toBeVisible();

    // Switch back to First tab with both offers still mounted: First reclaims the slot.
    fireEvent.click(screen.getByRole('tab', { name: 'First' }));
    await act(async () => {});

    expect(screen.getByTestId('panel-first')).toBeInTheDocument();
    expect(screen.getByTestId('panel-second')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('panel-first').querySelector('a')).not.toBeNull();
    expect(screen.getByTestId('panel-second').querySelector('a')).toBeNull();
    expect(screen.getByRole('link', { name: 'One-minute drill' })).toBeVisible();
    view.unmount();
  });

  it('releases slot ownership when a plain DOM ancestor becomes hidden and promotes the visible offer', async () => {
    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="first" hidden={false}><RenderPracticeOffer /></div>
        <div data-testid="second" hidden><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('first').querySelector('a')).not.toBeNull();
    expect(screen.getByTestId('second').querySelector('a')).toBeNull();

    view.rerender(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="first" hidden><RenderPracticeOffer /></div>
        <div data-testid="second" hidden={false}><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('first').querySelector('a')).toBeNull();
    expect(screen.getByTestId('second').querySelector('a')).not.toBeNull();

    view.rerender(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="first" hidden={false}><RenderPracticeOffer /></div>
        <div data-testid="second" style={{ display: 'none' }}><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('first').querySelector('a')).not.toBeNull();
    expect(screen.getByTestId('second').querySelector('a')).toBeNull();
    view.unmount();
  });

  it('does not starve an active below-the-fold surface when IntersectionObserver reports not intersecting', async () => {
    let observerCallback = null;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { observerCallback = callback; }
      observe() { observerCallback([{ isIntersecting: false }]); }
      disconnect() {}
    });

    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="hidden-above" hidden><RenderPracticeOffer /></div>
        <div data-testid="below-fold"><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});

    // The active below-fold offer still owns the slot and renders its link,
    // while funnel impression telemetry waits for viewport intersection.
    expect(screen.getByTestId('hidden-above').querySelector('a')).toBeNull();
    expect(screen.getByTestId('below-fold').querySelector('a')).not.toBeNull();
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(mock.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => {
      observerCallback?.([{ isIntersecting: true }]);
    });
    expect(mock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
    view.unmount();
  });

  it.each([
    ['inert', { inert: true }],
    ['aria-hidden="true"', { 'aria-hidden': 'true' }],
  ])('does not claim the slot or emit shown when an ancestor has %s, and acquires once cleared', async (_label, attrs) => {
    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="host" {...attrs}><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});

    expect(screen.getByTestId('host').querySelector('a')).toBeNull();
    expect(mock.reportPostFunnelStep).not.toHaveBeenCalled();

    view.rerender(
      <MemoryRouter initialEntries={[PAGE]}>
        <div data-testid="host"><RenderPracticeOffer /></div>
      </MemoryRouter>,
    );
    await act(async () => {});

    expect(screen.getByTestId('host').querySelector('a')).not.toBeNull();
    expect(mock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
    view.unmount();
  });

  it('releases background slot to a foreground Drawer offer on open and re-acquires it on close', async () => {
    function DrawerHarness({ open, showForeground = true }) {
      return (
        <MemoryRouter initialEntries={[PAGE]}>
          <div data-testid="background">
            <RenderPracticeOffer />
          </div>
          <Drawer open={open} onClose={() => {}} title="Shot editor">
            <div data-testid="drawer-body">
              {showForeground && <RenderPracticeOffer />}
            </div>
          </Drawer>
        </MemoryRouter>
      );
    }

    const view = render(<DrawerHarness open={false} />);
    await act(async () => {});

    // Background batch offer owns the slot while the Drawer is closed.
    expect(screen.getByTestId('background').querySelector('a')).not.toBeNull();
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);

    // Opening the Drawer isolates the background with inert + aria-hidden="true";
    // background releases the slot and the foreground Drawer offer acquires it.
    view.rerender(<DrawerHarness open />);
    await act(async () => {});

    expect(screen.getByTestId('background').querySelector('a')).toBeNull();
    expect(screen.getByTestId('drawer-body').querySelector('a')).not.toBeNull();
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);

    // Closing the Drawer clears modal isolation and the background offer re-acquires the slot.
    view.rerender(<DrawerHarness open={false} />);
    await act(async () => {});

    expect(screen.getByTestId('background').querySelector('a')).not.toBeNull();
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    view.unmount();
  });

  it('emits no shown event for a background offer mounted behind an open Modal and hides all surfaces on dismiss', async () => {
    function ModalHarness({ open, showBackground }) {
      return (
        <MemoryRouter initialEntries={[PAGE]}>
          <div data-testid="background">
            {showBackground && <RenderPracticeOffer />}
          </div>
          <Modal open={open} onClose={() => {}} ariaLabel="Blocking modal">
            <button type="button">Inside modal</button>
          </Modal>
        </MemoryRouter>
      );
    }

    const view = render(<ModalHarness open showBackground={false} />);
    await act(async () => {});

    // Mount background offer while Modal is already isolating the background subtree.
    view.rerender(<ModalHarness open showBackground />);
    await act(async () => {});

    expect(screen.getByTestId('background').querySelector('a')).toBeNull();
    expect(mock.reportPostFunnelStep).not.toHaveBeenCalled();

    // Closing the Modal restores visibility so the background offer acquires the slot.
    view.rerender(<ModalHarness open={false} showBackground />);
    await act(async () => {});

    expect(screen.getByTestId('background').querySelector('a')).not.toBeNull();
    expect(mock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    // Dismissing hides the offer for the rest of the day.
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.getByTestId('background').querySelector('a')).toBeNull();
    view.unmount();
  });
});
