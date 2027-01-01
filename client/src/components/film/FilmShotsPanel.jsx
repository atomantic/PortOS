import { filmShotLabel } from './filmShotLabel.js';
import { RemoveTrack } from '../videoEditor/VideoEditorWorkspace.jsx';
// Shots rail panel, split out of FilmWorkspace.jsx.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatCount, formatDurationSec, plural } from '../../lib/formatters.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import useContainerWidth from '../../hooks/useContainerWidth';
import { shotEffectCount } from '../../lib/musicVideoShotEffects.js';
import { Aperture, Box, Clapperboard, Film as FilmIcon, Loader2, Zap } from '../icons';
import MediaImage from '../MediaImage.jsx';
import { videoFramePosterFallbackSrc } from '../../lib/imageThumbnailSrc.js';
import HouseRulesLine from '../media/HouseRulesLine.jsx';
import ShotStepper, { ON_START_SEC, RESTART_SEC } from '../musicVideo/shot/ShotStepper';
import FilePickerButton from '../ui/FilePickerButton';
import OverflowMenu from '../ui/OverflowMenu.jsx';
import { failedClipShots, failedStillShots } from './filmTakes.js';
import FilmClipsBatch from './FilmClipsBatch.jsx';
import FilmShotTests from './shotTest/FilmShotTests.jsx';
import FilmStillsBatch from './FilmStillsBatch.jsx';
import FilmStartCheck from './FilmStartCheck.jsx';
import { filmShotActions } from './filmShotActions.js';
import FilmChecklist from './checklist/FilmChecklist.jsx';
import { filmChecklist } from '../../lib/filmChecklist.js';
import { FILM_SHOT_STATUSES, filmShotStatus, filmShotStatusLabel } from '../../lib/filmScript.js';

const time = formatDurationSec;
// 17rem: below this "Scene Study" moves into the "…" menu so the button row does not wrap.
const NARROW_PANEL_PX = 272;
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

// The empty box stands in for no picture and for a file that does not load, such as a clip with no thumbnail.
function ShotRowPicture({ src }) {
  const [failed, setFailed] = useState(null);
  if (!src || failed === src) return <Clapperboard size={14} aria-hidden="true" />;
  return <MediaImage thumbnail src={src} fallbackSrc={videoFramePosterFallbackSrc(src)}
    onError={() => setFailed(src)} loading="lazy" alt="" className="h-full w-full object-cover" />;
}

function coarseStepperState(props) {
  const t = props.position?.t ?? 0;
  const startSec = props.shot?.startSec ?? 0;
  return {
    atStart: props.atStart ?? (t <= ON_START_SEC),
    canRestart: props.canRestart ?? (t - startSec > RESTART_SEC),
  };
}

