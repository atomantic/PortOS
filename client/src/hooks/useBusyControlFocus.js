/**
 * `useBusyControlFocus()` gives keyboard focus back to a button or field that disables itself while it works.
 *
 * `App` mounts it once for every page, so a component needs no code for that. Focus returns when the control is enabled
 * again and nothing else took it. When the control left the page instead, what stayed around it takes focus, and Tab goes
 * on from where it stood. Focus stays away after a mouse press, or when the page used a key meanwhile (Space in a
 * player). See `lib/keyboardControl.js`.
 */

import { useEffect } from 'react';
import { keepKeyboardControl } from '../lib/keyboardControl.js';

export default function useBusyControlFocus() {
  useEffect(keepKeyboardControl, []);
}
