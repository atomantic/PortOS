// Windows an already-loaded list into 'show more' increments that reset on filter changes.

import { useCallback, useState } from 'react';

// The window snaps back to `step` whenever `resetKey` changes, derived during
// render so a stale oversized window never paints for one frame.
export default function useIncrementalWindow(total, step, resetKey) {
  const [state, setState] = useState({ key: resetKey, count: step });
  const count = state.key === resetKey ? state.count : step;
  const showMore = useCallback(() => {
    setState((prev) => ({ key: resetKey, count: (prev.key === resetKey ? prev.count : step) + step }));
  }, [resetKey, step]);
  return { count, remaining: Math.max(0, total - count), showMore };
}
