import { RemoveTrack } from '../videoEditor/VideoEditorWorkspace.jsx';
// Shots rail panel, split out of FilmWorkspace.jsx.

import { useEffect, useMemo, useRef, useState } from 'react';
import { formatCount, formatDurationSec, plural } from '../../lib/formatters.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { shotEffects } from '../../lib/musicVideoShotEffects.js';
import { Aperture, Box, Clapperboard, Film as FilmIcon, Loader2, Merge, Trash2, Zap } from '../icons';
import MediaImage from '../MediaImage.jsx';
import HouseRulesLine from '../media/HouseRulesLine.jsx';
import OverflowMenu from '../ui/OverflowMenu.jsx';
import ShotStepper from '../musicVideo/shot/ShotStepper';
import FilePickerButton from '../ui/FilePickerButton';
import { failedClipShots, failedStillShots } from './filmTakes.js';
import FilmClipsBatch from './FilmClipsBatch.jsx';
import FilmShotTests from './shotTest/FilmShotTests.jsx';
import FilmStillsBatch from './FilmStillsBatch.jsx';
import FilmChecklist from './checklist/FilmChecklist.jsx';
import { filmChecklist } from '../../lib/filmChecklist.js';
import { FILM_SHOT_STATUSES, filmShotMergeBlock, filmShotStatus, filmShotStatusLabel } from '../../lib/filmScript.js';

const time = formatDurationSec;
const FILM_EFFECT_OPTIONS = Object.freeze({ layered: false });
const NO_SHOTS = Object.freeze(new Set());
const NO_FAILED_STILLS = Object.freeze(new Map());
const NO_FAILED_CLIPS = Object.freeze(new Map());

// The shot tests and both batches, folded so the list comes first. It opens itself when a render starts or fails
// (or the queue cannot be read) and can be closed again; the children stay mounted either way.
function RenderShotsFold({ rendering, failed, unreadable, children }) {
  const active = rendering > 0;
  const trouble = failed > 0 || unreadable;
  const [open, setOpen] = useState(active || trouble);
  useEffect(() => { if (active) setOpen(true); }, [active]);
  useEffect(() => { if (trouble) setOpen(true); }, [trouble]);
  const queue = [
    active && `${formatCount(rendering)} rendering`,
    failed > 0 && `${formatCount(failed)} failed`,
    unreadable && 'queue unavailable',
  ].filter(Boolean).join(', ');
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="max-h-[60%] shrink-0 overflow-y-auto border-b border-port-border/60">
      <summary className="min-h-7 cursor-pointer px-2 py-1 text-xs font-medium pointer-coarse:min-h-11">
        Render shots{queue && <span className={`ml-2 font-normal ${trouble ? 'text-port-error' : 'text-port-text-muted'}`}>{queue}</span>}
      </summary>
      {children}
    </details>
  );
}

