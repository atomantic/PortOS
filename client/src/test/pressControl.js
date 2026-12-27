import { act, fireEvent } from '@testing-library/react';

/** Press a control with the keyboard, as `user` would after tabbing to it. */
export async function pressControl(user, control, key = '{Enter}') {
  act(() => control.focus());
  await user.keyboard(key);
}

// A browser drops focus to <body> when the focused control becomes disabled, and says so with a focusout from it. The test DOM keeps it there.
export function dropFocus() {
  const control = document.activeElement;
  if (control === document.body) return;
  const sink = document.body.appendChild(document.createElement('input'));
  const swallow = (event) => event.stopImmediatePropagation();
  for (const type of ['focusin', 'focusout']) window.addEventListener(type, swallow, true);
  sink.focus();
  sink.remove();
  for (const type of ['focusin', 'focusout']) window.removeEventListener(type, swallow, true);
  fireEvent.focusOut(control);
}
