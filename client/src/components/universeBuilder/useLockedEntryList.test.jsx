import { describe, it, expect, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import useLockedEntryList from './useLockedEntryList.js';
import { LockedEntryForm, BulkLockButton, EntryRowActions } from './LockedEntryPrimitives.jsx';
import { adoptServerEntryIds } from '../../lib/universeBuilderShared.js';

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

  it('keeps active edit bound to the original entry when an earlier sibling row is removed', () => {
    let entries = [
      { id: 'e1', label: 'First', prompt: 'p1', locked: true },
      { id: 'e2', label: 'Second', prompt: 'p2', locked: true, imageRefs: ['img.png'] },
      { id: 'e3', label: 'Third', prompt: 'p3', locked: false },
    ];
    const onChange = vi.fn((next) => { entries = next; });
    const { result, rerender } = renderHook(
      ({ list }) => useLockedEntryList({ entries: list, onChange, promptLimit: 200 }),
      { initialProps: { list: entries } },
    );

    act(() => result.current.startEdit(1, entries[1]));
    expect(result.current.editKey).toBe('id:e2');
    expect(result.current.editIdx).toBe(1);

    act(() => {
      result.current.setEditLabel('Second (edited)');
      result.current.setEditPrompt('updated p2');
    });

    // Remove the earlier row while Second is still open for editing.
    act(() => result.current.removeAt(0));
    rerender({ list: entries });

    expect(result.current.editKey).toBe('id:e2');
    expect(result.current.editIdx).toBe(0);

    act(() => result.current.saveEdit());
    rerender({ list: entries });

    expect(entries).toEqual([
      { id: 'e2', label: 'Second (edited)', prompt: 'updated p2', locked: true, imageRefs: ['img.png'] },
      { id: 'e3', label: 'Third', prompt: 'p3', locked: false },
    ]);
    expect(result.current.editKey).toBeNull();
    expect(result.current.editIdx).toBeNull();
  });

  it('clears edit state cleanly when the actively edited row is removed', () => {
    let entries = [
      { id: 'e1', label: 'First', prompt: 'p1', locked: true },
      { id: 'e2', label: 'Second', prompt: 'p2', locked: true },
    ];
    const onChange = vi.fn((next) => { entries = next; });
    const { result, rerender } = renderHook(
      ({ list }) => useLockedEntryList({ entries: list, onChange, promptLimit: 200 }),
      { initialProps: { list: entries } },
    );

    act(() => result.current.startEdit(0, entries[0]));
    expect(result.current.editKey).toBe('id:e1');

    act(() => result.current.removeAt(0));
    rerender({ list: entries });

    expect(result.current.editKey).toBeNull();
    expect(result.current.editIdx).toBeNull();
    expect(entries).toEqual([{ id: 'e2', label: 'Second', prompt: 'p2', locked: true }]);

    // Subsequent saveEdit is a no-op and never touches remaining entries.
    const callsBefore = onChange.mock.calls.length;
    act(() => result.current.saveEdit());
    expect(onChange).toHaveBeenCalledTimes(callsBefore);
  });

  it('edits newly added entries without a server id safely while other rows are removed without adding extra keys', () => {
    let entries = [
      { id: 'e1', label: 'Persisted', prompt: 'p1', locked: true },
    ];
    const onChange = vi.fn((next) => { entries = next; });
    const { result, rerender } = renderHook(
      ({ list }) => useLockedEntryList({ entries: list, onChange, promptLimit: 200 }),
      { initialProps: { list: entries } },
    );

    // Add two unsaved entries without server ids.
    act(() => {
      result.current.setNewLabel('Unsaved A');
      result.current.setNewPrompt('prompt a');
    });
    act(() => result.current.addEntry());
    rerender({ list: entries });

    act(() => {
      result.current.setNewLabel('Unsaved B');
      result.current.setNewPrompt('prompt b');
    });
    act(() => result.current.addEntry());
    rerender({ list: entries });

    const unsavedB = entries[2];
    expect(unsavedB).toEqual({ label: 'Unsaved B', prompt: 'prompt b', locked: true });
    expect(Object.keys(unsavedB).sort()).toEqual(['label', 'locked', 'prompt']);
    const initialKeyB = result.current.getEntryKey(unsavedB, 2);

    // Start editing Unsaved B, then remove Persisted and Unsaved A above it.
    act(() => result.current.startEdit(2, unsavedB));
    act(() => {
      result.current.setEditLabel('Unsaved B renamed');
      result.current.setEditPrompt('prompt b v2');
    });

    act(() => result.current.removeAt(0));
    rerender({ list: entries });
    act(() => result.current.removeAt(0));
    rerender({ list: entries });

    expect(result.current.editKey).toBe(initialKeyB);
    expect(result.current.editIdx).toBe(0);

    act(() => result.current.saveEdit());
    rerender({ list: entries });

    expect(entries).toEqual([
      { label: 'Unsaved B renamed', prompt: 'prompt b v2', locked: true },
    ]);
    // Fallback identity is preserved across the edit so the row does not remount.
    expect(result.current.getEntryKey(entries[0], 0)).toBe(initialKeyB);
    expect(Object.keys(entries[0]).sort()).toEqual(['label', 'locked', 'prompt']);
  });

  it('preserves active unsaved edit when an id-less entry adopts a server-assigned id via adoptServerEntryIds', () => {
    let entries = [
      { label: 'New board', prompt: 'initial prompt', locked: true },
    ];
    const onChange = vi.fn((next) => { entries = next; });
    const { result, rerender } = renderHook(
      ({ list }) => useLockedEntryList({ entries: list, onChange, promptLimit: 200 }),
      { initialProps: { list: entries } },
    );

    const initialKey = result.current.getEntryKey(entries[0], 0);
    act(() => result.current.startEdit(0, entries[0]));
    act(() => result.current.setEditPrompt('updated draft prompt'));
    expect(result.current.editIdx).toBe(0);
    expect(result.current.editKey).toBe(initialKey);

    // World Save completes in the background and adopts the server-minted id.
    entries = adoptServerEntryIds(entries, [
      { id: 'server-1', label: 'New board', prompt: 'initial prompt', locked: true },
    ]);
    rerender({ list: entries });

    expect(result.current.editIdx).toBe(0);
    expect(result.current.editKey).toBe(initialKey);
    expect(result.current.editPrompt).toBe('updated draft prompt');
    expect(result.current.getEntryKey(entries[0], 0)).toBe(initialKey);

    act(() => result.current.saveEdit());
    rerender({ list: entries });

    expect(entries).toEqual([
      { id: 'server-1', label: 'New board', prompt: 'updated draft prompt', locked: true },
    ]);
    expect(result.current.editIdx).toBeNull();
    expect(result.current.editKey).toBeNull();
    // Subsequent renders with the adopted server id retain the same stable row key.
    expect(result.current.getEntryKey(entries[0], 0)).toBe(initialKey);
    expect(result.current.getEntryKey({ id: 'server-1', label: 'New board', prompt: 'refreshed' }, 0)).toBe(initialKey);
  });

  it('preserves active unsaved edit when a legacy transient-id entry adopts a persisted server id via adoptServerEntryIds', () => {
    let entries = [
      { id: 'transient-1', label: 'Legacy board', prompt: 'initial prompt', locked: true },
    ];
    const onChange = vi.fn((next) => { entries = next; });
    const { result, rerender } = renderHook(
      ({ list }) => useLockedEntryList({ entries: list, onChange, promptLimit: 200 }),
      { initialProps: { list: entries } },
    );

    const initialKey = result.current.getEntryKey(entries[0], 0);
    expect(initialKey).toBe('id:transient-1');

    act(() => result.current.startEdit(0, entries[0]));
    act(() => result.current.setEditPrompt('updated legacy prompt'));
    expect(result.current.editIdx).toBe(0);

    // syncEntryIdsFromServer replaces the transient id with the persisted id.
    entries = adoptServerEntryIds(entries, [
      { id: 'persisted-1', label: 'Legacy board', prompt: 'initial prompt', locked: true },
    ]);
    rerender({ list: entries });

    expect(result.current.editIdx).toBe(0);
    expect(result.current.editKey).toBe(initialKey);
    expect(result.current.editPrompt).toBe('updated legacy prompt');
    expect(result.current.getEntryKey(entries[0], 0)).toBe(initialKey);

    act(() => result.current.saveEdit());
    rerender({ list: entries });

    expect(entries).toEqual([
      { id: 'persisted-1', label: 'Legacy board', prompt: 'updated legacy prompt', locked: true },
    ]);
    expect(result.current.editIdx).toBeNull();
    expect(result.current.editKey).toBeNull();
    expect(result.current.getEntryKey(entries[0], 0)).toBe(initialKey);
  });

  it('does not allow a sibling or replacement record with the same label to inherit an active edit', () => {
    let entries = [
      { label: 'Duplicate', prompt: 'first prompt', locked: true },
      { label: 'Duplicate', prompt: 'second prompt', locked: true },
    ];
    const onChange = vi.fn((next) => { entries = next; });
    const { result, rerender } = renderHook(
      ({ list }) => useLockedEntryList({ entries: list, onChange, promptLimit: 200 }),
      { initialProps: { list: entries } },
    );

    // Edit the second duplicate-label entry, adopt server ids for both, and delete the first.
    act(() => result.current.startEdit(1, entries[1]));
    act(() => result.current.setEditPrompt('second edited'));

    entries = adoptServerEntryIds(entries, [
      { id: 'srv-a', label: 'Duplicate' },
      { id: 'srv-b', label: 'Duplicate' },
    ]);
    rerender({ list: entries });
    expect(result.current.editIdx).toBe(1);

    act(() => result.current.removeAt(0));
    rerender({ list: entries });
    expect(result.current.editIdx).toBe(0);
    expect(entries[0].id).toBe('srv-b');

    // External deletion of the edited record replaced by an unrelated same-label record
    // must close edit mode rather than letting the new record inherit the unsaved draft.
    entries = [{ id: 'srv-unrelated', label: 'Duplicate', prompt: 'other prompt', locked: true }];
    rerender({ list: entries });

    expect(result.current.editIdx).toBeNull();
    expect(result.current.editKey).toBeNull();

    const callsBefore = onChange.mock.calls.length;
    act(() => result.current.saveEdit());
    expect(onChange).toHaveBeenCalledTimes(callsBefore);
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
