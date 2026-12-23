import { useRef, useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Drawer from '../components/Drawer';
import useDismissablePopover from './useDismissablePopover';

function Popover({ name, children }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const triggerRef = useRef(null);
  useDismissablePopover(open, () => setOpen(false), { triggerRef, ref: wrapRef });
  return (
    <div ref={wrapRef}>
      <button ref={triggerRef} type="button" onClick={() => setOpen((v) => !v)}>{name}</button>
      {open && <div role="group" aria-label={name}><button type="button">{`${name} item`}</button>{children}</div>}
    </div>
  );
}

const open = async (user, name) => {
  await user.click(screen.getByRole('button', { name }));
  await user.click(screen.getByRole('button', { name: `${name} item` }));
};

describe('useDismissablePopover', () => {
  it('closes innermost-first inside a Drawer, returning focus to each trigger', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose} title="Settings">
        <Popover name="Outer"><Popover name="Inner" /></Popover>
      </Drawer>,
    );
    await open(user, 'Outer');
    await open(user, 'Inner');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Inner' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Inner' })).toHaveFocus();
    expect(screen.getByRole('group', { name: 'Outer' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Outer' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Outer' })).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on an outside press without pulling focus back', async () => {
    const user = userEvent.setup();
    render(<><Popover name="Menu" /><button type="button">Elsewhere</button></>);
    await open(user, 'Menu');
    await user.click(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(screen.queryByRole('group', { name: 'Menu' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
  });
});
