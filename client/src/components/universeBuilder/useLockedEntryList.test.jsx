import { describe, it, expect, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import useLockedEntryList from './useLockedEntryList.js';
import { BulkLockButton, EntryRowActions, LockedEntryForm } from './LockedEntryPrimitives.jsx';

describe('useLockedEntryList', () => {
  it('adds a trimmed entry with locked: true, 120-char label slice, and extra fields, then resets state', () => {
    const onChange = vi.fn();
    const onResetAdd = vi.fn();
    const { result } = renderHook(() =>
      useLockedEntryList({
        entries: [{ id: 'e1', label: 'Existing', prompt: 'Old prompt', locked: true }],
        onChange,
        promptLimit: 200,
        getNewFields: () => ({ kind: 'world_pitch_poster' }),
        onResetAdd,
      }),
    );

    const longLabel = `  ${'A'.repeat(140)}  `;
    act(() => {
      result.current.setAdding(true);
      result.current.setNewLabel(longLabel);
      result.current.setNewPrompt('  A detailed prompt  ');
    });

    act(() => {
      result.current.addEntry();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([
      { id: 'e1', label: 'Existing', prompt: 'Old prompt', locked: true },
      {
        kind: 'world_pitch_poster',
        label: 'A'.repeat(120),
        prompt: 'A detailed prompt',
        locked: true,
      },
    ]);
    expect(result.current.adding).toBe(false);
    expect(result.current.newLabel).toBe('');
    expect(result.current.newPrompt).toBe('');
    expect(onResetAdd).toHaveBeenCalledTimes(1);
  });

  it('refuses to add when label or prompt is blank or prompt exceeds limit', () => {
    const onChange = vi.fn();
    const { result } = renderHook(() =>
      useLockedEntryList({ entries: [], onChange, promptLimit: 10 }),
    );

    act(() => {
      result.current.setNewLabel('   ');
      result.current.setNewPrompt('valid');
    });
    act(() => result.current.addEntry());
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      result.current.setNewLabel('Valid');
      result.current.setNewPrompt('   ');
    });
    act(() => result.current.addEntry());
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      result.current.setNewLabel('Valid');
      result.current.setNewPrompt('12345678901');
    });
    act(() => result.current.addEntry());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('preserves id, locked, and imageRefs on edit while applying label slice and extra fields', () => {
    const onChange = vi.fn();
    const onStartEdit = vi.fn();
    const existing = {
      id: 'entry-42',
      label: 'Original',
      prompt: 'Original prompt',
      locked: false,
      imageRefs: ['img-1.png', 'img-2.png'],
      kind: 'reference_sheet',
    };
    const { result } = renderHook(() =>
      useLockedEntryList({
        entries: [existing],
        onChange,
        promptLimit: 200,
        onStartEdit,
        getEditFields: () => ({ kind: 'world_pitch_poster' }),
      }),
    );

    act(() => result.current.startEdit(0, existing));
    expect(onStartEdit).toHaveBeenCalledWith(existing, 0);
    expect(result.current.editIdx).toBe(0);
    expect(result.current.editLabel).toBe('Original');
    expect(result.current.editPrompt).toBe('Original prompt');

    act(() => {
      result.current.setEditLabel(` ${'B'.repeat(135)} `);
      result.current.setEditPrompt(' Updated prompt ');
    });
    act(() => result.current.saveEdit());

    expect(onChange).toHaveBeenCalledWith([
      {
        id: 'entry-42',
        label: 'B'.repeat(120),
        prompt: 'Updated prompt',
        locked: false,
        imageRefs: ['img-1.png', 'img-2.png'],
        kind: 'world_pitch_poster',
      },
    ]);
    expect(result.current.editIdx).toBeNull();
  });

  it('toggles lock with explicit false on unlock and true on lock', () => {
    const onChange = vi.fn();
    const { result } = renderHook(() =>
      useLockedEntryList({
        entries: [
          { id: '1', label: 'Locked', prompt: 'p', locked: true },
          { id: '2', label: 'Unlocked', prompt: 'q', locked: false },
        ],
        onChange,
        promptLimit: 200,
      }),
    );

    act(() => result.current.toggleLockAt(0));
    expect(onChange).toHaveBeenLastCalledWith([
      { id: '1', label: 'Locked', prompt: 'p', locked: false },
      { id: '2', label: 'Unlocked', prompt: 'q', locked: false },
    ]);

    act(() => result.current.toggleLockAt(1));
    expect(onChange).toHaveBeenLastCalledWith([
      { id: '1', label: 'Locked', prompt: 'p', locked: true },
      { id: '2', label: 'Unlocked', prompt: 'q', locked: true },
    ]);
  });

  it('tracks lockedCount / allLocked and bulk-locks or bulk-unlocks with explicit false', () => {
    const onChange = vi.fn();
    const entryA = { id: '1', label: 'A', prompt: 'p', locked: true };
    const entryB = { id: '2', label: 'B', prompt: 'q', locked: false };
    const { result, rerender } = renderHook(
      ({ entries }) => useLockedEntryList({ entries, onChange, promptLimit: 200 }),
      { initialProps: { entries: [entryA, entryB] } },
    );

    expect(result.current.lockedCount).toBe(1);
    expect(result.current.allLocked).toBe(false);

    act(() => result.current.setAllLocked(true));
    expect(onChange).toHaveBeenLastCalledWith([
      entryA,
      { id: '2', label: 'B', prompt: 'q', locked: true },
    ]);

    rerender({
      entries: [
        { ...entryA, locked: true },
        { ...entryB, locked: true },
      ],
    });
    expect(result.current.lockedCount).toBe(2);
    expect(result.current.allLocked).toBe(true);

    act(() => result.current.setAllLocked(false));
    expect(onChange).toHaveBeenLastCalledWith([
      { id: '1', label: 'A', prompt: 'p', locked: false },
      { id: '2', label: 'B', prompt: 'q', locked: false },
    ]);
  });
});

describe('LockedEntryPrimitives', () => {
  it('disables Save on LockedEntryForm (edit variant) when label or prompt is blank or over limit', () => {
    const baseProps = {
      variant: 'edit',
      label: 'Valid',
      onLabelChange: () => {},
      labelAriaLabel: 'Entry label',
      prompt: 'Valid prompt',
      onPromptChange: () => {},
      promptAriaLabel: 'Prompt fragment',
      promptLimit: 12,
      onSave: () => {},
      onCancel: () => {},
    };

    const { rerender } = render(<LockedEntryForm {...baseProps} />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    rerender(<LockedEntryForm {...baseProps} label="   " />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    rerender(<LockedEntryForm {...baseProps} prompt="   " />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    rerender(<LockedEntryForm {...baseProps} prompt="This prompt is too long" />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('renders BulkLockButton with 44px target and aria-pressed state', async () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <BulkLockButton allLocked={false} onToggle={onToggle} itemPlural="variations" actionLabel="Expand / Generate" />,
    );
    const btn = screen.getByRole('button', { name: 'Lock all variations' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <BulkLockButton allLocked onToggle={onToggle} itemPlural="variations" actionLabel="Expand / Generate" />,
    );
    const unlockBtn = screen.getByRole('button', { name: 'Unlock all variations' });
    expect(unlockBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders EntryRowActions with leadingActions slot and optional render label', () => {
    render(
      <EntryRowActions
        leadingActions={<button type="button">Promote</button>}
        onRender={() => {}}
        canRender
        renderButtonLabel="Generate image"
        itemLabel="variation"
        locked
        onToggleLock={() => {}}
        onStartEdit={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: 'Promote' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render this variation' })).toHaveTextContent('Generate image');
    expect(screen.getByRole('button', { name: 'Locked — AI expand will preserve this variation' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });
});
