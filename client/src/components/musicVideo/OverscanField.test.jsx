import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import OverscanField from './OverscanField.jsx';

it('saves the typed percent on blur, capped at 8, and null when cleared', () => {
  const onCommit = vi.fn();
  render(<OverscanField value={2} hint="% edge crop" onCommit={onCommit} />);
  const field = screen.getByLabelText('Overscan');
  expect(field).toHaveValue(2);
  for (const [typed, saved] of [['4.5', 4.5], ['20', 8], ['', null]]) {
    fireEvent.change(field, { target: { value: typed } });
    fireEvent.blur(field);
    expect(onCommit).toHaveBeenLastCalledWith(saved);
  }
});
