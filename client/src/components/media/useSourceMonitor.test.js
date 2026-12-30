import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import useSourceMonitor from './useSourceMonitor.js';

const first = { id: 'take-1', fps: 24, numFrames: 288 };
const second = { id: 'take-2', fps: 24, numFrames: 288 };

it('keeps the marks of a take that is opened again, and drops them for another take', () => {
  const { result } = renderHook(() => useSourceMonitor());
  act(() => result.current.markSource({ inSec: 1 }));
  expect(result.current.source).toBeNull();

  act(() => result.current.openSource(first));
  expect(result.current.source).toEqual({ clip: first, inSec: null, outSec: null, seek: null, matchedSec: null });
  act(() => result.current.markSource({ inSec: 2.01 }));
  act(() => result.current.markSource({ outSec: 5 }));
  expect(result.current.source).toMatchObject({ inSec: 2, outSec: 5 });
  // Match Frame on the same take moves the picture only.
  act(() => result.current.openSource(first, { atSec: 3, matchedSec: 7 }));
  expect(result.current.source).toMatchObject({ inSec: 2, outSec: 5, seek: { sec: 3 }, matchedSec: 7 });

  act(() => result.current.openSource(second));
  expect(result.current.source).toMatchObject({ clip: second, inSec: null, outSec: null, seek: null, matchedSec: null });
  act(() => result.current.closeSource());
  expect(result.current.source).toBeNull();
});

it('takes a whole range from outside, snaps it and shows its start', () => {
  const { result } = renderHook(() => useSourceMonitor());
  act(() => result.current.openSource(first, { inSec: 2.03, outSec: 5.01 }));
  expect(result.current.source.inSec * 24).toBeCloseTo(49, 9);
  expect(result.current.source).toMatchObject({ outSec: 5, seek: { sec: result.current.source.inSec } });
  act(() => result.current.markSource({ inSec: null, outSec: null }));
  expect(result.current.source).toMatchObject({ inSec: null, outSec: null });
});
