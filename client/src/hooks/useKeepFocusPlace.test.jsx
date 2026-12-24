import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import useBusyControlFocus from './useBusyControlFocus.js';
import useSwapFocus from './useSwapFocus.js';
import ListLoadError from '../components/ui/ListLoadError.jsx';
import { pressControl } from '../test/pressControl.js';

// A list whose Retry replaces everything, as an early return does. `App` mounts `useBusyControlFocus` for every page.
function List({ onLoaded }) {
  useBusyControlFocus();
  const [state, setState] = useState('error');
  const doneRef = useSwapFocus(state);
  if (state === 'error') return <div><ListLoadError what="the list" onRetry={() => setState('loading')} /></div>;
  return <div key="loaded"><button type="button" ref={onLoaded ? doneRef : undefined}>First row</button></div>;
}
const show = (props) => render(<main><section data-testid="tab"><List {...props} /></section></main>);
const retry = () => screen.getByRole('button', { name: 'Retry' });

it('gives the keyboard to what surrounded an error row that Retry removed', async () => {
  const user = userEvent.setup();
  show();
  await pressControl(user, retry());
  expect(screen.getByTestId('tab')).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'First row' })).toHaveFocus();
});

it('leaves it to a control that takes the place of Retry', async () => {
  const user = userEvent.setup();
  show({ onLoaded: true });
  await pressControl(user, retry());
  expect(screen.getByRole('button', { name: 'First row' })).toHaveFocus();
});

it('moves nothing after a mouse press', async () => {
  const user = userEvent.setup();
  show();
  await user.click(retry());
  expect(document.body).toHaveFocus();
});
