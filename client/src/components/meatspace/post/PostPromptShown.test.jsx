import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { SurfaceVisibilityContext } from '../../../hooks/useSurfaceVisibility.js';
import { __resetPostPromptDwellMsForTests } from '../../../lib/postPromptDwell.js';

const mocks = vi.hoisted(() => ({
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: mocks.reportPostFunnelStep,
}));

import PostPromptShown, { POST_PROMPT_DWELL_MS } from './PostPromptShown.jsx';

describe('PostPromptShown', () => {
  let observers;
  let originalVisibilityDescriptor;

  const setVisibilityState = (state) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => state,
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    __resetPostPromptDwellMsForTests();
    vi.useFakeTimers();
    observers = [];
    originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    setVisibilityState('visible');
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        this.observed = [];
        this.disconnected = false;
        this.queuedRecords = [];
        observers.push(this);
      }
      observe(node) {
        this.observed.push(node);
      }
      disconnect() {
        this.disconnected = true;
      }
      takeRecords() {
        const records = this.queuedRecords;
        this.queuedRecords = [];
        return records;
      }
      queueRecords(entries) {
        this.queuedRecords.push(...entries);
      }
      trigger(isIntersecting) {
        this.callback([{ isIntersecting }]);
      }
      triggerEntries(entries) {
        this.callback(entries);
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
    } else {
      delete document.visibilityState;
    }
  });

  it('defaults to a 1500ms continuous dwell window before reporting shown once', () => {
    expect(POST_PROMPT_DWELL_MS).toBe(1500);
    render(<PostPromptShown surface="dashboard" />);
    expect(observers).toHaveLength(1);
    expect(observers[0].observed).toHaveLength(1);

    act(() => observers[0].trigger(false));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS * 2));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => observers[0].trigger(true));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    expect(observers[0].disconnected).toBe(false);

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    expect(observers[0].disconnected).toBe(true);

    // Subsequent observer callbacks do not double-report.
    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
  });

  it('cancels and resets the dwell timer when leaving the viewport before the dwell window expires', () => {
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 200));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Prompt scrolls out of view before dwell completes.
    act(() => observers[0].trigger(false));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Re-entering requires a fresh full dwell window.
    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('does not report in a hidden tab even when intersecting until the tab becomes visible for the full dwell', () => {
    setVisibilityState('hidden');
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS * 2));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    setVisibilityState('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    expect(observers[0].disconnected).toBe(true);
  });

  it('cancels and resets the dwell timer when the tab becomes hidden before the dwell window expires', () => {
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 300));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    setVisibilityState('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Returning to the tab requires a full fresh dwell window.
    setVisibilityState('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('does not report when the tab becomes visible after the prompt scrolled back offscreen', () => {
    setVisibilityState('hidden');
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    act(() => observers[0].trigger(false));
    setVisibilityState('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('cancels the pending dwell timer and disconnects without reporting if unmounted before dwell expires', () => {
    const { unmount } = render(<PostPromptShown surface="dashboard" />);
    expect(observers).toHaveLength(1);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 100));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    unmount();
    expect(observers[0].disconnected).toBe(true);

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('does not emit shown while SurfaceVisibilityContext is false, cancels on deactivation, and deduplicates per mount', () => {
    const { rerender } = render(
      <SurfaceVisibilityContext.Provider value={false}>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    expect(observers).toHaveLength(0);
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    rerender(
      <SurfaceVisibilityContext.Provider value>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    expect(observers).toHaveLength(1);
    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 200));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Surface hides before dwell finishes -> timer cancels.
    rerender(
      <SurfaceVisibilityContext.Provider value={false}>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Reactivating requires a fresh full dwell.
    rerender(
      <SurfaceVisibilityContext.Provider value>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    expect(observers).toHaveLength(2);
    act(() => observers[1].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');

    // Toggling surface visibility off and back on does not double-report for the same mount.
    rerender(
      <SurfaceVisibilityContext.Provider value={false}>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    rerender(
      <SurfaceVisibilityContext.Provider value>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    expect(observers).toHaveLength(2);
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['hidden', { hidden: true }],
    ['inert', { inert: true }],
    ['aria-hidden="true"', { 'aria-hidden': 'true' }],
    ['display: none', { style: { display: 'none' } }],
  ])('does not emit shown when an ancestor has %s', (_label, ancestorProps) => {
    render(
      <div {...ancestorProps}>
        <div>
          <PostPromptShown surface="dashboard" />
        </div>
      </div>,
    );
    expect(observers).toHaveLength(1);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS * 2));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    expect(observers[0].disconnected).toBe(false);
  });

  it.each([
    ['hidden', { hidden: true }],
    ['inert', { inert: true }],
    ['aria-hidden="true"', { 'aria-hidden': 'true' }],
    ['display: none', { style: { display: 'none' } }],
  ])('cancels and resets the dwell timer when an ancestor gains %s before dwell expires', async (_label, ancestorProps) => {
    const { rerender } = render(
      <div>
        <div>
          <PostPromptShown surface="dashboard" />
        </div>
      </div>,
    );
    expect(observers).toHaveLength(1);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 300));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    rerender(
      <div {...ancestorProps}>
        <div>
          <PostPromptShown surface="dashboard" />
        </div>
      </div>,
    );
    await act(async () => {});

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    rerender(
      <div>
        <div>
          <PostPromptShown surface="dashboard" />
        </div>
      </div>,
    );
    await act(async () => {});

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it.each([
    ['inert', { inert: true }],
    ['hidden', { hidden: true }],
  ])('emits shown once after an ancestor %s attribute is removed while intersecting for the full dwell', async (_label, ancestorProps) => {
    const { rerender } = render(
      <div {...ancestorProps}>
        <div>
          <PostPromptShown surface="dashboard" />
        </div>
      </div>,
    );
    expect(observers).toHaveLength(1);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    rerender(
      <div>
        <div>
          <PostPromptShown surface="dashboard" />
        </div>
      </div>,
    );
    // MutationObserver callbacks flush asynchronously in a microtask.
    await act(async () => {});
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    expect(observers[0].disconnected).toBe(true);
  });

  it('supports an explicit dwellMs override for isolated tests', () => {
    render(<PostPromptShown surface="dashboard" dwellMs={400} />);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(399));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('resets the dwell timer when a batched IntersectionObserver callback contains an exit before reentry', () => {
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 100));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Batched exit + reentry interrupts continuous dwell; must wait a full fresh 1500ms.
    act(() => observers[0].triggerEntries([{ isIntersecting: false }, { isIntersecting: true }]));
    act(() => vi.advanceTimersByTime(100));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 101));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('drains queued IntersectionObserver records at expiry so an undelivered exit blocks or restarts dwell', () => {
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // An exit is already queued when the dwell timer expires.
    observers[0].queueRecords([{ isIntersecting: false }]);
    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Re-enter and queue an exit+reentry right before expiry: restarts a full dwell.
    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    observers[0].queueRecords([{ isIntersecting: false }, { isIntersecting: true }]);
    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('ignores stale IntersectionObserver callbacks delivered after SurfaceVisibilityContext deactivation', () => {
    const { rerender } = render(
      <SurfaceVisibilityContext.Provider value>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    expect(observers).toHaveLength(1);

    // Deactivate surface context; observer 0 is disconnected.
    rerender(
      <SurfaceVisibilityContext.Provider value={false}>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    expect(observers[0].disconnected).toBe(true);

    // Delivering a queued callback on the disconnected observer must not arm or report.
    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    // Reactivating creates a fresh observer that requires a full dwell; stale observer remains inert.
    rerender(
      <SurfaceVisibilityContext.Provider value>
        <PostPromptShown surface="dashboard" />
      </SurfaceVisibilityContext.Provider>,
    );
    expect(observers).toHaveLength(2);

    act(() => observers[0].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => observers[1].trigger(true));
    act(() => vi.advanceTimersByTime(POST_PROMPT_DWELL_MS - 1));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });
});
