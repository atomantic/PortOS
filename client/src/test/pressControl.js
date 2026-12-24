import { act } from '@testing-library/react';

/** Press a control with the keyboard, as `user` would after tabbing to it. */
export async function pressControl(user, control, key = '{Enter}') {
  act(() => control.focus());
  await user.keyboard(key);
}
