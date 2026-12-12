import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import LimitedTextarea from './LimitedTextarea.jsx';

function Field({ autoSize }) {
  const [value, setValue] = useState('');
  return <LimitedTextarea aria-label="Notes" aria-describedby="hint" value={value} limit={1000}
    autoSize={autoSize} onChange={event => setValue(event.target.value)} />;
}

describe('LimitedTextarea', () => {
  it('preserves the full draft and describes it once it reaches 80% of the limit', () => {
    render(<Field autoSize />);
    const field = screen.getByRole('textbox', { name: 'Notes' });
    expect(field).toHaveClass('resize-none');
    expect(field).not.toHaveAttribute('maxLength');
    fireEvent.change(field, { target: { value: 'x'.repeat(799) } });
    expect(field).toHaveAttribute('aria-describedby', 'hint');
    expect(screen.queryByText(/\/ 1,000/)).toBeNull();
    fireEvent.change(field, { target: { value: 'x'.repeat(800) } });
    expect(screen.getByText('800 / 1,000')).toHaveClass('text-port-text-muted');
    expect(field).not.toHaveAttribute('aria-invalid');
    fireEvent.change(field, { target: { value: 'x'.repeat(1500) } });
    expect(field).toHaveValue('x'.repeat(1500));
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/1,500 \/ 1,000 · 500 characters over the limit/)).toHaveClass('text-port-error');
    fireEvent.change(field, { target: { value: 'x'.repeat(1000) } });
    expect(field).not.toHaveAttribute('aria-invalid');
  });

  it('keeps the count in the description when the field sits inside a label', () => {
    render(<label>Notes<LimitedTextarea defaultValue="An over-limit note" limit={10} /></label>);
    const field = screen.getByRole('textbox', { name: 'Notes' });
    expect(field).toHaveAccessibleDescription('18 / 10 · 8 characters over the limit');
  });

  it('keeps an over-limit blur draft and commits it after shortening', () => {
    const onCommit = vi.fn();
    render(<LimitedTextarea aria-label="Notes" value="Saved" limit={10} onCommit={onCommit} />);
    const field = screen.getByRole('textbox', { name: 'Notes' });
    fireEvent.change(field, { target: { value: 'Uncut draft' } });
    fireEvent.blur(field);
    expect(onCommit).not.toHaveBeenCalled();
    expect(field).toHaveValue('Uncut draft');
    fireEvent.change(field, { target: { value: 'New draft' } });
    fireEvent.blur(field);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith('New draft');
  });
});