export function FilmShotsPanel({ plan, scenes, shot, position, select, keys = false, lines, subtitles = null, recording, setRecording, preview, read, blockedShots, posters, onEdit, onAdd = null, onMerge = null, onRemove = null, onOpenEditor, onStudy, rendering = NO_SHOTS, stills = null, clips = null, checklist = null }) {
  const [filter, setFilter] = useState('all');
  const current = useRef(null);
  useEffect(() => {
    const row = current.current;
    const list = row?.closest('ol');
    if (!list) return;
    const bounds = list.getBoundingClientRect();
    const item = row.getBoundingClientRect();
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
  }, [shot.sceneId, filter]);
  // Status counts saved takes only, so the filter, the chip and the library bar agree. Local auditions never count.
  const statuses = useMemo(() => new Map(scenes.map(item => [item.sceneId, filmShotStatus(item)])), [scenes]);
  const statusCount = id => scenes.filter(item => statuses.get(item.sceneId) === id).length;
  const failedStills = useMemo(() => failedStillShots(scenes, rendering, stills?.failed ?? NO_FAILED_STILLS), [scenes, rendering, stills?.failed]);
  const failedClips = useMemo(() => failedClipShots(scenes, clips?.rendering ?? NO_SHOTS, clips?.failed ?? NO_FAILED_CLIPS), [scenes, clips?.rendering, clips?.failed]);
  // `checklist` is `{ voiceStatus, cuts, shortfalls, revision, onOpenPanel }`; the failed renders are the ones the rail already shows.
  const checklistItems = useMemo(() => (checklist ? filmChecklist({ scenes }, {
    voiceStatus: checklist.voiceStatus, cuts: checklist.cuts, shortfalls: checklist.shortfalls, revision: checklist.revision,
    failed: { stills: failedStills, clips: failedClips },
  }) : null), [checklist, scenes, failedStills, failedClips]);
  const onChecklistAction = (action) => {
    if (action.editShot) {
      const target = scenes.find((item) => item.sceneId === action.editShot);
      if (target) select(target);
    } else if (action.anchor) checklist?.onOpenPanel?.(action.anchor);
  };
  const notedCount = scenes.filter(item => item.notes.length).length;
  const matches = scenes.filter(item => {
    const status = statuses.get(item.sceneId);
    if (filter === 'picture') return status !== 'none';
    if (filter === 'notes') return item.notes.length > 0;
    if (filter === 'voice') return item.narration.length || item.dialogue.length;
    return filter === 'all' || filter === status;
  });
  const removeBlock = shot.estimated ? 'This shot has no [[SHOT]] note. Remove its text in Script.' : scenes.length < 2 ? 'The film keeps at least one shot.' : null;
  const shotActions = [
    ...(onMerge ? [['previous', 'Merge with previous', 'Remove the previous shot and start this one where it started. Its takes become alternate takes here.'],
      ['next', 'Merge with next', 'Remove the next shot and run this one to its end. Its takes become alternate takes here.']].map(([side, label, hint]) => {
      const blocked = filmShotMergeBlock(scenes, shot.sceneId, side);
      return { id: `merge-${side}`, label, icon: Merge, disabled: Boolean(blocked), title: blocked || hint, onSelect: () => onMerge(shot.sceneId, side) };
    }) : []),
    ...(onRemove ? [{
      id: 'remove', label: 'Remove shot', icon: Trash2, tone: 'danger', disabled: Boolean(removeBlock),
      title: removeBlock || 'Delete this shot, its takes and its script text. Later shots move up. Undo brings it back.',
      onSelect: () => onRemove(shot.sceneId),
    }] : []),
  ];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 border-b border-port-border/60 px-2 py-0.5">
        <span className="text-[11px] tabular-nums text-port-text-muted">
          {plural(plan.sections.length, 'scene')} · {plural(scenes.length, 'shot')} · {time(plan.duration)}
        </span>
        <ShotStepper
          scenes={scenes}
          time={position.t}
          keys={keys}
          onSeek={(t) => {
            const next = scenes.findLast((scene) => scene.startSec <= t);
            if (next) select(next);
          }}
        />
        <select aria-label="Filter shots" className="min-h-7 min-w-0 flex-1 basis-24 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">All shots ({scenes.length})</option>
          <option value="picture">With picture ({scenes.length - statusCount('none')})</option>
          {FILM_SHOT_STATUSES.map(({ id, label }) => <option key={id} value={id}>{label} ({statusCount(id)})</option>)}
          <option value="voice">Voice</option>
          <option value="notes">With notes ({notedCount})</option>
        </select>
      </div>

      {scenes.some((scene) => scene.estimated) && (
        <p className="shrink-0 border-b border-port-warning/30 bg-port-warning/10 px-2 py-1 text-[11px] text-port-warning">
          Provisional 8s timing on unnoted scenes.
        </p>
      )}

      <div className="mx-2 my-0.5 flex flex-wrap items-center gap-1">
        <button type="button" className="port-studio-btn" onClick={() => onEdit(shot.sceneId)}>Edit shot</button>
        {onStudy && <button type="button" className="port-studio-btn" onClick={onStudy}>Scene Study</button>}
        {onAdd && (
          <button type="button" className="port-studio-btn" onClick={() => onAdd(shot.sceneId)} title="Insert a new 5s shot after this one and open it for editing">Add shot</button>
        )}
        {/* Behind one control, so the less frequent actions do not push the shot list down. */}
        <OverflowMenu label="More shot actions" items={shotActions} triggerClassName="port-studio-btn !px-1.5" />
      </div>
      <FilmChecklist items={checklistItems} onAction={onChecklistAction} />
      {(stills || clips) && (
        <RenderShotsFold
          rendering={rendering.size + (clips?.rendering?.size ?? 0)}
          failed={failedStills.size + failedClips.size}
          unreadable={Boolean(stills?.loadError || clips?.loadError)}
        >
          {clips && <FilmShotTests workId={clips.workId} revision={clips.revision} scenes={scenes} blocked={clips.blocked ? 'Save the script before testing a shot.' : null} />}
          {stills && <div className="px-2"><HouseRulesLine kind="film" projectId={stills.workId} revision={stills.revision?.contentHash} /></div>}
          {stills && <FilmStillsBatch {...stills} rendering={rendering} scenes={scenes} onOpenShot={select} practiceOffer={rendering.size > 0} />}
          {clips && <FilmClipsBatch {...clips} scenes={scenes} onOpenShot={select} practiceOffer={rendering.size === 0 && clips.rendering?.size > 0} />}
        </RenderShotsFold>
      )}
      <ol aria-label="Shot list" className="min-h-0 flex-1 divide-y divide-port-border/50 overflow-y-auto">
        {matches.map((item) => {
          const active = item.sceneId === shot.sceneId;
          const status = statuses.get(item.sceneId);
          const fxCount = shotEffects(item, FILM_EFFECT_OPTIONS).length;
          const hasOwnLook = item.filmLook != null;
          return (
            <li key={item.sceneId} className="flex min-w-0 items-center">
              <button
                type="button"
                ref={active ? current : null}
                onClick={() => select(item)}
                aria-current={active ? 'true' : undefined}
                className={`grid min-h-8 min-w-0 flex-1 grid-cols-[auto_auto_1fr_auto] items-center gap-2 px-2 py-1 text-left text-xs transition-colors pointer-coarse:min-h-11 ${
                  active ? 'bg-port-accent/15 text-port-text' : 'hover:bg-port-border/30 text-port-text'
                }`}
              >
                <span className="grid h-7 w-10 place-items-center overflow-hidden rounded bg-port-bg">
                  {posters.has(item.sceneId) ? <MediaImage thumbnail src={posters.get(item.sceneId)} loading="lazy" alt="" className="h-full w-full object-cover" /> : <Clapperboard size={14} aria-hidden="true" />}
                </span>
                <span className="font-mono text-[11px] tabular-nums text-port-accent">{time(item.startSec)}</span>
                <span className="min-w-0 truncate" title={`${item.sceneId} · ${item.direction || item.heading}`}>
                  <strong className="font-semibold">{item.sceneId}</strong> · {item.direction || item.heading}
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {rendering.has(item.sceneId) && (
                    <Loader2 size={11} className="animate-spin text-port-accent" title="Rendering a still" aria-label="Rendering a still" />
                  )}
                  {clips?.rendering.has(item.sceneId) && (
                    <Loader2 size={11} className="animate-spin text-port-accent" title="Rendering a clip" aria-label="Rendering a clip" />
                  )}
                  {failedStills.has(item.sceneId) && (
                    <span className="rounded bg-port-error/15 px-1 text-[10px] text-port-error" title={failedStills.get(item.sceneId).error || 'The still failed'}>
                      Still failed
                    </span>
                  )}
                  {failedClips.has(item.sceneId) && (
                    <span className="rounded bg-port-error/15 px-1 text-[10px] text-port-error" title={failedClips.get(item.sceneId).error || 'The clip failed'}>
                      Clip failed
                    </span>
                  )}
                  {item.notes.length > 0 && (
                    <span className="rounded bg-port-warning/15 px-1 text-[10px] text-port-warning" title={plural(item.notes.length, 'note')}>
                      {plural(item.notes.length, 'note')}
                    </span>
                  )}
                  {fxCount > 0 && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-port-accent/15 px-1 text-[10px] text-port-accent" title={`${plural(fxCount, 'effect')}`}>
                      <Zap size={9} aria-hidden="true" />{fxCount}
                    </span>
                  )}
                  {hasOwnLook && (
                    <Aperture size={10} className="text-port-accent" title="Custom shot film look" aria-hidden="true" />
                  )}
                  {blockedShots.has(item.sceneId) && (
                    <Box size={10} className="text-port-accent" title="Blocked in 3D" aria-label="Blocked in 3D" />
                  )}
                  <span className={`rounded px-1 text-[10px] ${status === 'none' ? 'bg-port-border/40 text-port-text-muted' : status.endsWith('approved') ? 'bg-port-success/15 text-port-success' : 'bg-port-accent/15 text-port-accent'}`}>
                    {filmShotStatusLabel(status)}
                  </span>
                </span>
              </button>
              <button type="button" className="port-studio-btn mr-1 shrink-0" onClick={() => onOpenEditor(item)}
                title="Open shot editor" aria-label={`Review takes for shot ${item.number}`}>
                <FilmIcon size={13} aria-hidden="true" />{plural(item.takes.length, 'take')}
              </button>
            </li>
          );
        })}
        {!matches.length && <li className="p-2 text-xs text-port-text-muted">No shots match this filter.</li>}
      </ol>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-port-border/60 p-1.5">
        {lines && (
          <button type="button" className="port-studio-btn" onClick={() => downloadBlob(lines, 'Read-through.txt', 'text/plain')}>
            Voice cues
          </button>
        )}
        {subtitles && (
          <button type="button" className="port-studio-btn" disabled={Boolean(subtitles.blocked)} title={subtitles.blocked || undefined}
            onClick={() => downloadBlob(subtitles.text, 'Subtitles.srt', 'application/x-subrip')}>
            Subtitles (.srt)
          </button>
        )}
        <FilePickerButton
          className="port-studio-btn"
          accept="audio/*"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            preview(0);
            setRecording(file);
          }}
        >
          Try narration
        </FilePickerButton>
        {recording && (
          <RemoveTrack key={recording.name} name={recording.name} onRemove={() => { preview(read().t); setRecording(null); }} />
        )}
      </div>
    </div>
  );
}

