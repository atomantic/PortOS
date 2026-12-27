import { useEffect, useRef, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import useBusyControlFocus from '../hooks/useBusyControlFocus.js';
import useKeyCapture from '../hooks/useKeyCapture.js';
import useSwapFocus from '../hooks/useSwapFocus.js';
import Drawer from '../components/Drawer.jsx';
import ListLoadError from '../components/ui/ListLoadError.jsx';
import { dropFocus, pressControl } from '../test/pressControl.js';

// The surroundings take the keyboard a task after the control left.
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));
const button = (name) => screen.getByRole('button', { name });

// A list whose Retry replaces everything, as an early return does. `App` mounts `useBusyControlFocus` for every page.
function List({ onLoaded }) {
  useBusyControlFocus();
  const [state, setState] = useState('error');
  const doneRef = useSwapFocus(state);
  if (state === 'error') return <div><ListLoadError what="the list" onRetry={() => setState('loading')} /></div>;
  return <div key="loaded"><button type="button" ref={onLoaded ? doneRef : undefined}>First row</button></div>;
}
const show = (props) => render(<main><section data-testid="tab"><List {...props} /></section></main>);

it('gives the keyboard to what surrounded an error row that Retry removed', async () => {
  const user = userEvent.setup();
  show();
  await pressControl(user, button('Retry'));
  await settle();
  expect(screen.getByTestId('tab')).toHaveFocus();
  await user.tab();
  expect(button('First row')).toHaveFocus();
});

it('leaves it to a control that takes the place of Retry', async () => {
  const user = userEvent.setup();
  show({ onLoaded: true });
  await pressControl(user, button('Retry'));
  await settle();
  expect(button('First row')).toHaveFocus();
});

// Rows that leave with their own button.
function Rows() {
  useBusyControlFocus();
  const [rows, setRows] = useState([1, 2, 3, 4]);
  return (
    <ul>
      {rows.map((row) => (
        <li key={row}><button type="button" onClick={() => setRows(rows.filter((other) => other !== row))}>Remove {row}</button></li>
      ))}
    </ul>
  );
}

it.each([
  ['a drawer', (children) => <Drawer open onClose={() => {}} title="Takes">{children}</Drawer>, () => screen.getByRole('dialog')],
  ['main', (children) => <main><button type="button">Header</button>{children}</main>, () => screen.getByRole('main')],
])('goes on from a removed list row in %s', async (_, frame, surface) => {
  const user = userEvent.setup();
  render(frame(<Rows />));
  await pressControl(user, button('Remove 3'));
  await settle();
  expect(surface()).toContainElement(document.activeElement);
  await user.tab();
  expect(button('Remove 4')).toHaveFocus();
});

it('goes back from the gap with Shift+Tab, and round the dialog after its last control', async () => {
  const user = userEvent.setup();
  render(<Drawer open onClose={() => {}} title="Takes"><Rows /></Drawer>);
  await pressControl(user, button('Remove 3'));
  await settle();
  await user.tab({ shift: true });
  expect(button('Remove 2')).toHaveFocus();
  await pressControl(user, button('Remove 4'));
  await settle();
  await user.tab();
  expect(screen.getByRole('dialog')).toContainElement(document.activeElement);
  expect(document.activeElement).toHaveAccessibleName(/close/i);
});

// A take's row of buttons. Use disables itself, and leaves when the server replies.
let reply;
function Take({ onUsed }) {
  useBusyControlFocus();
  const [state, setState] = useState('idle');
  const use = () => {
    setState('busy');
    reply = () => act(async () => setState('used'));
  };
  return (
    <div role="group" aria-label="Take">
      <button type="button">Play</button>
      {state !== 'used' && <button type="button" disabled={state === 'busy'} onClick={use}>Use</button>}
      <button type="button">Reject</button>
      {state === 'used' && onUsed}
    </div>
  );
}
const take = (props) => render(<main><Take {...props} /></main>);

it('goes on from the neighbour of a button that left after its server reply', async () => {
  const user = userEvent.setup();
  take();
  await pressControl(user, button('Use'));
  await reply();
  await settle();
  expect(screen.getByRole('group', { name: 'Take' })).toHaveFocus();
  await user.tab();
  expect(button('Reject')).toHaveFocus();
});

function Focused() {
  const ref = useRef(null);
  useEffect(() => { ref.current.focus(); }, []);
  return <input ref={ref} aria-label="Reason" />;
}
function FocusedFromBody() {
  const ref = useRef(null);
  useEffect(() => { if (document.activeElement === document.body) ref.current.focus(); }, []);
  return <input ref={ref} aria-label="Reason" />;
}

it.each([
  ['autoFocus', <input key="auto" autoFocus aria-label="Reason" />],
  ['an effect', <Focused key="effect" />],
  ['an effect that only moves focus from the page', <FocusedFromBody key="body" />],
])('leaves focus with a field that took it by %s', async (_, onUsed) => {
  const user = userEvent.setup();
  take({ onUsed });
  await pressControl(user, button('Use'));
  await reply();
  await settle();
  expect(screen.getByRole('textbox', { name: 'Reason' })).toHaveFocus();
});

it('moves nothing after a mouse press', async () => {
  const user = userEvent.setup();
  take();
  await user.click(button('Use'));
  await reply();
  await settle();
  expect(document.body).toHaveFocus();
});

it('leaves the keyboard with a player that used Space while the button was busy', async () => {
  const user = userEvent.setup();
  const Player = () => { useKeyCapture({ onKeyDown: (event) => event.key === ' ' }); return null; };
  take();
  render(<Player />);
  await pressControl(user, button('Use'));
  act(dropFocus);
  await user.keyboard(' ');
  await reply();
  await settle();
  expect(document.body).toHaveFocus();
});

// Chrome says a focused control lost focus before it takes it off the page.
it('keeps the place when the removed control sends a focusout first', async () => {
  const user = userEvent.setup();
  take();
  await pressControl(user, button('Use'));
  fireEvent.focusOut(button('Use'));
  await reply();
  await settle();
  expect(screen.getByRole('group', { name: 'Take' })).toHaveFocus();
});
