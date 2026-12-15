import { useLayoutEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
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

  // Callers open the picker from an async load (#23626), so the dialog can be
  // clickable after its commit but before React flushes passive effects. A
  // layout effect lands in that gap on every run; the selection must survive.
  it('keeps a selection made before the open transition finishes settling', () => {
    const onAdd = vi.fn();
    let open;
    function Host() {
      const [isOpen, setOpen] = useState(false);
      open = () => setOpen(true);
      useLayoutEffect(() => {
        if (isOpen) fireEvent.click(screen.getByLabelText('Select Daybreak'));
      }, [isOpen]);
      return <AlbumTrackPicker open={isOpen} tracks={tracks} single onAdd={onAdd} onClose={() => {}} />;
    }
    render(<Host />);
    act(() => open());
    fireEvent.click(screen.getByRole('button', { name: /select track/i }));
    expect(onAdd).toHaveBeenCalledWith([tracks[2]]);
  });
});
