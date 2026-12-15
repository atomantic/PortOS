import { useEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import AlbumTrackPicker from './AlbumTrackPicker';

const tracks = [
  { id: 'track-1', title: 'Northern Lights', artist: 'The Examples', durationSec: 201 },
  { id: 'track-2', title: 'Midnight Signal', artist: 'Test Artist', durationSec: 185 },
  { id: 'track-3', title: 'Daybreak', artist: 'The Examples' },
];

describe('AlbumTrackPicker', () => {
  it('searches by title or artist and adds multiple selected tracks in library order', () => {
    const onAdd = vi.fn();
    const onClose = vi.fn();
    render(<AlbumTrackPicker open tracks={tracks} onAdd={onAdd} onClose={onClose} />);

    fireEvent.change(screen.getByRole('searchbox', { name: /search tracks/i }), { target: { value: 'examples' } });
    expect(screen.getByText('Northern Lights')).toBeTruthy();
    expect(screen.getByText('Daybreak')).toBeTruthy();
    expect(screen.queryByText('Midnight Signal')).toBeNull();

    fireEvent.click(screen.getByLabelText('Select Daybreak'));
    fireEvent.click(screen.getByLabelText('Select Northern Lights'));
    fireEvent.click(screen.getByRole('button', { name: /add selected/i }));

    expect(onAdd).toHaveBeenCalledWith([tracks[0], tracks[2]]);
    expect(onClose).toHaveBeenCalled();
  });

  it('does not allow an empty batch to be added', () => {
    render(<AlbumTrackPicker open tracks={tracks} onAdd={() => {}} onClose={() => {}} />);
    expect(screen.getByRole('button', { name: /add selected/i })).toBeDisabled();
  });

  it('supports single-selection mode and custom title', () => {
    const onAdd = vi.fn();
    const onClose = vi.fn();
    render(<AlbumTrackPicker open tracks={tracks} onAdd={onAdd} onClose={onClose} single title="Pick soundtrack track" />);

    expect(screen.getByRole('heading', { name: 'Pick soundtrack track' })).toBeTruthy();
    const selectBtn = screen.getByRole('button', { name: /select track/i });
    expect(selectBtn).toBeDisabled();

    fireEvent.click(screen.getByLabelText('Select Daybreak'));
    expect(selectBtn).not.toBeDisabled();

    // Selecting another replaces the selection in single mode
    fireEvent.click(screen.getByLabelText('Select Northern Lights'));
    fireEvent.click(selectBtn);

    expect(onAdd).toHaveBeenCalledWith([tracks[0]]);
    expect(onClose).toHaveBeenCalled();
  });

  it('clears the search and selection each time it reopens', () => {
    const props = { tracks, onAdd: () => {}, onClose: () => {} };
    const { rerender } = render(<AlbumTrackPicker open {...props} />);
    fireEvent.change(screen.getByRole('searchbox', { name: /search tracks/i }), { target: { value: 'day' } });
    fireEvent.click(screen.getByLabelText('Select Daybreak'));
    expect(screen.getByText('1 selected')).toBeTruthy();

    rerender(<AlbumTrackPicker open={false} {...props} />);
    rerender(<AlbumTrackPicker open {...props} />);
    expect(screen.getByText('0 selected')).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: /search tracks/i })).toHaveValue('');
    expect(screen.getByText('Midnight Signal')).toBeTruthy();
  });

  // Callers open the picker from an async load (#23626). A default-priority
  // render commits the dialog before its passive effects run, so a selection
  // made in that gap must survive the open transition.
  it('keeps a selection made before the open transition finishes settling', async () => {
    const onAdd = vi.fn();
    let open;
    function Host() {
      const [isOpen, setOpen] = useState(false);
      useEffect(() => { open = () => setOpen(true); }, []);
      return <AlbumTrackPicker open={isOpen} tracks={tracks} single onAdd={onAdd} onClose={() => {}} />;
    }
    render(<Host />);
    const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    let observer;
    let deadline;
    try {
      // Click inside the first DOM-mutation microtask: after commit, before the
      // scheduler task that flushes passive effects (commit requests a paint,
      // so the scheduler yields the host task before running them).
      await new Promise((resolve, reject) => {
        observer = new MutationObserver(() => {
          const radio = document.querySelector('input[aria-label="Select Daybreak"]');
          if (!radio) return;
          observer.disconnect();
          fireEvent.click(radio);
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        deadline = setTimeout(() => reject(new Error('picker never rendered its tracks')), 2000);
        open();
      });
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    } finally {
      clearTimeout(deadline);
      observer?.disconnect();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    }
    fireEvent.click(screen.getByRole('button', { name: /select track/i }));
    expect(onAdd).toHaveBeenCalledWith([tracks[2]]);
  });
});
