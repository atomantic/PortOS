import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import useRangePick from './useRangePick';

const list = (from, to) => Array.from({ length: to - from + 1 }, (_, n) => ({ key: `k${from + n}` }));

function setup() {
  const { result, rerender } = renderHook(({ items, active }) => {
    const [picks, setPicks] = useState(() => new Map());
    return { picks, click: useRangePick(items, setPicks, active) };
  }, { initialProps: { items: list(1, 20), active: true } });
  return {
    rerender,
    click: (n, shiftKey = false) => act(() => result.current.click({ key: `k${n}` }, { shiftKey })),
    picked: () => [...result.current.picks.keys()].map((key) => Number(key.slice(1))).sort((a, b) => a - b),
  };
}

describe('useRangePick', () => {
  it('adds the range from the last click, on and on, upwards too, and keeps what was selected', () => {
    const { click, picked } = setup();
    click(1);
    click(8, true);
    expect(picked()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    click(10, true);
    expect(picked()).toHaveLength(10);
    click(18);
    click(16, true);
    expect(picked()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 16, 17, 18]);
    click(17);
    expect(picked()).not.toContain(17);
  });

  it('is a plain click when the last item left the list or selecting ended in between', () => {
    const { click, picked, rerender } = setup();
    click(1);
    rerender({ items: list(5, 20), active: true });
    click(8, true);
    expect(picked()).toEqual([1, 8]);
    rerender({ items: list(5, 20), active: false });
    rerender({ items: list(5, 20), active: true });
    click(12, true);
    expect(picked()).toEqual([1, 8, 12]);
  });
});
