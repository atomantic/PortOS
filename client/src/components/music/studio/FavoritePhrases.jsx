import { useState } from 'react';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../../lib/safeStorage';
import { readStudio, writeStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { MUSIC_CODE_MAX } from '../../../../../server/lib/musicCodeLimits.js';
import { formatCount } from '../../../lib/formatters';
import { GHOST_BTN } from '../designerStyles';
import toast from '../../ui/Toast';

const KEY = 'portos.synth.favoritePhrases';
const MAX = 12;

export function passageSource(source, score, [start, end]) {
  const settings = readStudio(source);
  const sections = [];
  if (!score.sections) sections.push({ name: 'Favorite', from: start, to: end });
  else for (const part of score.sections) {
    const first = Math.max(start, part.start);
    const last = Math.min(end, part.start + part.to - part.from);
    if (last <= first) continue;
    sections.push({
      name: part.name, from: part.from + first - part.start, to: part.from + last - part.start,
      bpm: score.tempos[first], endBpm: score.tempos[last - 1], beats: score.meters[first],
    });
  }
  return writeStudio(source, { ...settings, sections });
}

function readFavorites() {
  const stored = safeReadJsonStorage(KEY);
  return Array.isArray(stored) ? stored.filter((item) => typeof item?.title === 'string' && typeof item.code === 'string'
    && item.code.length <= MUSIC_CODE_MAX && item.code.trim()).slice(0, MAX) : [];
}

export default function FavoritePhrases({ source, score, loop, disabled, canCapture, onLoad }) {
  const [items, setItems] = useState(readFavorites);
  const [volatile, setVolatile] = useState(false);
  const save = (next) => {
    safeWriteJsonStorage(KEY, next);
    setVolatile(JSON.stringify(readFavorites()) !== JSON.stringify(next));
    setItems(next);
  };
  const capture = () => {
    const code = passageSource(source, score, loop);
    if (code.length > MUSIC_CODE_MAX) { toast.error(`Shorten the source to fit the favorite within ${formatCount(MUSIC_CODE_MAX)} characters.`); return; }
    const title = `${score.title || 'Sketch'} · bars ${loop[0] + 1}–${loop[1]}`;
    save([{ title, code }, ...items.filter((item) => item.code !== code)]);
  };
  return (
    <details className="rounded border border-port-border p-2 text-xs">
      <summary className="cursor-pointer">Favorite passages · {items.length}/{MAX} in this browser</summary>
      <p className="my-2">Select a loop to keep a passage. Develop opens it as a new song with the original patterns.</p>
      <button type="button" className={GHOST_BTN} disabled={disabled || !canCapture || !loop || !score || items.length >= MAX} onClick={capture}>Favorite loop</button>
      {volatile && <p role="alert">Storage unavailable. Changes only last until you leave.</p>}
      {items.map((item, i) => (
        <div key={i} className="mt-2 flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-words">{item.title}</span>
          <button type="button" className={GHOST_BTN} disabled={disabled} onClick={() => onLoad({ ...item, language: 'synth' })}>Develop</button>
          <button type="button" className={GHOST_BTN} disabled={disabled} onClick={() => save(items.filter((_, at) => at !== i))}>Unfavorite</button>
        </div>
      ))}
    </details>
  );
}
