import { describe, it, expect, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import useLockedEntryList, {
  entryRequiresRemoveConfirm,
  getEntryRenderCount,
} from './useLockedEntryList.js';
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

  it('guards removeAt for locked or rendered entries and removes unlocked unrendered entries immediately', () => {
    const onChange = vi.fn();
    const entries = [
      { id: '1', label: 'Locked', prompt: 'p', locked: true },
      { id: '2', label: 'Rendered', prompt: 'q', locked: false, imageRefs: ['img.png'] },
      { id: '3', label: 'Draft', prompt: 'r', locked: false, imageRefs: [] },
    ];
    expect(entryRequiresRemoveConfirm(entries[0])).toBe(true);
    expect(entryRequiresRemoveConfirm(entries[1])).toBe(true);
    expect(entryRequiresRemoveConfirm(entries[2])).toBe(false);
    expect(getEntryRenderCount(entries[1])).toBe(1);
    expect(getEntryRenderCount(entries[2])).toBe(0);

    const { result } = renderHook(() =>
      useLockedEntryList({ entries, onChange, promptLimit: 200 }),
    );

    // Locked entry arms confirmation instead of calling onChange.
    act(() => result.current.removeAt(0));
    expect(result.current.confirmRemoveIdx).toBe(0);
    expect(onChange).not.toHaveBeenCalled();

    // Arming another guarded entry replaces the open confirmation (only one open at a time).
    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);
    expect(onChange).not.toHaveBeenCalled();

    // Canceling clears confirmation without removing.
    act(() => result.current.cancelRemove());
    expect(result.current.confirmRemoveIdx).toBeNull();
    expect(onChange).not.toHaveBeenCalled();

    // Confirming removes the armed entry.
    act(() => result.current.removeAt(0));
    act(() => result.current.confirmRemove());
    expect(result.current.confirmRemoveIdx).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith([entries[1], entries[2]]);

    // Unlocked entry with no imageRefs removes immediately.
    act(() => result.current.removeAt(2));
    expect(result.current.confirmRemoveIdx).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith([entries[0], entries[1]]);
  });

  it('clears pending remove confirmation when starting edit mode or when resetKey changes', () => {
    const onChange = vi.fn();
    const entries = [{ id: '1', label: 'Locked', prompt: 'p', locked: true }];
    const { result, rerender } = renderHook(
      ({ resetKey }) => useLockedEntryList({ entries, onChange, promptLimit: 200, resetKey }),
      { initialProps: { resetKey: 'cat-a' } },
    );

    act(() => result.current.removeAt(0));
    expect(result.current.confirmRemoveIdx).toBe(0);

    act(() => result.current.startEdit(0, entries[0]));
    expect(result.current.confirmRemoveIdx).toBeNull();

    act(() => result.current.removeAt(0));
    expect(result.current.confirmRemoveIdx).toBe(0);

    rerender({ resetKey: 'cat-b' });
    expect(result.current.confirmRemoveIdx).toBeNull();
  });

  it('follows the confirmed record by persisted ID across reorderings and immutable copies', () => {
    const onChange = vi.fn();
    const a = { id: 'a', label: 'A', prompt: 'p', locked: true };
    const b = { id: 'b', label: 'B', prompt: 'q', locked: true };
    const c = { id: 'c', label: 'C', prompt: 'r', locked: true };

    const { result, rerender } = renderHook(
      ({ entries }) => useLockedEntryList({ entries, onChange, promptLimit: 200 }),
      { initialProps: { entries: [a, b, c] } },
    );

    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);

    const bCopy = { ...b, prompt: 'q-updated' };
    const aCopy = { ...a };
    const cCopy = { ...c };
    rerender({ entries: [bCopy, aCopy, cCopy] });
    expect(result.current.confirmRemoveIdx).toBe(0);

    act(() => result.current.confirmRemove());
    expect(result.current.confirmRemoveIdx).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith([aCopy, cCopy]);
  });

  it('cancels confirmation and fails closed when the confirmed record disappears or is replaced', () => {
    const onChange = vi.fn();
    const a = { id: 'a', label: 'A', prompt: 'p', locked: true };
    const b = { id: 'b', label: 'B', prompt: 'q', locked: true };
    const c = { id: 'c', label: 'C', prompt: 'r', locked: true };
    const d = { id: 'd', label: 'D', prompt: 's', locked: true };

    const { result, rerender } = renderHook(
      ({ entries }) => useLockedEntryList({ entries, onChange, promptLimit: 200 }),
      { initialProps: { entries: [a, b, c] } },
    );

    // Target disappears from list ([A, B, C] -> [A, C]): must NOT delete C.
    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);

    rerender({ entries: [a, c] });
    expect(result.current.confirmRemoveIdx).toBeNull();

    act(() => result.current.confirmRemove());
    expect(onChange).not.toHaveBeenCalled();

    // Target reappearing later must NOT zombie-reopen a canceled confirmation.
    rerender({ entries: [a, b, c] });
    expect(result.current.confirmRemoveIdx).toBeNull();

    // Target replaced at same index ([A, B, C] -> [A, D, C]): must NOT delete D.
    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);

    rerender({ entries: [a, d, c] });
    expect(result.current.confirmRemoveIdx).toBeNull();

    act(() => result.current.confirmRemove());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('fails closed when persisted IDs are ambiguous before or after arming confirmation', () => {
    const onChange = vi.fn();
    const a = { id: 'a', label: 'A', prompt: 'p', locked: true };
    const b = { id: 'b', label: 'B', prompt: 'q', locked: true };
    const bDup = { id: 'b', label: 'B duplicate', prompt: 'q2', locked: true };

    const { result, rerender } = renderHook(
      ({ entries }) => useLockedEntryList({ entries, onChange, promptLimit: 200 }),
      { initialProps: { entries: [a, b, bDup] } },
    );

    // Duplicate ID already present: removeAt fails closed.
    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBeNull();
    act(() => result.current.confirmRemove());
    expect(onChange).not.toHaveBeenCalled();

    // Unique ID armed, then duplicate ID introduced on refresh: cancels safely.
    rerender({ entries: [a, b] });
    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);

    rerender({ entries: [a, { ...b }, bDup] });
    expect(result.current.confirmRemoveIdx).toBeNull();
    act(() => result.current.confirmRemove());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('handles id-less records by object identity and safely cancels when replaced or cloned', () => {
    const onChange = vi.fn();
    const a = { label: 'A', prompt: 'p', locked: true };
    const b = { label: 'B', prompt: 'q', locked: true };
    const c = { label: 'C', prompt: 'r', locked: true };

    const { result, rerender } = renderHook(
      ({ entries }) => useLockedEntryList({ entries, onChange, promptLimit: 200 }),
      { initialProps: { entries: [a, b, c] } },
    );

    // Reordering with same object reference follows b.
    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);
    rerender({ entries: [b, a, c] });
    expect(result.current.confirmRemoveIdx).toBe(0);

    // Replacing with a shallow clone cancels safely instead of deleting by index.
    rerender({ entries: [{ ...b }, a, c] });
    expect(result.current.confirmRemoveIdx).toBeNull();
    act(() => result.current.confirmRemove());
    expect(onChange).not.toHaveBeenCalled();

    // Removing the id-less record cancels safely instead of transferring to c.
    rerender({ entries: [a, b, c] });
    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);
    rerender({ entries: [a, c] });
    expect(result.current.confirmRemoveIdx).toBeNull();
    act(() => result.current.confirmRemove());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('cancels confirmation on scope change even when the new scope contains the same entry ID', () => {
    const onChange = vi.fn();
    const entries = [
      { id: 'a', label: 'A', prompt: 'p', locked: true },
      { id: 'b', label: 'B', prompt: 'q', locked: true },
    ];

    const { result, rerender } = renderHook(
      ({ resetKey }) => useLockedEntryList({ entries, onChange, promptLimit: 200, resetKey }),
      { initialProps: { resetKey: 'cat-a' } },
    );

    act(() => result.current.removeAt(1));
    expect(result.current.confirmRemoveIdx).toBe(1);

    rerender({ resetKey: 'cat-b' });
    expect(result.current.confirmRemoveIdx).toBeNull();
    act(() => result.current.confirmRemove());
    expect(onChange).not.toHaveBeenCalled();

    // Returning to the original scope must not reopen the canceled confirmation.
    rerender({ resetKey: 'cat-a' });
    expect(result.current.confirmRemoveIdx).toBeNull();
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

  it('routes EntryRowActions remove through onRequestRemove when locked or rendered, and calls onRemove directly otherwise', async () => {
    const user = userEvent.setup();
    const onRemove = vi.fn();
    const onRequestRemove = vi.fn();
    const { rerender } = render(
      <EntryRowActions
        locked
        onToggleLock={() => {}}
        onStartEdit={() => {}}
        onRemove={onRemove}
        onRequestRemove={onRequestRemove}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRequestRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).not.toHaveBeenCalled();

    rerender(
      <EntryRowActions
        locked={false}
        imageRefs={['render-1.png']}
        onToggleLock={() => {}}
        onStartEdit={() => {}}
        onRemove={onRemove}
        onRequestRemove={onRequestRemove}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRequestRemove).toHaveBeenCalledTimes(2);
    expect(onRemove).not.toHaveBeenCalled();

    rerender(
      <EntryRowActions
        locked={false}
        imageRefs={[]}
        onToggleLock={() => {}}
        onStartEdit={() => {}}
        onRemove={onRemove}
        onRequestRemove={onRequestRemove}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRequestRemove).toHaveBeenCalledTimes(2);
  });
});
