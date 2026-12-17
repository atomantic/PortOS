/**
 * Run `read` now, or once more after the read in flight when one is running, so a burst of
 * change events (a batch of renders settling) costs at most two reads. Returns the trigger.
 *
 * Use when: a page re-reads a record or list from socket change events.
 */

import { useCallback, useRef } from 'react';

export default function useCoalescedRead(read) {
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
  return run;
}
