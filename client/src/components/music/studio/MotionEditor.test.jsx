import { useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import MotionEditor from './MotionEditor';

afterEach(cleanup);
const score = { bars: 16, barTimes: [], barSeconds: 2 };
let latest;
function Harness({ expression = false, points }) {
  const [data, setData] = useState({ [expression ? 'bend' : 'volume']: { shape: 'linear', from: 0, to: 16, repeat: 0, points } });
  latest = data;
  return <MotionEditor data={data} onChange={setData} score={score} expression={expression} />;
}
const times = () => Object.values(latest)[0].points.map(([t]) => t);
const open = (props) => {
  render(<Harness {...props} />);
  screen.getByText(/automation|expression/).click();
};

it('moves a point only when the typed bar offset is committed, keeping other points', async () => {
  const user = userEvent.setup();
  open({ points: [[0, 0.5], [1, 0.6], [8, 0.7], [16, 0.8]] });
  await user.click(screen.getByText('Next point'));
  await user.click(screen.getByText('Next point'));
  const field = screen.getByLabelText('Bar offset');
  await user.clear(field);
  await user.type(field, '12');
  expect(times()).toEqual([0, 1, 8, 16]);
  await user.tab();
  expect(times()).toEqual([0, 1, 12, 16]);
  expect(Object.values(latest)[0].points.map(([, v]) => v)).toEqual([0.5, 0.6, 0.7, 0.8]);
});

it('leaves points unchanged for an emptied field and for Escape', async () => {
  const user = userEvent.setup();
  open({ points: [[0, 0.5], [1, 0.6], [8, 0.7], [16, 0.8]] });
  await user.click(screen.getByText('Next point'));
  await user.click(screen.getByText('Next point'));
  const field = screen.getByLabelText('Bar offset');
  await user.clear(field);
  await user.tab();
  expect(times()).toEqual([0, 1, 8, 16]);
  expect(field.value).toBe('8');
  await user.type(field, '9{Escape}');
  await user.tab();
  expect(times()).toEqual([0, 1, 8, 16]);
});

it('commits Note fraction on Enter without touching other expression points', async () => {
  const user = userEvent.setup();
  open({ expression: true, points: [[0, 0], [0.25, 1], [0.5, 0], [1, 0]] });
  await user.click(screen.getByText('Next point'));
  await user.click(screen.getByText('Next point'));
  const field = screen.getByLabelText('Note fraction');
  await user.clear(field);
  await user.type(field, '0.75{Enter}');
  expect(times()).toEqual([0, 0.25, 0.75, 1]);
});

it('keeps a typed negative point value instead of clamping it on each keystroke', async () => {
  const user = userEvent.setup();
  open({ points: [[0, 0.5], [16, 0.5]] });
  await user.selectOptions(screen.getByLabelText('Timed destination'), 'lfopitch');
  const field = screen.getByLabelText('lfopitch point');
  await user.clear(field);
  await user.type(field, '-6');
  expect(field).toHaveValue(-6);
  expect(latest.lfopitch.points[0][1]).toBe(-6);
});
