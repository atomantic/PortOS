import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import useSwapFocus from './useSwapFocus.js';

const button = (name) => screen.getByRole('button', { name });

function Job({ running, onStart, onCancel, busy = false }) {
  const ref = useSwapFocus(running);
  return (
    <div>
      {!running && <button key="start" ref={ref} type="button" disabled={busy} onClick={onStart}>Start</button>}
      {running && <button key="cancel" ref={ref} type="button" onClick={onCancel}>Cancel</button>}
      <button type="button">Elsewhere</button>
    </div>
  );
}

function Toggle({ onCancel }) {
  const [running, setRunning] = useState(false);
  return <Job running={running} onStart={() => setRunning(true)} onCancel={() => { onCancel?.(); setRunning(false); }} />;
}

it('goes to the button that takes the place of the pressed one, and back', async () => {
  const user = userEvent.setup();
  render(<Toggle />);
  expect(document.body).toHaveFocus();
  button('Start').focus();
  await user.keyboard(' ');
  expect(button('Cancel')).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(button('Start')).toHaveFocus();
});

it('leaves the page without a focused button after a mouse press', async () => {
  const user = userEvent.setup();
  render(<Toggle />);
  await user.click(button('Start'));
  expect(button('Cancel')).not.toHaveFocus();
  await user.click(button('Cancel'));
  expect(button('Start')).not.toHaveFocus();
});

it('returns focus when the job ends by itself, unless the user moved on', () => {
  const view = render(<Job running />);
  button('Cancel').focus();
  view.rerender(<Job running={false} />);
  expect(button('Start')).toHaveFocus();

  view.rerender(<Job running />);
  button('Elsewhere').focus();
  view.rerender(<Job running={false} />);
  expect(button('Elsewhere')).toHaveFocus();
});

it('waits for a button that is still disabled when it comes back', async () => {
  const view = render(<Job running />);
  button('Cancel').focus();
  view.rerender(<Job running={false} busy />);
  expect(document.body).toHaveFocus();
  view.rerender(<Job running={false} />);
  await vi.waitFor(() => expect(button('Start')).toHaveFocus());
});

it('does not press the new button with an Enter key that is still held down', () => {
  render(<Toggle />);
  button('Start').focus();
  fireEvent.keyDown(button('Start'), { key: 'Enter' });
  fireEvent.click(button('Start'), { detail: 0 });
  expect(button('Cancel')).toHaveFocus();
  expect(fireEvent.keyDown(button('Cancel'), { key: 'Enter', repeat: true })).toBe(false);
  expect(fireEvent.keyDown(button('Cancel'), { key: 'Enter' })).toBe(true);
});

it('goes to the nearest swap when one change swaps controls in several places', () => {
  const Cards = ({ open }) => ['one', 'two', 'three'].map((name) => <section key={name} aria-label={name}><Job running={open === name} /></section>);
  const view = render(<Cards open="one" />);
  const inCard = (card, name) => within(screen.getByRole('region', { name: card })).getByRole('button', { name });
  inCard('two', 'Start').focus();
  view.rerender(<Cards open="two" />);
  expect(inCard('two', 'Cancel')).toHaveFocus();
  inCard('one', 'Start').focus();
  view.rerender(<Cards open="one" />);
  expect(inCard('one', 'Cancel')).toHaveFocus();
});
