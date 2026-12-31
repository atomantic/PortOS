import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { SurfaceVisibilityContext } from '../../../hooks/useSurfaceVisibility.js';

const mocks = vi.hoisted(() => ({
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: mocks.reportPostFunnelStep,
}));

import PostPromptShown from './PostPromptShown.jsx';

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
    observers = [];
    originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    setVisibilityState('visible');
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        this.observed = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(node) {
        this.observed.push(node);
      }
      disconnect() {
        this.disconnected = true;
      }
      trigger(isIntersecting) {
        this.callback([{ isIntersecting }]);
      }
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
    } else {
      delete document.visibilityState;
    }
  });

  it('does not report while offscreen, then reports once when entering the viewport', () => {
    render(<PostPromptShown surface="dashboard" />);
    expect(observers).toHaveLength(1);
    expect(observers[0].observed).toHaveLength(1);

    act(() => observers[0].trigger(false));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => observers[0].trigger(true));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    expect(observers[0].disconnected).toBe(true);

    // Subsequent observer callbacks do not double-report.
    act(() => observers[0].trigger(true));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
  });

  it('does not report in a hidden tab even when intersecting until the tab becomes visible', () => {
    setVisibilityState('hidden');
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    setVisibilityState('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    expect(observers[0].disconnected).toBe(true);
  });

  it('does not report when the tab becomes visible after the prompt scrolled back offscreen', () => {
    setVisibilityState('hidden');
    render(<PostPromptShown surface="dashboard" />);

    act(() => observers[0].trigger(true));
    act(() => observers[0].trigger(false));
    setVisibilityState('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    act(() => observers[0].trigger(true));
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('disconnects without reporting if unmounted before becoming visible', () => {
    const { unmount } = render(<PostPromptShown surface="dashboard" />);
    expect(observers).toHaveLength(1);

    unmount();
    expect(observers[0].disconnected).toBe(true);
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('does not emit shown while SurfaceVisibilityContext is false, then reports once when activated', () => {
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
    expect(observers).toHaveLength(1);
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
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();
    expect(observers[0].disconnected).toBe(false);
  });

  it.each([
    ['inert', { inert: true }],
    ['hidden', { hidden: true }],
  ])('emits shown once after an ancestor %s attribute is removed while intersecting', async (_label, ancestorProps) => {
    const { rerender } = render(
      <div {...ancestorProps}>
        <div>
          <PostPromptShown surface="dashboard" />
        </div>
      </div>,
    );
    expect(observers).toHaveLength(1);

    act(() => observers[0].trigger(true));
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

    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
    expect(observers[0].disconnected).toBe(true);
  });
});
