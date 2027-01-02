// The "Filter shots" list and what it reads from each shot, shared by the Shots panel and "Apply settings to other shots".

import { useMemo, useState } from 'react';
import { FILM_SHOT_STATUSES, filmShotStatus } from '../../lib/filmScript.js';
import { shotEffectCount } from '../../lib/musicVideoShotEffects.js';

// Status counts saved takes only, so the filter, the chip and the library bar agree. Local auditions never count.
function shotFacts(scenes) {
  const statuses = new Map();
  const statusCounts = new Map();
  const effectCounts = new Map();
  let withEffects = 0;
  let notedCount = 0;
  let hasEstimated = false;
  for (const item of scenes) {
    const status = filmShotStatus(item);
    statuses.set(item.sceneId, status);
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
    const fx = shotEffectCount(item);
    effectCounts.set(item.sceneId, fx);
    if (fx > 0) withEffects += 1;
    if (item.notes.length > 0) notedCount += 1;
    if (item.estimated) hasEstimated = true;
  }
  return { total: scenes.length, statuses, statusCounts, effectCounts, withEffects, notedCount, hasEstimated };
}

/** The filter chosen for `scenes`, the shots that match it, and the facts of each shot, read once for all. */
export function useFilmShotFilter(scenes) {
  const [value, setValue] = useState('all');
  const facts = useMemo(() => shotFacts(scenes), [scenes]);
  const { statuses, effectCounts } = facts;
  const matches = useMemo(() => (value === 'all' ? scenes : scenes.filter((item) => {
    const status = statuses.get(item.sceneId);
    if (value === 'picture') return status !== 'none';
    if (value === 'effects') return effectCounts.get(item.sceneId) > 0;
    if (value === 'notes') return item.notes.length > 0;
    if (value === 'voice') return item.narration.length || item.dialogue.length;
    return value === status;
  })), [scenes, value, statuses, effectCounts]);
  return { ...facts, value, setValue, matches };
}

/** `filter` is what `useFilmShotFilter` returned. */
export function FilmShotFilter({ filter: { total, statusCounts, withEffects, notedCount, value, setValue } }) {
  const count = (id) => statusCounts.get(id) ?? 0;
  return (
    <select aria-label="Filter shots" className="min-h-7 min-w-0 flex-1 basis-24 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11" value={value} onChange={(event) => setValue(event.target.value)}>
      <option value="all">All shots ({total})</option>
      <option value="picture">With picture ({total - count('none')})</option>
      {FILM_SHOT_STATUSES.map(({ id, label }) => <option key={id} value={id}>{label} ({count(id)})</option>)}
      <option value="voice">Voice</option>
      <option value="effects">With active effects ({withEffects})</option>
      <option value="notes">With notes ({notedCount})</option>
    </select>
  );
}
