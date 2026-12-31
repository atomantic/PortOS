import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import DeletableHealthRow from './DeletableHealthRow';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('DeletableHealthRow', () => {
  it('renders a 44px delete trigger button and invokes onRequestDelete', () => {
    const onRequestDelete = vi.fn();
    render(
      <DeletableHealthRow
        removing={false}
        onExited={vi.fn()}
        confirming={false}
        deleteLabel="body entry 2026-05-01"
        onRequestDelete={onRequestDelete}
        onCancelDelete={vi.fn()}
        onConfirmDelete={vi.fn()}
      >
        <span>2026-05-01</span>
        <span>175 lbs</span>
      </DeletableHealthRow>
    );

    const deleteBtn = screen.getByRole('button', { name: 'Delete body entry 2026-05-01' });
    expect(deleteBtn.className).toContain('min-h-[44px]');
    expect(deleteBtn.className).toContain('min-w-[44px]');
    fireEvent.click(deleteBtn);
    expect(onRequestDelete).toHaveBeenCalledTimes(1);
  });

  it('shows ConfirmButtonPair when confirming and wires confirm/cancel callbacks', () => {
    const onConfirmDelete = vi.fn();
    const onCancelDelete = vi.fn();
    render(
      <DeletableHealthRow
        removing={false}
        onExited={vi.fn()}
        confirming
        deleteLabel="blood pressure 2026-05-01"
        onRequestDelete={vi.fn()}
        onCancelDelete={onCancelDelete}
        onConfirmDelete={onConfirmDelete}
      >
        <span>2026-05-01</span>
      </DeletableHealthRow>
    );

    expect(screen.getByText('Delete?')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Confirm delete blood pressure 2026-05-01' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancelDelete).toHaveBeenCalledTimes(1);
  });

  it('omits delete controls when canDelete is false and supports render-prop children', () => {
    render(
      <DeletableHealthRow
        removing={false}
        onExited={vi.fn()}
        canDelete={false}
        confirming={false}
        deleteLabel="workout 2026-05-01"
        onRequestDelete={vi.fn()}
        onCancelDelete={vi.fn()}
        onConfirmDelete={vi.fn()}
      >
        {(deleteControl) => (
          <div data-testid="custom-row">
            <span>Running</span>
            {deleteControl}
          </div>
        )}
      </DeletableHealthRow>
    );

    expect(screen.getByTestId('custom-row')).toHaveTextContent('Running');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('calls onExited after collapse timer when removing becomes true', () => {
    vi.useFakeTimers();
    const onExited = vi.fn();
    const { rerender } = render(
      <DeletableHealthRow
        removing={false}
        onExited={onExited}
        confirming={false}
        deleteLabel="entry 2026-05-01"
        onRequestDelete={vi.fn()}
        onCancelDelete={vi.fn()}
        onConfirmDelete={vi.fn()}
      >
        <span>2026-05-01</span>
      </DeletableHealthRow>
    );

    rerender(
      <DeletableHealthRow
        removing
        onExited={onExited}
        confirming={false}
        deleteLabel="entry 2026-05-01"
        onRequestDelete={vi.fn()}
        onCancelDelete={vi.fn()}
        onConfirmDelete={vi.fn()}
      >
        <span>2026-05-01</span>
      </DeletableHealthRow>
    );

    vi.advanceTimersByTime(250);
    expect(onExited).toHaveBeenCalledTimes(1);
  });
});
