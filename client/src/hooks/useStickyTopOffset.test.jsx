import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { findStickyScrollOwner, useStickyTopOffset } from './useStickyTopOffset';

function StickyBar({ active = true, testId = 'bar', style = { position: 'sticky' } }) {
  const ref = useStickyTopOffset(active);
  return <div ref={ref} data-testid={testId} style={style}>Sticky bar</div>;
}

function mockHeight(el, height) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    top: 0, bottom: height, left: 0, right: 200, width: 200, height, x: 0, y: 0, toJSON: () => ({}),
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty('--port-sticky-owner-top-offset');
  document.documentElement.removeAttribute('data-sticky-scroll-owner');
});

describe('useStickyTopOffset', () => {
  it('registers offset only on the nearest vertical scroll container, never on outer ancestors or siblings', () => {
    const originalGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      if (el.dataset?.testid === 'outer' || el.dataset?.testid === 'owner' || el.dataset?.testid === 'sibling') {
        return { overflowY: 'auto', position: 'static' };
      }
      if (el.dataset?.testid === 'bar') {
        return { overflowY: 'visible', position: 'sticky' };
      }
      return originalGetComputedStyle(el);
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
      const h = this.dataset?.testid === 'bar' ? 120 : 0;
      return { top: 0, bottom: h, left: 0, right: 200, width: 200, height: h, x: 0, y: 0, toJSON: () => ({}) };
    });

    const { getByTestId, unmount } = render(
      <div data-testid="outer">
        <div data-testid="owner">
          <StickyBar />
        </div>
        <div data-testid="sibling" />
      </div>,
    );

    const outer = getByTestId('outer');
    const owner = getByTestId('owner');
    const sibling = getByTestId('sibling');

    expect(findStickyScrollOwner(getByTestId('bar'))).toBe(owner);
    expect(owner.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('128px');
    expect(owner.hasAttribute('data-sticky-scroll-owner')).toBe(true);
    expect(outer.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('');
    expect(sibling.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('');

    unmount();
    expect(owner.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('');
    expect(owner.hasAttribute('data-sticky-scroll-owner')).toBe(false);
  });

  it('uses the tallest active sticky bar on the same owner regardless of mount order', () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => ({
      overflowY: el.dataset?.testid === 'owner' ? 'auto' : 'visible',
      position: el.dataset?.testid?.startsWith('bar-') ? 'sticky' : 'static',
    }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
      const h = this.dataset?.testid === 'bar-tall' ? 200 : this.dataset?.testid === 'bar-short' ? 40 : 0;
      return { top: 0, bottom: h, left: 0, right: 200, width: 200, height: h, x: 0, y: 0, toJSON: () => ({}) };
    });

    const { getByTestId, rerender } = render(
      <div data-testid="owner">
        <StickyBar testId="bar-tall" active />
        <StickyBar testId="bar-short" active />
      </div>,
    );

    const owner = getByTestId('owner');
    expect(owner.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('208px');

    rerender(
      <div data-testid="owner">
        <StickyBar testId="bar-tall" active={false} />
        <StickyBar testId="bar-short" active />
      </div>,
    );

    expect(owner.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('48px');
  });

  it('clears the offset when computed position switches to static on resize', () => {
    let sticky = true;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => ({
      overflowY: el.dataset?.testid === 'owner' ? 'auto' : 'visible',
      position: el.dataset?.testid === 'bar' && sticky ? 'sticky' : 'static',
    }));

    const { getByTestId } = render(
      <div data-testid="owner">
        <StickyBar />
      </div>,
    );

    const owner = getByTestId('owner');
    mockHeight(getByTestId('bar'), 60);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(owner.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('68px');

    sticky = false;
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(owner.style.getPropertyValue('--port-sticky-owner-top-offset')).toBe('');
    expect(owner.hasAttribute('data-sticky-scroll-owner')).toBe(false);
  });
});
