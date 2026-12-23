import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { passPointerFocusProps } from '../lib/a11yKeyboard.js';
import useBusyControlFocus from './useBusyControlFocus.js';
import useSwapFocus from './useSwapFocus.js';

let finish;

function Page({ vanishes = false, surface }) {
  useBusyControlFocus();
  const [state, setState] = useState('idle');
  const start = () => {
    setState('busy');
    finish = () => act(async () => setState(vanishes ? 'gone' : 'idle'));
  };
  return (
    <div {...surface}>
      {state !== 'gone' && <button type="button" disabled={state === 'busy'} onClick={start}>Analyze</button>}
      <button type="button">Next</button>
    </div>
  );
}

function Swap({ running }) {
  const ref = useSwapFocus(running);
  return running ? <p>Running</p> : <button ref={ref} type="button">Start</button>;
}

// A browser drops focus to <body> when the focused control becomes disabled, and says so with a focusout from it. The test DOM keeps it there.
const dropFocus = () => {
  const control = document.activeElement;
  if (control === document.body) return;
  const sink = document.body.appendChild(document.createElement('input'));
  const swallow = (event) => event.stopImmediatePropagation();
  for (const type of ['focusin', 'focusout']) window.addEventListener(type, swallow, true);
  sink.focus();
  sink.remove();
  for (const type of ['focusin', 'focusout']) window.removeEventListener(type, swallow, true);
  fireEvent.focusOut(control);
};
const analyze = () => screen.getByRole('button', { name: 'Analyze' });
const press = async (user) => {
  analyze().focus();
  await user.keyboard('{Enter}');
  expect(analyze()).toBeDisabled();
  dropFocus();
  expect(document.body).toHaveFocus();
};

it('returns focus to a button that disabled itself after a key press', async () => {
  const user = userEvent.setup();
  render(<Page />);
  await press(user);
  await finish();
  await waitFor(() => expect(analyze()).toHaveFocus());
});

it('leaves focus on the control the user moved to while the job ran', async () => {
  const user = userEvent.setup();
  render(<Page />);
  await press(user);
  screen.getByRole('button', { name: 'Next' }).focus();
  await finish();
  expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus();
});

it('leaves the keyboard with the page when the page used a key while the job ran', async () => {
  const user = userEvent.setup();
  const play = (event) => { if (event.target === document.body && event.key === ' ') event.preventDefault(); };
  window.addEventListener('keydown', play);
  render(<Page />);
  await press(user);
  await user.keyboard(' ');
  await finish();
  await new Promise((resolve) => setTimeout(resolve));
  expect(document.body).toHaveFocus();
  window.removeEventListener('keydown', play);
});

it('does nothing when the button is gone at the end, also when another button is swapped later', async () => {
  const user = userEvent.setup();
  render(<Page vanishes />);
  const later = render(<Swap running />);
  await press(user);
  await finish();
  expect(document.body).toHaveFocus();
  later.rerender(<Swap running={false} />);
  expect(document.body).toHaveFocus();
});

it('does not give the place of a removed control to one that is swapped later', async () => {
  const List = ({ row, running }) => <>{row && <button type="button">Row</button>}<Swap running={running} /></>;
  const view = render(<List row running />);
  screen.getByRole('button', { name: 'Row' }).focus();
  view.rerender(<List running />);
  await act(async () => {});
  view.rerender(<List running={false} />);
  expect(document.body).toHaveFocus();
});

it.each([['a page', undefined], ['the DAW', passPointerFocusProps]])('takes no focus after a mouse press on %s, and does after the next key press', async (_, surface) => {
  const user = userEvent.setup();
  render(<Page surface={surface} />);
  await user.click(analyze());
  expect(analyze()).toBeDisabled();
  dropFocus();
  await finish();
  expect(document.body).toHaveFocus();
  await press(user);
  await finish();
  await waitFor(() => expect(analyze()).toHaveFocus());
});

it('returns focus after a click from assistive technology, which presses nothing', async () => {
  const user = userEvent.setup();
  render(<Page />);
  await user.click(screen.getByRole('button', { name: 'Next' }));
  act(() => analyze().focus());
  fireEvent.click(analyze(), { detail: 0 });
  dropFocus();
  await finish();
  await waitFor(() => expect(analyze()).toHaveFocus());
});
