// Mood Boards source for GalleryImagePicker: choose a board, then pick one of its gallery-backed
// still pins or its poster. Video, text and external-URL pins have no gallery filename and are skipped.
// A picked row carries the full `caption` and the `moodBoardId` it came from.

import { useCallback, useState } from 'react';
import { getMoodBoard, listMoodBoardNames } from '../../services/apiMoodBoard';
import { moodBoardItemAnalysisSource } from '../../lib/moodBoardItemSrc';
import useListResource from '../../hooks/useListResource';
import ListLoadError from '../ui/ListLoadError';
import PickerImageGrid from './PickerImageGrid';

const fetchBoardNames = () => listMoodBoardNames({ silent: true });

// The board's poster first, then each still pin that resolves to a gallery file.
function moodBoardPickerImages(board) {
  const images = new Map();
  const poster = typeof board?.posterImageRef === 'string' ? board.posterImageRef.trim() : '';
  const moodBoardId = board?.id;
  if (poster && !poster.includes('/') && !poster.includes('\\')) images.set(poster, { filename: poster, label: 'Board poster', caption: '', moodBoardId });
  (Array.isArray(board?.items) ? board.items : []).forEach((item, index) => {
    const filename = moodBoardItemAnalysisSource(item)?.filename;
    if (item?.type !== 'image' || !filename) return;
    // A file already listed (the poster is often a pin too) keeps one tile but takes the pin's caption.
    const held = images.get(filename);
    if (held) { held.caption ||= item.caption || ''; return; }
    const caption = typeof item.caption === 'string' ? item.caption.trim().replace(/\s+/g, ' ') : '';
    images.set(filename, { filename, caption: item.caption || '', moodBoardId, label: caption ? (caption.length > 60 ? `${caption.slice(0, 59)}…` : caption) : `Pin ${index + 1}` });
  });
  return [...images.values()];
}

function BoardImages({ boardId, excluded, onPick }) {
  const fetchImages = useCallback(async () => moodBoardPickerImages(await getMoodBoard(boardId, { silent: true })), [boardId]);
  const { items: images, state, error, retry } = useListResource(fetchImages);
  if (state === 'loading') return <p className="text-sm text-gray-400">Loading board…</p>;
  if (state === 'error') return <ListLoadError what="this mood board" error={error} onRetry={retry} />;
  if (images.length === 0) return <p className="text-sm text-gray-400">This mood board has no gallery images.</p>;
  return <PickerImageGrid images={images} excluded={excluded} onPick={onPick} />;
}

export default function MoodBoardPickerPane({ excluded, onPick, initialBoardId = null }) {
  const { items: boards, state, error, retry } = useListResource(fetchBoardNames);
  const [chosenId, setChosenId] = useState(initialBoardId || '');
  if (state === 'loading') return <p className="text-sm text-gray-400">Loading mood boards…</p>;
  if (state === 'error') return <ListLoadError what="mood boards" error={error} onRetry={retry} />;
  if (boards.length === 0) return <p className="text-sm text-gray-400">No mood boards yet.</p>;
  const boardId = boards.some((b) => b.id === chosenId) ? chosenId : boards[0].id;
  return (
    <div className="space-y-3">
      <div className="sm:w-64">
        <label htmlFor="mood-board-picker-board" className="sr-only">Mood board</label>
        <select id="mood-board-picker-board" value={boardId} onChange={(e) => setChosenId(e.target.value)}
          className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-1.5 text-xs text-white focus:outline-hidden focus:border-port-accent">
          {boards.map((b) => <option key={b.id} value={b.id}>{b.name || b.id}</option>)}
        </select>
      </div>
      <BoardImages key={boardId} boardId={boardId} excluded={excluded} onPick={onPick} />
    </div>
  );
}
