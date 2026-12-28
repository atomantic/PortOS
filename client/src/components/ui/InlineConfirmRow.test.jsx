import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import userEvent from '@testing-library/user-event';

import InlineConfirmRow from './InlineConfirmRow';
import useBusyControlFocus from '../../hooks/useBusyControlFocus.js';
import { pressControl } from '../../test/pressControl.js';

describe('InlineConfirmRow', () => {
  it('renders the question with default Delete/Cancel labels and error tone', () => {
    render(<InlineConfirmRow question="Delete this? This cannot be undone." />);
    expect(screen.getByText('Delete this? This cannot be undone.')).toBeTruthy();
    const wrapper = screen.getByText('Delete this? This cannot be undone.').closest('div');
    expect(wrapper.className).toContain('bg-port-error/10');
    expect(wrapper.className).toContain('border-port-error/30');
    const confirm = screen.getByRole('button', { name: 'Delete' });
    expect(confirm.className).toContain('bg-port-error');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('fires onConfirm and onCancel for the respective buttons', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<InlineConfirmRow question="x" onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('honors custom labels and button titles', () => {
    render(
      <InlineConfirmRow
        question="x"
        confirmText="Remove"
        cancelText="Keep"
        confirmTitle="Confirm delete"
        cancelTitle="Cancel delete"
      />,
    );
    const confirm = screen.getByRole('button', { name: 'Remove' });
    expect(confirm.getAttribute('title')).toBe('Confirm delete');
    expect(screen.getByRole('button', { name: 'Keep' }).getAttribute('title')).toBe('Cancel delete');
  });

  it('omits the title attribute when no title prop is supplied', () => {
    render(<InlineConfirmRow question="x" />);
    expect(screen.getByRole('button', { name: 'Delete' }).getAttribute('title')).toBeNull();
  });

  it('merges passthrough className after tone classes', () => {
    render(<InlineConfirmRow question="x" className="mb-2" />);
    const wrapper = screen.getByText('x').closest('div');
    expect(wrapper.className).toContain('mb-2');
    expect(wrapper.className).toContain('bg-port-error/10');
  });

  it('falls back to the error tone for an unknown tone value', () => {
    render(<InlineConfirmRow question="x" tone="bogus" />);
    const wrapper = screen.getByText('x').closest('div');
    expect(wrapper.className).toContain('bg-port-error/10');
  });

  it('renders buttons as type=button so they never submit a surrounding form', () => {
    render(<InlineConfirmRow question="x" />);
    expect(screen.getByRole('button', { name: 'Delete' }).getAttribute('type')).toBe('button');
    expect(screen.getByRole('button', { name: 'Cancel' }).getAttribute('type')).toBe('button');
  });

  it('stacks the question above equal-width actions on narrow screens', () => {
    render(<InlineConfirmRow question="Delete this image?" />);
    const wrapper = screen.getByText('Delete this image?').closest('div');
    const actions = screen.getByRole('button', { name: 'Delete' }).parentElement;

    expect(wrapper.className).toContain('flex-col');
    expect(wrapper.className).toContain('sm:flex-row');
    expect(actions.className).toContain('grid-cols-2');
    expect(screen.getByRole('button', { name: 'Delete' }).className).toContain('min-h-9');
    expect(screen.getByRole('button', { name: 'Cancel' }).className).toContain('min-h-9');
  });

  it('stays stacked at every width when a narrow host opts in with stacked', () => {
    render(<InlineConfirmRow question="Remove this item?" stacked />);
    const wrapper = screen.getByText('Remove this item?').closest('div');
    const actions = screen.getByRole('button', { name: 'Delete' }).parentElement;

    expect(wrapper.className).not.toContain('sm:flex-row');
    expect(actions.className).not.toContain('sm:flex');
  });

  it('forwards passthrough props (data-*/aria-*) to the root like sibling primitives', () => {
    render(<InlineConfirmRow question="x" data-testid="confirm-row" aria-label="Confirm deletion" />);
    const wrapper = screen.getByTestId('confirm-row');
    expect(wrapper.getAttribute('aria-label')).toBe('Confirm deletion');
  });

  it('defaults to the box variant (rounded border, text-xs)', () => {
    render(<InlineConfirmRow question="x" />);
    const wrapper = screen.getByText('x').closest('div');
    expect(wrapper.className).toContain('rounded');
    expect(wrapper.className).not.toContain('border-b');
    expect(screen.getByText('x').className).toContain('text-xs');
  });

  it('renders a full-width bottom-border strip at text-sm for the separator variant', () => {
    render(<InlineConfirmRow question="x" variant="separator" />);
    const wrapper = screen.getByText('x').closest('div');
    expect(wrapper.className).toContain('border-b');
    expect(wrapper.className).not.toContain('rounded');
    expect(screen.getByText('x').className).toContain('text-sm');
    // Buttons keep the shared (box) styling — filled confirm + ghost cancel with hover.
    expect(screen.getByRole('button', { name: 'Delete' }).className).toContain('bg-port-error');
    expect(screen.getByRole('button', { name: 'Cancel' }).className).toContain('hover:text-port-text');
  });

  it('takes no focus when no key was pressed', () => {
    render(<InlineConfirmRow question="x" />);
    expect(document.activeElement).toBe(document.body);
  });

  it('focuses the row (never the destructive button) when autoFocus is set', () => {
    render(<InlineConfirmRow question="x" autoFocus aria-label="Confirm deletion of Thing" />);
    const wrapper = screen.getByText('x').closest('div');
    expect(wrapper.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(wrapper);
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Delete' }));
  });

  describe('opened from another control', () => {
    function Actions({ autoFocus, onConfirm }) {
      // `App` mounts this for every page.
      useBusyControlFocus();
      const [armed, setArmed] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setArmed(true)}>Delete note</button>
          <input aria-label="Title" onKeyDown={(event) => { if (event.key === 'Enter') setArmed(true); }} />
          {armed && (
            <InlineConfirmRow question="Delete this note?" autoFocus={autoFocus} onConfirm={onConfirm} onCancel={() => setArmed(false)} />
          )}
        </>
      );
    }
    const trigger = () => screen.getByRole('button', { name: 'Delete note' });
    const question = () => screen.getByRole('group', { name: 'Delete this note?' });

    it.each(['{Enter}', ' '])('takes focus after the key "%s", and Cancel gives it back', async (key) => {
      const user = userEvent.setup();
      render(<StrictMode><Actions /></StrictMode>);
      await pressControl(user, trigger(), key);
      expect(question()).toHaveFocus();
      await user.tab();
      expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
      await user.tab();
      await user.keyboard('{Enter}');
      expect(trigger()).toHaveFocus();
    });

    it('leaves focus where it is after a mouse press, unless autoFocus is set', async () => {
      const user = userEvent.setup();
      const view = render(<Actions />);
      await user.click(trigger());
      expect(question()).toBeInTheDocument();
      expect(trigger()).toHaveFocus();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      view.rerender(<Actions autoFocus />);
      await user.click(trigger());
      expect(question()).toHaveFocus();
    });

    it('does not take focus from a text field', async () => {
      const user = userEvent.setup();
      render(<Actions />);
      await user.type(screen.getByLabelText('Title'), 'a{Enter}');
      expect(question()).toBeInTheDocument();
      expect(screen.getByLabelText('Title')).toHaveFocus();
    });

    it('is not confirmed by an Enter key that is still held down', async () => {
      const onConfirm = vi.fn();
      const user = userEvent.setup();
      render(<Actions onConfirm={onConfirm} />);
      await pressControl(user, trigger(), '{Enter>5/}');
      expect(question()).toHaveFocus();
      expect(onConfirm).not.toHaveBeenCalled();
    });
  });

  it('consumes Escape before it reaches an ancestor when the row handles dismissal', async () => {
    const user = userEvent.setup();
    const onParentKeyDown = vi.fn();
    const onCancel = vi.fn();
    render(
      <div onKeyDown={onParentKeyDown}>
        <InlineConfirmRow question="Delete this note?" autoFocus dismissOnEscape onConfirm={vi.fn()} onCancel={onCancel} />
      </div>,
    );

    await user.keyboard('{Escape}');

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onParentKeyDown).not.toHaveBeenCalled();
  });

  it('falls back to the box variant for an unknown variant value', () => {
    render(<InlineConfirmRow question="x" variant="bogus" />);
    const wrapper = screen.getByText('x').closest('div');
    expect(wrapper.className).toContain('rounded');
    expect(wrapper.className).not.toContain('border-b');
  });
});
