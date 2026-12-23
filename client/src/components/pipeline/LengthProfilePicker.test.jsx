import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import LengthProfilePicker from './LengthProfilePicker';

describe('LengthProfilePicker dismissal', () => {
  it('closes on Escape from inside the menu and focuses the trigger', async () => {
    const user = userEvent.setup();
    render(<LengthProfilePicker issue={{}} onChange={() => {}} />);
    const trigger = screen.getByRole('button', { name: /^Length profile/ });
    await user.click(trigger);
    screen.getByLabelText('Pages').focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('Pages')).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
