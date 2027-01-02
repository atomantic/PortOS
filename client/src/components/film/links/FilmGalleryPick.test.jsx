import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import FilmGalleryPick from './FilmGalleryPick.jsx';

const picker = vi.fn();
vi.mock('../../imageGen/GalleryImagePicker.jsx', () => ({
  default: (props) => {
    picker(props);
    return props.open ? <button type="button" onClick={() => props.onSelect({ filename: 'neon.png' })}>Pick neon</button> : null;
  },
}));

describe('FilmGalleryPick', () => {
  it('opens the shared picker on the linked Mood Board and files the pick as a take', () => {
    const onPick = vi.fn();
    render(<FilmGalleryPick moodBoardId="mb-1" onPick={onPick} />);
    expect(picker).toHaveBeenLastCalledWith(expect.objectContaining({ open: false, moodBoardId: 'mb-1' }));
    fireEvent.click(screen.getByRole('button', { name: 'From gallery' }));
    expect(picker).toHaveBeenLastCalledWith(expect.objectContaining({ open: true, moodBoardId: 'mb-1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick neon' }));
    expect(onPick).toHaveBeenCalledWith('neon.png');
    // Without `onPickClip` (Scene Study references) only pictures are offered.
    expect(screen.queryByRole('button', { name: 'Clip from gallery' })).not.toBeInTheDocument();
  });
});
