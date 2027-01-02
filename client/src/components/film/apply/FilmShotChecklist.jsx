// The shots to change, with check boxes, shared by "Apply settings to other shots" and "Copy to other shots".

import { useMemo, useState } from 'react';
import { filmShotLabel } from '../filmShotLabel.js';
import { FilmShotFilter, useFilmShotFilter } from '../FilmShotFilter.jsx';

export const CHECK_ROW = 'flex min-h-7 items-center gap-2 text-xs pointer-coarse:min-h-11';
export const toggled = (set, id) => {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
};

/** The choice among `others`, the shots that can get a copy: `ticked` in film order, and how many of them the filter hides. */
export function useFilmShotChecklist(others) {
  const [where, setWhere] = useState(() => new Set());
  const filter = useFilmShotFilter(others);
  const ticked = useMemo(() => others.filter(({ sceneId }) => where.has(sceneId)), [others, where]);
  const shown = new Set(filter.matches.map(({ sceneId }) => sceneId));
  return { others, where, setWhere, filter, ticked, shown, hidden: ticked.filter(({ sceneId }) => !shown.has(sceneId)).length };
}

/** `checklist` is what `useFilmShotChecklist` returned, `source` the shot that is copied from. */
export function FilmShotChecklist({ source, checklist: { others, where, setWhere, filter, shown } }) {
  const inScene = others.filter(({ section }) => section === source.section);
  return (
    <fieldset className="mt-4 min-w-0">
      <legend className="text-sm font-medium">Shots to change</legend>
      <div className="my-1 flex flex-wrap items-center gap-1.5">
        <button type="button" className="port-studio-btn" onClick={() => setWhere((current) => new Set([...current, ...shown]))}>All</button>
        <button type="button" className="port-studio-btn" onClick={() => setWhere(new Set())}>None</button>
        <button type="button" className="port-studio-btn" disabled={!inScene.length} title={source.heading}
          onClick={() => setWhere(new Set(inScene.map(({ sceneId }) => sceneId)))}>This scene</button>
        <FilmShotFilter filter={filter} />
      </div>
      {filter.matches.map((shot) => (
        <label key={shot.sceneId} className={CHECK_ROW}>
          <input type="checkbox" checked={where.has(shot.sceneId)} onChange={() => setWhere((current) => toggled(current, shot.sceneId))} />
          <span className="min-w-0 truncate"><strong>{filmShotLabel(shot)}</strong> · {shot.direction || shot.heading}</span>
        </label>
      ))}
      {!filter.matches.length && <p className="text-xs text-port-text-muted">No shots match this filter.</p>}
    </fieldset>
  );
}
