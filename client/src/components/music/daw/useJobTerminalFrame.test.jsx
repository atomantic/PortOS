import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { MockEventSource } from '../../../test/mockEventSource';
import useJobTerminalFrame from './useJobTerminalFrame';

beforeEach(() => { MockEventSource.reset(); vi.stubGlobal('EventSource', MockEventSource); });
afterEach(() => { vi.unstubAllGlobals(); });

it('resolves each awaited job with its terminal frame, and a closed stream as an error', async () => {
  const { result } = renderHook(() => useJobTerminalFrame());
  let done;
  act(() => { done = result.current.waitFor('/jobs/a/events'); });
  const first = MockEventSource.instances.at(-1);
  expect(first.url).toBe('/jobs/a/events');
  act(() => first.emit({ type: 'progress', progress: 0.5 }));
  expect(result.current.progress).toEqual({ type: 'progress', progress: 0.5 });
  act(() => first.emit({ type: 'complete', result: { audioFilename: 'a.wav' } }));
  await expect(done).resolves.toEqual({ type: 'complete', result: { audioFilename: 'a.wav' } });

  act(() => { done = result.current.waitFor('/jobs/b/events'); });
  act(() => MockEventSource.instances.at(-1).fail());
  await expect(done).resolves.toMatchObject({ type: 'error' });
  expect(result.current.progress).toBeNull();
});
