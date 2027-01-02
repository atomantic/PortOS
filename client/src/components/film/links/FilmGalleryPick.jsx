// "From gallery" and "Clip from gallery" on Takes & Prompt (#25023, #28340): the shared gallery pickers, filing
// the picked picture or clip as a take of the open shot. The picture picker opens on the film's linked Mood Board
// when it has one.

import { Suspense, useState } from 'react';
import GalleryImagePicker from '../../imageGen/GalleryImagePicker.jsx';
import { lazyWithReload } from '../../../lib/lazyWithReload.js';

const GalleryVideoPicker = lazyWithReload(() => import('../../videoGen/GalleryVideoPicker.jsx'));

/**
 * `onPick(filename)` files the picture as a take; `moodBoardId` opens the picker on that board's tab. With
 * `onPickClip(filename)`, clips in Media History are offered too, filed as the same file with nothing uploaded.
 */
export default function FilmGalleryPick({ moodBoardId = null, onPick, onPickClip = null }) {
  const [open, setOpen] = useState(false);
  const [clipOpen, setClipOpen] = useState(false);
  return (
    <>
      <button type="button" className="port-studio-btn" onClick={() => setOpen(true)}>From gallery</button>
      <GalleryImagePicker open={open} onClose={() => setOpen(false)} moodBoardId={moodBoardId}
        onSelect={(item) => { if (item?.filename) onPick(item.filename); }} />
      {onPickClip && <button type="button" className="port-studio-btn" onClick={() => setClipOpen(true)}>Clip from gallery</button>}
      {onPickClip && clipOpen && (
        <Suspense fallback={null}>
          <GalleryVideoPicker open onClose={() => setClipOpen(false)}
            onSelect={(item) => { if (item?.filename) onPickClip(item.filename); }} />
        </Suspense>
      )}
    </>
  );
}
