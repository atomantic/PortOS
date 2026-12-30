// Join the film's saved ingredient pool to the open screenplay, counting each file once across shots.

import { filmSourceAspect } from '../../../server/lib/film/filmFrame.js';
import { filmDefaultTake, filmSceneCreditsImages } from './filmScript.js';

export const filmIngredientKey = ({ kind, filename }) => `${kind}:${filename}`;

export function formatFilmSize(size) {
  const { width, height } = size ?? {};
  const aspect = filmSourceAspect(width, height);
  if (!aspect) return 'Unknown size';
  return `${aspect === 'other' ? '' : `${aspect} · `}${width}×${height}`;
}

// Usage follows the open cut, including unsaved changes. An audition, a rejected take and
// an alternate aren't in use unless another shot has picked the very same file.
export function filmIngredients(items, scenes) {
  const files = new Map(items.map(item => [filmIngredientKey(item), item]));
  const joined = new Map();
  function add(record) {
    const key = filmIngredientKey(record);
    if (!joined.has(key)) {
      const saved = files.get(key);
      joined.set(key, { ...record, ...saved, key, saved: !!saved, shots: [], labels: [], used: scenes ? false : null });
    }
    return joined.get(key);
  }

  scenes?.forEach((shot, index) => {
    const chosen = filmDefaultTake(shot);
    const credits = filmSceneCreditsImages(shot);
    const usedFiles = new Set([chosen?.filename, ...credits.map(row => row.file)]);
    const seen = new Set();
    for (const take of [...shot.takes, ...credits.map(row => ({ filename: row.file }))]) {
      const item = add({ kind: take.video ? 'video' : 'image', filename: take.filename });
      if (take.label) item.labels.push(take.label);
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      const used = usedFiles.has(take.filename);
      if (used) item.used = true;
      item.shots.push({ shot, number: index + 1, used });
    }
  });
  items.forEach(add);
  const counts = new Map();
  for (const item of joined.values()) {
    item.name = item.caption || item.labels[0] || item.filename;
    item.format = filmSourceAspect(item.width, item.height) ?? 'unknown';
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  }
  // Take numbers restart at each shot, so repeated labels need a unique preview and rating target.
  for (const item of joined.values()) {
    if (counts.get(item.name) > 1 && item.name !== item.filename) item.name += ` · ${item.filename}`;
  }
  return [...joined.values()];
}

export const ingredientGroups = [
  { id: 'available', label: 'Available', matches: item => item.rating !== 'bad' },
  { id: 'good', label: 'Good', matches: item => item.rating === 'good' },
  { id: 'unrated', label: 'Unrated', matches: item => !item.rating },
  { id: 'floor', label: 'Cutting room floor', matches: item => item.rating === 'bad' },
];

export function filterFilmIngredients(items, { kind, usage, query, tag, format }) {
  const needle = query.trim().toLowerCase();
  const shotNumber = /^(?:shot\s+|#)(\d+)$/.exec(needle);
  return items.filter(item => {
    if (kind === 'clips' && item.kind !== 'video') return false;
    if (kind === 'frames' && item.kind !== 'image') return false;
    if (usage === 'used' && !item.used) return false;
    if (usage === 'unused' && item.used !== false) return false;
    if (usage === 'unassigned' && (item.used === null || item.shots.length)) return false;
    if (format && item.format !== format) return false;
    if (tag && !item.tags?.includes(tag)) return false;
    if (shotNumber) return item.shots.some(({ number }) => number === Number(shotNumber[1]));
    return !needle || [item.filename, ...item.labels, item.caption, ...(item.tags ?? []),
      ...item.shots.map(({ shot, number }) => `Shot ${number} ${shot.sceneId}`)].join(' ').toLowerCase().includes(needle);
  });
}
