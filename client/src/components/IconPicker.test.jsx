import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import IconPicker from './IconPicker';
import Drawer from './Drawer';

function Form() {
  const [icon, setIcon] = useState('package');
  return <><IconPicker value={icon} onChange={setIcon} /><button type="button">Next field</button></>;
}

describe('IconPicker', () => {
  it('keeps Escape inside the picker and resumes tabbing within its drawer', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Drawer open title="Edit App" onClose={onClose}><Form /></Drawer>);
    const trigger = screen.getByRole('button', { name: /^Icon:/ });
    trigger.focus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const choices = screen.getByRole('dialog', { name: 'Choose icon' });
    expect(choices).toHaveAttribute('id', trigger.getAttribute('aria-controls'));
    expect(choices).toHaveAttribute('aria-modal', 'true');
    expect(choices.parentElement).toBe(document.body);
    await user.tab();
    expect(choices).toContainElement(document.activeElement);
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
    expect(choices).not.toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Next field' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('updates the controlled value and restores focus when a choice is activated', async () => {
    const user = userEvent.setup();
    render(<Form />);
    const trigger = screen.getByRole('button', { name: /^Icon:/ });
    await user.click(trigger);
    const choice = screen.getByRole('button', { name: 'web' });
    choice.focus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveTextContent('web');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('dismisses by pointer and restores background interaction and trigger focus', async () => {
    const user = userEvent.setup();
    const { container } = render(<Form />);
    const trigger = screen.getByRole('button', { name: /^Icon:/ });
    await user.click(trigger);
    expect(container).toHaveAttribute('inert');
    const dialog = screen.getByRole('dialog', { name: 'Choose icon' });
    fireEvent.click(dialog.previousElementSibling);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(container).not.toHaveAttribute('inert');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Next field' })).toHaveFocus();
  });

  it('exposes pressed state and wraps Tab in both directions', async () => {
    const user = userEvent.setup();
    render(<Form />);
    const trigger = screen.getByRole('button', { name: 'Icon: package' });
    await user.click(trigger);
    expect(screen.getByRole('button', { name: 'package', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'web', pressed: false })).toBeInTheDocument();
    const dialog = screen.getByRole('dialog', { name: 'Choose icon' });
    const choices = within(dialog).getAllByRole('button');
    choices[0].focus();
    await user.tab({ shift: true });
    expect(choices.at(-1)).toHaveFocus();
    await user.tab();
    expect(choices[0]).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
  });
});
