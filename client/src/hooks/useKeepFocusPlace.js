/**
 * `const ref = useKeepFocusPlace()` for a block that goes away with its own pressed button, such as an error row with Retry.
 *
 * Use when: the block cannot know what comes instead of it. The nearest element around it that is still on the page takes
 * keyboard focus, unless something else did in the same change. Where the replacement is known, use `useSwapFocus`.
 */

import { useLayoutEffect, useRef } from 'react';
import { keepPlaceAround } from '../lib/keyboardControl.js';

export default function useKeepFocusPlace() {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const block = ref.current;
    return () => keepPlaceAround(block);
  }, []);
  return ref;
}
