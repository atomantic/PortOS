// "Apply settings to other shots": the director ticks what to copy from one shot and the shots that get it, in one save and one undo step.

import { useId, useMemo, useState } from 'react';
import { plural } from '../../../lib/formatters.js';
import Drawer from '../../Drawer.jsx';
import { filmShotLabel } from '../filmShotLabel.js';
import { FilmShotFilter, useFilmShotFilter } from '../FilmShotFilter.jsx';
import { copyableSettings, planSettingCopy } from './shotSettingGroups.js';

const ROW = 'flex min-h-7 items-center gap-2 text-xs pointer-coarse:min-h-11';
const toggled = (set, id) => {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
};

function SettingRow({ setting, ticked, notes, onToggle }) {
  const noteId = useId();
  return (
    <div>
      <label className={`${ROW} ${setting.blocked ? 'text-port-text-muted' : ''}`}>
        <input type="checkbox" checked={ticked} disabled={Boolean(setting.blocked)} onChange={onToggle} aria-describedby={notes.length ? noteId : undefined} />
        <span className="min-w-0 break-words"><strong className="font-medium">{setting.label}</strong>{' '}
          <span className="text-port-text-muted">{setting.words}</span>
        </span>
      </label>
      {notes.length > 0 && <div id={noteId} className="pb-1 pl-6 text-[11px] text-port-warning">{notes.map((note) => <p key={note}>{note}</p>)}</div>}
    </div>
  );
}

/** `source` is the shot to copy from and `scenes` the whole film. `onApply` gets `{ [sceneId]: patch }` for the shots that change. */
export default function FilmApplySettings({ source, scenes, shots, filmLook, onApply, onClose }) {
  const settings = useMemo(() => copyableSettings(shots[source.sceneId], filmLook), [shots, source.sceneId, filmLook]);
  const [what, setWhat] = useState(() => new Set(settings.filter(({ set, blocked }) => set && !blocked).map(({ id }) => id)));
  const [where, setWhere] = useState(() => new Set());
  const others = useMemo(() => scenes.filter(({ sceneId }) => sceneId !== source.sceneId), [scenes, source.sceneId]);
  const filter = useFilmShotFilter(others);
  const ticked = useMemo(() => others.filter(({ sceneId }) => where.has(sceneId)), [others, where]);
  const { patches, count, leftOut, coveredWayIn } = useMemo(() => planSettingCopy({
    settings: settings.filter(({ id, blocked }) => what.has(id) && !blocked), targets: new Set(ticked.map(({ sceneId }) => sceneId)), shots, scenes,
  }), [settings, what, ticked, shots, scenes]);
  const inScene = others.filter(({ section }) => section === source.section);
  const shown = new Set(filter.matches.map(({ sceneId }) => sceneId));
  const hidden = ticked.filter(({ sceneId }) => !shown.has(sceneId)).length;

  const notesOf = ({ id, blocked }) => [
    blocked && `Cannot be copied: ${blocked}.`,
    ...Object.entries(leftOut[id] ?? {}).map(([why, shotCount]) => `Left out on ${plural(shotCount, 'shot')}: ${why}.`),
    id === 'wayIn' && coveredWayIn > 0 && `Does not show on ${plural(coveredWayIn, 'shot')}: the way out of the shot before plays at that cut.`,
  ].filter(Boolean);
  const apply = () => {
    onApply(patches);
    onClose();
  };

  return (
    <Drawer open onClose={onClose} title="Apply settings to other shots" subtitle={`From shot ${filmShotLabel(source)}`} footer={(
      <div className="flex flex-wrap items-center justify-end gap-2">
        <p role="status" className="min-w-0 flex-1 basis-40 text-xs text-port-text-muted">
          {ticked.length && what.size ? `${count} of ${plural(ticked.length, 'ticked shot')} will change.` : 'Tick the settings and the shots.'}
          {hidden > 0 && ` The filter hides ${plural(hidden, 'ticked shot')}.`}
        </p>
        <button type="button" className="port-btn port-btn-primary" disabled={!count} onClick={apply}>Apply to {plural(count, 'shot')}</button>
      </div>
    )}>
      <fieldset className="min-w-0">
        <legend className="text-sm font-medium">What to copy</legend>
        <p className="text-[11px] text-port-text-muted">A setting this shot does not have is removed from the other shots.</p>
        {settings.map((setting) => (
          <SettingRow key={setting.id} setting={setting} ticked={what.has(setting.id) && !setting.blocked} notes={notesOf(setting)}
            onToggle={() => setWhat((current) => toggled(current, setting.id))} />
        ))}
      </fieldset>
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
          <label key={shot.sceneId} className={ROW}>
            <input type="checkbox" checked={where.has(shot.sceneId)} onChange={() => setWhere((current) => toggled(current, shot.sceneId))} />
            <span className="min-w-0 truncate"><strong>{filmShotLabel(shot)}</strong> · {shot.direction || shot.heading}</span>
          </label>
        ))}
        {!filter.matches.length && <p className="text-xs text-port-text-muted">No shots match this filter.</p>}
      </fieldset>
    </Drawer>
  );
}
