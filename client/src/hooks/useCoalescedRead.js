/**
 * Run `read` now, or once more after the read in flight when one is running, so a burst of
 * change events (a batch of renders settling) costs at most two reads. Returns the trigger.
 *
 * With `delay`, the trigger also waits until the events stop for that long, so a burst of one
 * event per item costs one read.
 *
 * Use when: a page re-reads a record or list from socket change events.
 */

import { useCallback, useRef } from 'react';
import useCancelableDebounce from './useCancelableDebounce';

export default function useCoalescedRead(read, { delay = 0 } = {}) {
  const state = useRef({ running: false, again: false });
  const run = useCallback(() => {
    if (state.current.running) { state.current.again = true; return; }
    state.current = { running: true, again: false };
    Promise.resolve(read()).finally(() => {
      const again = state.current.again;
      state.current = { running: false, again: false };
      if (again) run();
    });
  }, [read]);
  const [schedule] = useCancelableDebounce();
  const debounced = useCallback(() => schedule(run, delay), [schedule, run, delay]);
  return delay ? debounced : run;
}
