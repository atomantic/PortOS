/**
 * `const ref = useSwapFocus(running)` moves keyboard focus to the control that takes the place of the pressed one.
 *
 * Use when: a button is replaced by another one (Start and Cancel, Collapse and Expand) or by an inline form. Pass the
 * state that swaps them and put the one ref on what each state shows. Leave it out of a form that focuses its own field.
 * On an element that is no control the ref moves focus to that group. Modals use `useFocusTrap`.
 */

import { useEffect, useLayoutEffect, useRef } from 'react';
import { keepKeyboardControl, takeKeyboardPlace } from '../lib/keyboardControl.js';

export default function useSwapFocus(state) {
  const ref = useRef(null);
  const was = useRef(state);
  useEffect(keepKeyboardControl, []);
  useLayoutEffect(() => {
    if (was.current === state) return;
    was.current = state;
    takeKeyboardPlace(ref.current);
  });
  return ref;
}
