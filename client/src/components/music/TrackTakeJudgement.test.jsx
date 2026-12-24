import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TrackTakeJudgement from './TrackTakeJudgement';

afterEach(cleanup);

describe('TrackTakeJudgement', () => {
  it('sets a thumb, clears it on a second press, and saves or clears the note on blur', async () => {
    const onAnnotate = vi.fn(async () => true);
    const { rerender } = render(<TrackTakeJudgement render={{ id: 'r1' }} onAnnotate={onAnnotate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thumbs up' }));
    expect(onAnnotate).toHaveBeenLastCalledWith({ rating: 'up' });

    rerender(<TrackTakeJudgement render={{ id: 'r1', rating: 'up', note: 'bright' }} onAnnotate={onAnnotate} />);
    expect(screen.getByRole('button', { name: 'Thumbs up' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Thumbs up' }));
    expect(onAnnotate).toHaveBeenLastCalledWith({ rating: null });

    const note = screen.getByLabelText('Note on this take');
    fireEvent.change(note, { target: { value: '' } });
    fireEvent.blur(note);
    await waitFor(() => expect(onAnnotate).toHaveBeenLastCalledWith({ note: '' }));
  });

  it('keeps the typed note when saving fails', async () => {
    const onAnnotate = vi.fn(async () => false);
    render(<TrackTakeJudgement render={{ id: 'r1', note: 'old' }} onAnnotate={onAnnotate} />);
    const note = screen.getByLabelText('Note on this take');
    fireEvent.change(note, { target: { value: 'new words' } });
    fireEvent.blur(note);
    await waitFor(() => expect(onAnnotate).toHaveBeenCalled());
    expect(note).toHaveValue('new words');
  });
});