function areFilmShotsPanelPropsEqual(prev, next) {
  const prevStep = coarseStepperState(prev);
  const nextStep = coarseStepperState(next);
  if (prevStep.atStart !== nextStep.atStart || prevStep.canRestart !== nextStep.canRestart) return false;
  const keys = Object.keys(next);
  if (keys.length !== Object.keys(prev).length) return false;
  for (const key of keys) {
    if (key === 'position' || key === 'atStart' || key === 'canRestart') continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

function FilmShotsPanelInner({ plan, scenes, shot, position = null, atStart = null, canRestart = null, select, keys = false, lines, subtitles = null, recording, setRecording, preview, read, blockedShots, posters, onEdit, onAdd = null, onAddCredits = null, onMerge = null, onRemove = null, textEffect = null, onText = null, onOpenEditor, onOpenEffects = null, onStudy, rendering = NO_SHOTS, stills = null, clips = null, checklist = null, startCheck = null }) {
  const [filter, setFilter] = useState('all');
  const current = useRef(null);
  const renderScenes = useMemo(() => scenes.filter(item => !item.creditsCard), [scenes]);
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
  const { statuses, statusCounts, effectCounts, withEffects, notedCount, hasEstimated } = useMemo(() => {
    const nextStatuses = new Map();
    const nextStatusCounts = new Map();
    const nextEffectCounts = new Map();
    let nextWithEffects = 0;
    let nextNotedCount = 0;
    let nextHasEstimated = false;
    for (const item of scenes) {
      const status = filmShotStatus(item);
      nextStatuses.set(item.sceneId, status);
      nextStatusCounts.set(status, (nextStatusCounts.get(status) ?? 0) + 1);
      const fx = shotEffectCount(item);
      nextEffectCounts.set(item.sceneId, fx);
      if (fx > 0) nextWithEffects += 1;
      if (item.notes.length > 0) nextNotedCount += 1;
      if (item.estimated) nextHasEstimated = true;
    }
    return {
      statuses: nextStatuses,
      statusCounts: nextStatusCounts,
      effectCounts: nextEffectCounts,
      withEffects: nextWithEffects,
      notedCount: nextNotedCount,
      hasEstimated: nextHasEstimated,
    };
  }, [scenes]);
  const statusCount = (id) => statusCounts.get(id) ?? 0;
  const failedStills = useMemo(() => failedStillShots(scenes, rendering, stills?.failed ?? NO_FAILED_STILLS), [scenes, rendering, stills?.failed]);
  const failedClips = useMemo(() => failedClipShots(scenes, clips?.rendering ?? NO_SHOTS, clips?.failed ?? NO_FAILED_CLIPS), [scenes, clips?.rendering, clips?.failed]);
  const hasChecklist = Boolean(checklist);
  const checklistVoiceStatus = checklist?.voiceStatus;
  const checklistCuts = checklist?.cuts;
  const checklistShortfalls = checklist?.shortfalls;
  const checklistRevision = checklist?.revision;
  // `checklist` is `{ voiceStatus, cuts, shortfalls, revision, onOpenPanel }`; the failed renders are the ones the rail already shows.
  const checklistItems = useMemo(() => (hasChecklist ? filmChecklist({ scenes }, {
    voiceStatus: checklistVoiceStatus, cuts: checklistCuts, shortfalls: checklistShortfalls, revision: checklistRevision,
    failed: { stills: failedStills, clips: failedClips },
  }) : null), [hasChecklist, checklistVoiceStatus, checklistCuts, checklistShortfalls, checklistRevision, scenes, failedStills, failedClips]);
  const onChecklistAction = (action) => {
    if (action.editShot) {
      const target = scenes.find((item) => item.sceneId === action.editShot);
      if (target) select(target);
    } else if (action.anchor) checklist?.onOpenPanel?.(action.anchor);
  };
  const matches = useMemo(() => (filter === 'all' ? scenes : scenes.filter(item => {
    const status = statuses.get(item.sceneId);
    if (filter === 'picture') return status !== 'none';
    if (filter === 'effects') return effectCounts.get(item.sceneId) > 0;
    if (filter === 'notes') return item.notes.length > 0;
    if (filter === 'voice') return item.narration.length || item.dialogue.length;
    return filter === status;
  })), [scenes, filter, statuses, effectCounts]);
  const onStepperSeek = useCallback((t) => {
    const next = scenes.findLast((scene) => scene.startSec <= t);
    if (next) select(next);
  }, [scenes, select]);
  const stepperState = coarseStepperState({ position, shot, atStart, canRestart });
  const [panelRef, panelWidth] = useContainerWidth();
  const studyInMenu = panelWidth > 0 && panelWidth < NARROW_PANEL_PX;
  const shotActions = [
    onStudy && studyInMenu && { id: 'scene-study', label: 'Scene Study', icon: Aperture, onSelect: onStudy },
    onAddCredits && {
      id: 'add-credits',
      label: 'Add credits card',
      icon: Clapperboard,
      title: 'Append a timed credits card shot to this film.',
      onSelect: onAddCredits,
    },
    ...filmShotActions({ scenes, shot, onMerge, onRemove, textEffect, onText }),
  ].filter(Boolean);
  return (
    <div ref={panelRef} className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 border-b border-port-border/60 px-2 py-0.5">
        <span className="text-[11px] tabular-nums text-port-text-muted">
          {plural(plan.sections.length, 'scene')} · {plural(scenes.length, 'shot')} · {time(plan.duration)}
        </span>
        {/* One group, so the count alone takes the first line of a narrow panel at any font width. */}
        <div className="flex min-w-0 flex-auto flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <ShotStepper
            scenes={scenes}
            activeShotId={shot.sceneId}
            atStart={stepperState.atStart}
            canRestart={stepperState.canRestart}
            keys={keys}
            onSeek={onStepperSeek}
          />
          <select aria-label="Filter shots" className="min-h-7 min-w-0 flex-1 basis-24 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11" value={filter} onChange={event => setFilter(event.target.value)}>
            <option value="all">All shots ({scenes.length})</option>
            <option value="picture">With picture ({scenes.length - statusCount('none')})</option>
            {FILM_SHOT_STATUSES.map(({ id, label }) => <option key={id} value={id}>{label} ({statusCount(id)})</option>)}
            <option value="voice">Voice</option>
            <option value="effects">With active effects ({withEffects})</option>
            <option value="notes">With notes ({notedCount})</option>
          </select>
        </div>
      </div>

      {hasEstimated && (
        <p className="shrink-0 border-b border-port-warning/30 bg-port-warning/10 px-2 py-1 text-[11px] text-port-warning">
          Provisional 8s timing on unnoted scenes.
        </p>
      )}

      <div className="mx-2 my-0.5 flex flex-wrap items-center gap-1.5">
        {shot.creditsCard && onAddCredits
          ? <button type="button" className="port-studio-btn" onClick={() => onOpenEditor(shot)}>Edit credits</button>
          : <button type="button" className="port-studio-btn" onClick={() => onEdit(shot.sceneId)}>Edit shot</button>}
        {onStudy && !studyInMenu && <button type="button" className="port-studio-btn" onClick={onStudy}>Scene Study</button>}
        {onAdd && (
          <button type="button" className="port-studio-btn" onClick={() => onAdd(shot.sceneId)} aria-label="Add shot" title="Insert a new 5s shot after this one and open it for editing">Add</button>
        )}
        <OverflowMenu label="More shot actions" width={200} triggerClassName="port-studio-btn" items={shotActions} />
      </div>
      <FilmChecklist items={checklistItems} onAction={onChecklistAction} />
      {(stills || clips || startCheck) && (
        <RenderShotsFold
          rendering={rendering.size + (clips?.rendering?.size ?? 0)}
          failed={failedStills.size + failedClips.size}
          unreadable={Boolean(stills?.loadError || clips?.loadError)}
        >
          {startCheck && <FilmStartCheck {...startCheck} scenes={renderScenes} onOpenShot={select} />}
          {clips && <FilmShotTests workId={clips.workId} revision={clips.revision} scenes={renderScenes} blocked={clips.blocked ? 'Save the script before testing a shot.' : null} />}
          {stills && <div className="px-2"><HouseRulesLine kind="film" projectId={stills.workId} revision={stills.revision?.contentHash} /></div>}
          {stills && <FilmStillsBatch {...stills} rendering={rendering} scenes={renderScenes} onOpenShot={select} practiceOffer={rendering.size > 0} />}
          {clips && <FilmClipsBatch {...clips} scenes={renderScenes} onOpenShot={select} practiceOffer={rendering.size === 0 && clips.rendering?.size > 0} />}
        </RenderShotsFold>
      )}
      <ol aria-label="Shot list" className="@container min-h-0 flex-1 divide-y divide-port-border/50 overflow-y-auto">
        {matches.map((item) => {
          const active = item.sceneId === shot.sceneId;
          const status = statuses.get(item.sceneId);
          const fxCount = effectCounts.get(item.sceneId);
          const hasOwnLook = item.filmLook != null;
          const poster = posters.get(item.sceneId);
          return (
            <li key={item.sceneId} className="flex min-w-0 items-center">
              <button
                type="button"
                ref={active ? current : null}
                onClick={() => select(item)}
                aria-current={active ? 'true' : undefined}
                className={`grid min-h-8 min-w-0 flex-1 grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 px-2 py-1 @max-[26rem]:gap-x-1.5 @max-[26rem]:px-1.5 @[26rem]:grid-cols-[auto_auto_1fr_auto] text-left text-xs transition-colors pointer-coarse:min-h-11 ${
                  active ? 'bg-port-accent/15 text-port-text' : 'hover:bg-port-border/30 text-port-text'
                }`}
              >
                <span className="row-span-2 grid h-7 w-10 place-items-center @[26rem]:row-span-1 overflow-hidden rounded bg-port-bg">
                  <ShotRowPicture key={poster} src={poster} />
                </span>
                <span className="font-mono text-[11px] tabular-nums text-port-accent">{time(item.startSec)}</span>
                <span className="col-span-2 col-start-2 row-start-2 min-w-0 truncate @[26rem]:col-span-1 @[26rem]:col-start-3 @[26rem]:row-start-1" title={`${item.sceneId} · ${item.direction || item.heading}`}>
                  <strong className="font-semibold">{filmShotLabel(item)}</strong> · {item.direction || item.heading}
                </span>
                <span className="col-start-3 row-start-1 flex min-w-0 flex-wrap items-center justify-end gap-1 @[26rem]:col-start-4 @[26rem]:shrink-0 @[26rem]:flex-nowrap">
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
              {onOpenEffects && (
                <button type="button" className="port-studio-btn mr-1 shrink-0 @max-[26rem]:gap-1 @max-[26rem]:px-1.5" onClick={() => onOpenEffects(item)}
                  title={`Edit shot effects · ${plural(fxCount, 'effect')}`} aria-label={`Edit effects for shot ${item.number}`}>
                  <Zap size={13} aria-hidden="true" className={fxCount ? 'text-port-accent' : undefined} />
                  <span className="hidden @[20rem]:inline">Effects</span>
                  {fxCount > 0 && <span className="tabular-nums">{formatCount(fxCount)}</span>}
                </button>
              )}
              <button type="button" className="port-studio-btn mr-1 shrink-0 @max-[26rem]:gap-1 @max-[26rem]:px-1.5" onClick={() => onOpenEditor(item)}
                title={`Open shot editor · ${plural(item.takes.length, 'take')}`} aria-label={`Review takes for shot ${item.number}`}>
                <FilmIcon size={13} aria-hidden="true" />
                <span className="@[26rem]:hidden">{formatCount(item.takes.length)}</span>
                <span className="hidden @[26rem]:inline">{plural(item.takes.length, 'take')}</span>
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

export const FilmShotsPanel = memo(FilmShotsPanelInner, areFilmShotsPanelPropsEqual);

