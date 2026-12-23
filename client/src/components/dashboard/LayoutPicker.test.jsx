import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import LayoutPicker from './LayoutPicker';

describe('LayoutPicker dismissal', () => {
  it('returns focus on Escape, and not on an outside press', async () => {
    const user = userEvent.setup();
    render(
      <>
        <LayoutPicker layouts={[{ id: 'a', name: 'Main' }]} activeLayoutId="a" onSelect={() => {}} onEdit={() => {}} />
        <button type="button">Elsewhere</button>
      </>,
    );
    const trigger = screen.getByRole('button', { name: 'Dashboard layout: Main' });
    await user.click(trigger);
    await user.tab();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Dashboard layout menu' })).toBeNull();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(screen.queryByRole('group', { name: 'Dashboard layout menu' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
  });
});
