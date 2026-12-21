// "From gallery" on Takes & Prompt (#25023): the shared picture picker, opened on the film's linked Mood Board
// when it has one, filing the picked picture as a take of the open shot.

import { useState } from 'react';
import GalleryImagePicker from '../../imageGen/GalleryImagePicker.jsx';

/** `onPick(filename)` files the picture as a take; `moodBoardId` opens the picker on that board's tab. */
export default function FilmGalleryPick({ moodBoardId = null, onPick }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="port-studio-btn" onClick={() => setOpen(true)}>From gallery</button>
      <GalleryImagePicker open={open} onClose={() => setOpen(false)} moodBoardId={moodBoardId}
        onSelect={(item) => { if (item?.filename) onPick(item.filename); }} />
    </>
  );
}
