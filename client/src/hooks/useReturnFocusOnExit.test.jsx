import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import useReturnFocusOnExit from './useReturnFocusOnExit';

afterEach(cleanup);

function Harness() {
  const [open, setOpen] = useState(false);
  const openerRef = useRef(null);
  useReturnFocusOnExit(open, openerRef);
  return (
    <div>
      <button ref={openerRef} type="button" onClick={() => setOpen(true)}>Open</button>
      <button type="button">Elsewhere</button>
      {open && <button type="button" onClick={() => setOpen(false)}>Close</button>}
    </div>
  );
}

describe('useReturnFocusOnExit', () => {
  it('returns focus to the opener when the focused control inside the surface unmounts', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const close = screen.getByRole('button', { name: 'Close' });
    close.focus();
    fireEvent.click(close);
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
  });

  it('does not steal focus the user already moved elsewhere', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const close = screen.getByRole('button', { name: 'Close' });
    screen.getByRole('button', { name: 'Elsewhere' }).focus();
    fireEvent.click(close);
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
  });

  it('does nothing before the surface has ever opened', () => {
    render(<Harness />);
    expect(document.body).toHaveFocus();
  });
});
