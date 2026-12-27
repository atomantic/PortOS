import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import UnsavedChangesConfirm from './UnsavedChangesConfirm';

const guard = (blocked, reset = vi.fn()) => ({ blocked, proceed: vi.fn(), reset });

const renderRow = (props) => render(
  <UnsavedChangesConfirm
    question="Discard your unsaved changes?"
    label="Discard unsaved changes to Example Work"
    onDiscard={() => {}}
    {...props}
  />,
);

describe('UnsavedChangesConfirm', () => {
  it('renders nothing while no navigation is parked', () => {
    renderRow({ guard: guard(false) });
    expect(screen.queryByText('Discard your unsaved changes?')).toBeNull();
  });

  it('renders the confirm once the guard blocks', () => {
    renderRow({ guard: guard(true) });
    expect(screen.getByText('Discard your unsaved changes?')).toBeInTheDocument();
    expect(screen.getByText('Discard')).toBeInTheDocument();
    expect(screen.getByText('Keep editing')).toBeInTheDocument();
  });

  it('stays down while the caller gate is closed (a save in flight)', () => {
    renderRow({ guard: guard(true), when: false });
    expect(screen.queryByText('Discard your unsaved changes?')).toBeNull();
  });

  it('asks in a dialog when a drawer or dialog has made the editor inert', () => {
    const reset = vi.fn();
    const onDiscard = vi.fn();
    render(
      <div inert>
        <UnsavedChangesConfirm guard={guard(true, reset)} question="Discard your unsaved changes?" label="Discard unsaved changes to Example Work" onDiscard={onDiscard} />
      </div>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Discard unsaved changes to Example Work' });
    expect(screen.getAllByText('Discard your unsaved changes?')).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard' }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('can explicitly portal the navigation question above a long editor even when it is not inert', () => {
    const view = renderRow({ guard: guard(true), presentation: 'dialog' });
    const dialog = screen.getByRole('dialog', { name: 'Discard unsaved changes to Example Work' });
    expect(view.container).not.toContainElement(dialog);
    expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
  });

  it('wires Discard to onDiscard and Keep editing to the guard reset', () => {
    const onDiscard = vi.fn();
    const reset = vi.fn();
    renderRow({ guard: guard(true, reset), onDiscard });

    fireEvent.click(screen.getByText('Discard'));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Keep editing'));
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
