import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import DraftNumber from './DraftNumber';

function Host({ start, ...props }) {
  const [value, setValue] = useState(start);
  return <><DraftNumber value={value} onCommit={setValue} {...props}>{(field) => <input type="number" aria-label="n" {...field} />}</DraftNumber><output>{String(value)}</output></>;
}
const box = () => screen.getByLabelText('n');
const type = (text) => fireEvent.change(box(), { target: { value: text } });
const committed = () => screen.getByRole('status').textContent;

it('lets a number below the minimum be typed digit by digit and shows the clamped value after blur', () => {
  render(<Host start={40} min={10} max={200} />);
  type('2');
  expect(box()).toHaveValue(2);
  type('25');
  expect(committed()).toBe('25');
  type('7');
  fireEvent.blur(box());
  expect(box()).toHaveValue(10);
  expect(committed()).toBe('10');
});

it('keeps the value while the box is cleared, unless blank is a value', () => {
  const { unmount } = render(<Host start={3} min={1} integer />);
  type('');
  expect(box()).toHaveValue(null);
  expect(committed()).toBe('3');
  fireEvent.blur(box());
  expect(box()).toHaveValue(3);
  unmount();

  render(<Host start={30} min={10} blankable />);
  type('');
  expect(committed()).toBe('undefined');
});

it('preserves the previous value on malformed native number input and still commits genuine deletion', () => {
  render(<Host start={0.98} min={0.9} max={1} blankable />);
  const input = box();

  // Native <input type="number"> reports value="" with validity.badInput=true on malformed text like "0.98e".
  const badInput = vi.spyOn(input.validity, 'badInput', 'get').mockReturnValue(true);
  fireEvent.input(input, { target: { value: '' } });
  fireEvent.change(input, { target: { value: '' } });
  expect(committed()).toBe('0.98');
  badInput.mockRestore();

  // Blurring malformed input restores the preserved committed value instead of clearing it.
  fireEvent.blur(input);
  expect(input).toHaveValue(0.98);
  expect(committed()).toBe('0.98');

  // Clearing malformed text directly to an empty valid input (value stays "", badInput becomes false) still commits undefined.
  const badInputAgain = vi.spyOn(input.validity, 'badInput', 'get').mockReturnValue(true);
  fireEvent.input(input, { target: { value: '' } });
  fireEvent.change(input, { target: { value: '' } });
  expect(committed()).toBe('0.98');
  badInputAgain.mockRestore();

  fireEvent.input(input, { target: { value: '' } });
  expect(committed()).toBe('undefined');
});
