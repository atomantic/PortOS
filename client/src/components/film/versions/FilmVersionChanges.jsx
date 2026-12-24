// The Film header's "2 shots changed since <parent>" popover (#25769): old and new pictures, Play changes and Compare.
import { useState } from 'react';
import MediaImage from '../../MediaImage.jsx';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { getFilmVersionChanges } from '../../../services/apiWritersRoom';
import { CHANGE_LABELS, changeSummary } from './filmVersionText.js';

const EVENTS = ['writers-room:work-changed'];

function Thumb({ take, label }) {
  const frame = 'h-12 w-20 shrink-0 rounded bg-black object-contain';
  if (!take) return <span className={`${frame} flex items-center justify-center text-[10px] text-port-text-muted`}>None</span>;
  return take.video
    ? <video className={frame} src={`${take.src}#t=0.1`} muted playsInline preload="metadata" aria-label={label}><track kind="captions" /></video>
    : <MediaImage thumbnail className={frame} src={take.src} loading="lazy" alt={label} />;
}

export default function FilmVersionChanges({ workId, draftId, drafts, onPlay, onCompare }) {
  const [open, setOpen] = useState(false);
  const { data } = useSocketResource(
    ({ signal }) => getFilmVersionChanges(workId, draftId, { signal, silent: true }),
    { events: EVENTS, resourceKey: `${workId}:${draftId}`, matchesEvent: (event) => event?.workId === workId },
  );
  if (!data?.since || data.draftId !== draftId || (!data.shots.length && !data.soundtrack && !data.look)) return null;
  const since = drafts.find((item) => item.id === data.since)?.label ?? 'its parent';
  const playable = data.shots.filter((shot) => shot.to !== null).map((shot) => shot.shotId);
  return (
    <div className="relative">
      <button type="button" className="port-studio-btn" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {changeSummary({ ...data, changed: data.shots.length })} since {since}
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 w-80 max-w-[calc(100vw-1rem)] space-y-2 rounded border border-port-border bg-port-card p-3 text-xs shadow-lg">
          <button type="button" className="port-btn port-btn-secondary" disabled={!playable.length}
            onClick={() => { setOpen(false); onPlay(playable); }}>Play changes</button>
          <ul aria-label="Changed shots" className="max-h-80 space-y-2 overflow-y-auto">
            {data.shots.map((shot) => (
              <li key={shot.shotId} className="space-y-1 border-t border-port-border pt-2">
                <p className="break-words">
                  <span className="font-medium">{shot.to === null ? shot.shotId : `Shot ${shot.to} · ${shot.shotId}`}</span>
                  {shot.from !== null && shot.from !== shot.to && <span className="text-port-text-muted"> (was shot {shot.from})</span>}
                  <span className="block text-port-text-muted">{shot.changes.map((change) => CHANGE_LABELS[change]).join(', ')}</span>
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {!shot.changes.includes('added') && <Thumb take={shot.before} label={`Shot ${shot.shotId} before`} />}
                  <span aria-hidden="true">→</span>
                  {shot.to !== null && <Thumb take={shot.after} label={`Shot ${shot.shotId} now`} />}
                  {shot.before && shot.after && shot.before.filename !== shot.after.filename && (
                    <button type="button" className="port-studio-btn" aria-label={`Compare takes of shot ${shot.shotId}`}
                      onClick={() => { setOpen(false); onCompare(shot); }}>Compare</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
