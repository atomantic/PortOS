// Slide-over Film Shot Studio drawer unifying visual take picking, live cut-window offset scrubbing, timing/speed/reverse, and comparison.

import { useCallback, useEffect, useRef, useState } from 'react';
import { formatCount, formatDurationSec, formatTimecode } from '../../lib/formatters.js';
import { focusGroup, passPointerFocusProps } from '../../lib/a11yKeyboard.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import useKeyCapture from '../../hooks/useKeyCapture.js';
import Drawer from '../Drawer.jsx';
import FilePickerButton from '../ui/FilePickerButton.jsx';
import ShotStepper from '../musicVideo/shot/ShotStepper.jsx';
import { ShotEffectFields } from '../musicVideo/shot/ShotTimelineEffects.jsx';
import { shotEffectLabel, shotEffects } from '../../lib/musicVideoShotEffects.js';
import { ChevronDown, Zap } from '../icons';
import FilmUndoButtons from './undo/FilmUndoButtons.jsx';
import MediaImage from '../MediaImage.jsx';
import { pictureCropStyle, shotProgress } from '../../lib/videoFrame.js';
import FilmShotFraming from './stage/FilmShotFraming.jsx';
import { frameRatio, isMovingCrop } from '../../../../server/lib/film/filmFrame.js';
import { filmDefaultTake } from '../../lib/filmScript.js';
import MediaComparePane from '../media/MediaComparePane.jsx';
import { useFilmTakeReasons } from './FilmTakeReasons.jsx';
import FilmSaveError from './FilmSaveError.jsx';
import FilmTakeShortfall from './FilmTakeShortfall.jsx';
import RejectUnused from '../shotStudio/RejectUnused.jsx';
import FilmStillCheck from './FilmStillCheck.jsx';
import FilmStillRefine from './FilmStillRefine.jsx';
import FilmStillTreatment from './FilmStillTreatment.jsx';
import { filmFrameRoles, takeRoles } from './FilmFrameRole.jsx';
import ClipTravelBadge from '../media/ClipTravelBadge.jsx';
import TakeRepairPanel from '../media/TakeRepairPanel.jsx';
import useTakeRepairPin from '../../hooks/useTakeRepairPin.js';
import { resolveTakeRepairPin, takeRepairNeighbors } from '../../../../server/lib/film/takeRepair/takeRepairPin.js';
import ShotContinuityLedger from '../continuity/ShotContinuityLedger.jsx';
import { FilmCompareCutStatus, FilmCompareTransport, FilmCompareVideo, useFilmCompareClock } from './compare/FilmCompareTransport.jsx';
import ShotTakeBin from '../shotStudio/ShotTakeBin.jsx';
import ShotClipTimingBar from '../shotStudio/ShotClipTimingBar.jsx';
import ShotLengthControl from '../shotStudio/ShotLengthControl.jsx';
import ShotPreviewPlayer from '../shotStudio/ShotPreviewPlayer.jsx';
import FilmStoryboardPicks from './FilmStoryboardPicks.jsx';
import FilmGalleryPick from './links/FilmGalleryPick.jsx';
import { ShotNotes, ShotRenderTools, TakeTravel } from './FilmShotPrompt.jsx';
import { canReturnToCut } from './filmTakes.js';
import { FILM_EFFECT_OPTIONS } from './filmEffectOptions.js';
import FilmTakeActionBar from './FilmTakeActionBar.jsx';
import { CaptionedVideo } from '../media/CaptionedMedia.jsx';
import ScreenTravelSelect from '../media/ScreenTravelSelect.jsx';

function ComparePicture({ take, thumbnail = false, onDuration = null, playback = null }) {
  const url = useFileObjectUrl(take.file);
  const src = take.src || url;
  const [failed, setFailed] = useState(null);
  if (!src) return null;
  if (failed === src) return <span role="status" className="text-xs text-port-warning">Media unavailable</span>;
  const framing = playback?.sourceTime == null ? playback?.shot : null;
  const props = {
    src,
    style: framing ? pictureCropStyle(framing.crop, framing.mirror, shotProgress(framing, playback.clock.time)) : undefined,
    className: 'h-full w-full object-contain',
    onError: () => setFailed(src),
  };
  if (!take.video && thumbnail) return <MediaImage thumbnail {...props} loading="lazy" alt="" />;
  if (!take.video) return (
    <>
      <img {...props} loading="eager" alt={take.name} />
      {playback && playback.sourceTime == null && <FilmCompareCutStatus shot={playback.shot} clock={playback.clock} />}
    </>
  );
  if (playback) return <FilmCompareVideo key={src} {...props} {...playback} aria-label={take.name} onDuration={onDuration} />;
  return (
    <CaptionedVideo
      {...props}
      captionSrc={thumbnail ? undefined : (take.captionSrc || undefined)}
      cues={thumbnail ? undefined : (Array.isArray(take.captionCues) ? take.captionCues : undefined)}
      controls={!thumbnail}
      muted={thumbnail}
      playsInline
      preload="metadata"
      onLoadedMetadata={onDuration ? (event) => onDuration(src, event.currentTarget.duration) : undefined}
      aria-hidden={thumbnail}
      aria-label={thumbnail ? undefined : take.name}
    />
  );
}

const keyOf = item => item.file || item.src;
const matchesGroup = (item, group) => group === 'all' || Boolean(item.video) === (group === 'clip');

// A saved take as a repair pin's media. Film takes record no request, so every request field stays unknown.
const repairTake = (take, version) => (take && !take.file && take.filename
  ? { kind: take.video ? 'clip' : 'still', id: take.filename, label: take.name, request: {}, version } : null);

function TakeChoice({ take, current, busy, onChoose }) {
  if (!take?.file && !canReturnToCut(take, current)) return null;
  return (
    <button type="button" className="port-studio-btn" disabled={busy} onClick={() => onChoose(take)}>{take?.file ? 'Try on stage' : 'Use in cut'}</button>
  );
}

function ComparisonPane({ side, take, other, choices, onPick, frameAspect, shortfalls, travel, actions, onChoose, onDuration, playback }) {
  return (
    <MediaComparePane ariaLabel={`${side} take`} ratio={frameRatio(frameAspect)} stageClassName="grid w-full min-w-0 grid-cols-1 grid-rows-1 place-items-center rounded-lg"
      stageStyle={{ maxWidth: `${(playback.clock.handles ? 32 : 60) * frameRatio(frameAspect)}dvh` }}
      actionsClassName="w-full"
      header={(
        <label className="mb-2 flex items-center gap-2 text-xs" htmlFor={`film-compare-${side.toLowerCase()}`}>
          {side} take
          <select id={`film-compare-${side.toLowerCase()}`} className="min-w-0 flex-1 rounded border border-port-border bg-port-bg p-1 text-sm"
            value={choices.indexOf(take)} onChange={event => onPick(choices[Number(event.target.value)])}>
            {choices.map((item, index) => (
              <option key={index} value={index} disabled={item === other}>{item.name} · {item.video ? 'Clip' : 'Frame'}</option>
            ))}
          </select>
        </label>
      )}
      notes={take.filename && (
        <>
          <FilmTakeShortfall shortfall={shortfalls?.get(take.filename)} />
          <ClipTravelBadge advice={travel?.get(take.filename)} />
        </>
      )}
      actions={take.previous ? null : (
        <FilmTakeActionBar
          take={take}
          {...actions}
          primaryAction={<TakeChoice take={take} current={actions.current} busy={actions.busy} onChoose={onChoose} />}
          menuLabel={`More actions for ${side.toLowerCase()} take`}
        />
      )}>
      <ComparePicture take={take} onDuration={onDuration} playback={playback} />
    </MediaComparePane>
  );
}

function FilmRepairPanel({ repair, shot, scenes, pair, owner, durations, onSeek, seekLimits }) {
  const pinnedId = repair.pin?.media.id;
  const candidateTake = pair.find((take) => repairTake(take) && take.filename !== pinnedId) ?? null;
  const pinnedTake = shot.takes.find((take) => take.filename === pinnedId);
  const { previous, next } = takeRepairNeighbors(scenes, shot.sceneId);
  return (
    <TakeRepairPanel repair={repair} candidate={repairTake(candidateTake, owner.version)} proposed={owner.proposed}
      mediaStatus={resolveTakeRepairPin(repair.pin, shot.takes, (take) => take.filename).status}
      baselineSec={pinnedTake ? durations[pinnedTake.src] ?? null : null} candidateSec={candidateTake ? durations[candidateTake.src] ?? null : null}
      onSeek={onSeek} seekLimits={seekLimits} neighbors={{ previous: previous?.sceneId ?? null, next: next?.sceneId ?? null }} />
  );
}

function FilmAdjacentCuts({ previous, next, clock, finishing, frameAspect, sound }) {
  return (
    <section aria-label="Adjacent cuts" className="grid min-w-0 gap-2 @lg:grid-cols-2">
      {[['Previous cut', previous], ['Next cut', next]].map(([label, neighbor]) => {
        const take = filmDefaultTake(neighbor);
        return take?.video ? (
          <MediaComparePane key={label} ariaLabel={label} title={`${label} · ${neighbor.sceneId}`} ratio={frameRatio(frameAspect)}
            stageStyle={{ maxWidth: `${18 * frameRatio(frameAspect)}dvh` }}>
            <ComparePicture take={take} playback={{ shot: neighbor, settings: finishing[neighbor.sceneId], clock, muted: sound === 'off' }} />
          </MediaComparePane>
        ) : <p key={label} className="text-xs text-port-text-muted">{label}: {neighbor ? `${neighbor.sceneId} · no default clip` : 'sequence boundary'}</p>;
      })}
    </section>
  );
}

function FilmComparison({ shot, scenes, left, right, choices, shortfalls, travel, onPickLeft, onPickRight, frameAspect, actions, onChoose, finishingShots, repair, repairOwner, playRef }) {
  const [durations, setDurations] = useState({});
  const { previous, next } = takeRepairNeighbors(scenes, shot.sceneId);
  const clock = useFilmCompareClock(shot, previous, next);
  if (playRef) playRef.current = clock.toggle;
  const [sound, setSound] = useState('off');
  const settings = finishingShots[shot.sceneId];
  const clipStart = settings?.clipStartSec ?? 0;
  const clipEnd = clipStart + shot.endSec - shot.startSec;
  const onDuration = (src, sec) => setDurations(current => current[src] === sec ? current : { ...current, [src]: sec });
  return (
    <div className="space-y-2">
      <FilmCompareTransport clock={clock} sound={sound} onSound={setSound} />
      {clock.sourceTime !== null && <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
        Inspecting source time {formatTimecode(clock.sourceTime)} outside the edited cut.
        <button type="button" className="port-btn port-btn-secondary" onClick={() => clock.seek(clock.time)}>Return to cut</button>
      </div>}
      {clock.handles > 0 && <FilmAdjacentCuts previous={previous} next={next} clock={clock} finishing={finishingShots}
        frameAspect={frameAspect} sound={sound} />}
      <div className="grid min-w-0 gap-3 @lg:grid-cols-2">
        <ComparisonPane side="Left" take={left} other={right} choices={choices} onPick={onPickLeft}
          frameAspect={frameAspect} shortfalls={shortfalls} travel={travel} actions={actions} onChoose={onChoose} onDuration={onDuration} playback={{ shot, settings, clock, sourceTime: clock.sourceTime, muted: sound !== 'Left' }} />
        <ComparisonPane side="Right" take={right} other={left} choices={choices} onPick={onPickRight}
          frameAspect={frameAspect} shortfalls={shortfalls} travel={travel} actions={actions} onChoose={onChoose} onDuration={onDuration} playback={{ shot, settings, clock, sourceTime: clock.sourceTime, muted: sound !== 'Right' }} />
      </div>
      {repairOwner && (
        <FilmRepairPanel repair={repair} shot={shot} scenes={scenes} pair={[right, left]} owner={repairOwner}
          durations={durations} seekLimits={{ start: clipStart, end: clipEnd }}
          onSeek={sec => {
            const at = shot.startSec + sec - clipStart;
            if (sec < clipStart || sec >= clipEnd) clock.inspectSource(Math.max(shot.startSec, Math.min(shot.endSec - 0.001, at)), sec);
            else clock.seek(at);
          }} />
      )}
      <p className="text-xs text-port-text-muted">{shot.direction || shot.heading}</p>
      <p className="whitespace-pre-line text-sm">{shot.action}</p>
    </div>
  );
}

// `continuity` is `{ workId, draftId, stable }` for a film whose active draft is saved; null hides the ledger.
function continuityBlock({ stable }, dirty) {
  if (!stable) return 'Name this shot first to bind continuity to it.';
  return dirty ? 'Save the script to bind continuity: bindings follow the saved script.' : '';
}

function ShotEffects({ beatTrack, shot, isLast, onChange, onPreviewGlitches, open, onToggle }) {
  const { start, mid, end } = shotEffects(shot);
  const labels = [...start, ...mid, ...end].map(shotEffectLabel);
  const summary = labels.length ? labels.join(' · ') : 'Transitions & in-shot effects';
  return (
    <section className="min-w-0 space-y-2 rounded-lg border border-port-border p-2.5">
      <button type="button" className="flex min-h-7 w-full items-center gap-2 text-left text-sm font-medium pointer-coarse:min-h-11"
        onClick={onToggle} aria-expanded={open}>
        <Zap size={14} aria-hidden="true" className="shrink-0 text-port-accent" />
        <span className="shrink-0">Shot effects</span>
        {labels.length > 0 && <span className="rounded bg-port-accent/10 px-1.5 text-xs text-port-accent">{formatCount(labels.length)}</span>}
        {!open && <span className="truncate text-xs font-normal text-port-text-muted" title={summary}>{summary}</span>}
        <ChevronDown size={14} aria-hidden="true" className={`ml-auto shrink-0 ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="space-y-2 @max-3xl:max-h-[42dvh] @max-3xl:overflow-y-auto">
          <p className="text-xs text-port-text-muted">Effects save automatically for all takes. Preview in-shot effects in the cut window.</p>
          <ShotEffectFields scene={shot} isLast={isLast} onChange={onChange} options={{ ...FILM_EFFECT_OPTIONS, beatTrack }} onPreviewGlitches={onPreviewGlitches}
            cutHint={shot.cutEffect?.enabled && shot.cutEffect.style === 'beat-toggle' ? 'Beat toggles play on Stage only.' : 'Preview on Stage'} />
        </div>
      )}
    </section>
  );
}

export default function FilmShotEditor({
  workId = null, beatTrack, shot, scenes, choices, shortfalls, takeModels, travel = null, onSelect, onClose, onChoose, onKeep, onReview, onRemove, onDelete = null, onRefine = null, onTryFiles, onEditScript, onOpenText = null, onSave, dirty, autosaving = false, lastEdit = null, nextEdit = null, busy, frameAspect,
  continuity = null, shotLength = null, effectsOpen = false, onToggleEffects, projectFit, frameHeight,
  cutAudio = null, clipMuted = false,
  finishingSaving = false, finishingError = null, onRetryFinishing,
  repairOwner = null, finishingShots = {},
  onPatchFinishing = null, onPreviewFinishing = null, onSettleFinishing = null, onApplySettings = null,
  onTrimTake = null, onStartFrame = null, onEndFrame = null, onNote = null, onRejectUnused = null, onStoryboardTake = null, moodBoardId = null, startFromPrevious = null,
  posterFile = '', onSetPoster = null, onGenerate = null, generateBlocked = false, promptContext = null,
  onAddNote = null, onDoneNote = null, inlineRender = null, versionCompare = null, editStill = null,
  onPromoteShot = null, onOpenScript = null,
}) {
  // Choices about takes save themselves; this is anything else, or a save that failed.
  const unsaved = dirty && !autosaving;
  const [group, setGroup] = useState('all');
  // A version comparison opens with the old take on the left and the new one on the right.
  const [candidate, setCandidate] = useState(() => {
    if (versionCompare) return versionCompare.before.src;
    const still = editStill && choices.find(item => !item.file && item.filename === editStill);
    return still ? keyOf(still) : null;
  });
  const [compare, setCompare] = useState(Boolean(versionCompare));
  const [otherCandidate, setOtherCandidate] = useState(() => (versionCompare ? versionCompare.after.src : null));
  const [clipDurations, setClipDurations] = useState({});
  const [playheadSec, setPlayheadSec] = useState(null);
  const [scrubStartSec, setScrubStartSec] = useState(null);
  const [glitchDraft, setGlitchDraft] = useState(null);
  const previewGlitches = useCallback((glitches, index) => setGlitchDraft(glitches ? { glitches, index } : null), []);
  const playerVideoRef = useRef(null);
  // The play/pause toggle of whichever surface is mounted: the preview player, or the comparison's film clock.
  const playRef = useRef(null);
  const groupRef = useRef(null);
  // The player area takes the first focus. Focus on the stepper's Jump to start would make Space press it (#27393).
  useEffect(() => { focusGroup(groupRef.current); }, []);

  // The old version's take stays comparable after its TAKE note is gone; it has no actions of its own.
  const previousTake = versionCompare && !choices.some(item => item.src === versionCompare.before.src)
    ? { ...versionCompare.before, name: 'Previous version', previous: true } : null;
  const compareChoices = previousTake ? [...choices, previousTake] : choices;
  const visible = (compare ? compareChoices : choices).filter(item => matchesGroup(item, group));
  const preview = visible.find(item => keyOf(item) === candidate) ?? visible[0];
  const current = filmDefaultTake(shot);
  const comparing = compare && compareChoices.length >= 2;
  const left = preview ?? choices[0];
  const nextChoice = compareChoices[compareChoices.indexOf(left) + 1] ?? compareChoices[0];
  const right = compareChoices.find(item => item !== left && keyOf(item) === otherCandidate) ?? nextChoice;
  // The repair pin (#25126): `repairOwner` is { workId, version, proposed }, the request the shot's next render would send.
  const repair = useTakeRepairPin({ domain: 'film', ownerId: repairOwner?.workId ?? null, shotId: shot.sceneId });
  const version = repairOwner?.version ?? null;
  const { review, reasonTake } = useFilmTakeReasons(choices, onReview, `${workId ?? ''}:${shot.sceneId}`);
  // The still being edited in words, checked or dated: `{ kind, filename }`. It closes when that take leaves the shot or is rejected.
  // `editStill` names the still the editor was opened to edit.
  const [panel, setPanel] = useState(() => (editStill ? { kind: 'refine', filename: editStill } : null));
  const panelTake = panel && choices.find(item => !item.file && item.filename === panel.filename && item.review !== 'rejected');
  const openPanel = (kind) => (inlineRender?.stable && !busy ? (take) => {
    // The panel sits with the single-take actions, so a comparison closes on that take.
    setCompare(false);
    setGroup('all');
    setCandidate(keyOf(take));
    setPanel({ kind, filename: take.filename });
  } : null);
  const onRefineStill = openPanel('refine');
  const onCheckStill = openPanel('check');
  const onTreatStill = openPanel('treat');
  // A saved take of this shot can be edited; a rejected still can't, as in its own actions.
  const editable = Boolean(preview?.filename) && !preview.file && !preview.previous;
  const editPreview = !editable ? null : preview.video ? onRefine && (() => onRefine(preview))
    : preview.review !== 'rejected' && onRefineStill ? () => onRefineStill(preview) : null;
  const savedFinishing = finishingShots?.[shot.sceneId] ?? null;
  // Takes nobody has judged that the shot does not use: the take in the cut, its start still and its end frame stay.
  const frameRoles = filmFrameRoles(shot, savedFinishing);
  const extend = continuity?.stable ? {
    workId: continuity.workId,
    draftId: continuity.draftId,
    shotId: shot.sceneId,
    blocked: dirty ? 'Save the script before you extend a clip.' : '',
    onQueued: inlineRender?.clipJobs?.add,
  } : null;
  const buildActionProps = ({ inCompare = false } = {}) => ({
    shot,
    workId,
    shotId: shot.sceneId,
    current,
    frameRoles,
    busy,
    dirty,
    posterFile,
    onReview: review,
    onKeep,
    onRemove,
    onDelete,
    onNote,
    onStartFrame,
    onEndFrame,
    onSetPoster,
    onRefine: !inCompare && inlineRender && workId ? null : onRefine,
    onRefineStill: !inCompare && inlineRender && workId ? null : onRefineStill,
    onCheckStill,
    onTreatStill,
    repair: repairOwner && (inCompare || compareChoices.length < 2) ? repair : null,
    version,
    extend,
    gifExportDuration: shot.endSec - shot.startSec,
  });
  const inUse = [current?.filename, frameRoles.start, frameRoles.end];
  const unused = shot.takes.filter(item => !item.review && !inUse.includes(item.filename));
  const activeStartSec = scrubStartSec ?? savedFinishing?.clipStartSec ?? 0;
  const previewDuration = preview?.src ? clipDurations[preview.src] ?? null : null;
  const shotSec = Math.max(0, shot.endSec - shot.startSec);
  // Keep Space in the editor even when there is nothing to play.
  useKeyCapture({
    enabledInDialog: true,
    onKeyDown: (event) => {
      if (event.code !== 'Space' || event.metaKey || event.ctrlKey || event.altKey) return false;
      // A drawer over the editor makes it inert. Its keys are not for the clip behind it.
      if (groupRef.current?.closest('[inert]')) return false;
      // A still plays too while its crop moves.
      const plays = isMovingCrop(shot.crop) || (comparing ? left?.video || right?.video : preview?.video);
      if (!event.repeat && plays) playRef.current?.();
      return true;
    },
  });

  const toggleCompare = () => {
    // On phones both views share the drawer scroller. Start the new view at its transport.
    groupRef.current?.scrollIntoView?.({ block: 'start' });
    if (!comparing) {
      setCandidate(left ? keyOf(left) : null);
      setOtherCandidate(nextChoice ? keyOf(nextChoice) : null);
      setGroup('all');
    }
    setCompare(!comparing);
  };
  const skip = t => {
    const next = scenes.findLast(scene => scene.startSec <= t);
    if (next) onSelect(next);
  };

  const normalizedTakes = choices.map((item, idx) => ({
    key: `${keyOf(item)}-${idx}`,
    name: item.name,
    src: item.src,
    file: item.file,
    video: Boolean(item.video),
    active: Boolean(!item.file && current?.src && item.src === current.src),
    previewing: preview === item,
    review: item.review ?? null,
    local: Boolean(item.file),
    poster: Boolean(posterFile && item.filename === posterFile),
    roles: takeRoles(item, frameRoles),
    durationSec: item.src ? clipDurations[item.src] ?? null : null,
    raw: item,
    newlyRendered: Boolean(item.filename && inlineRender?.clipJobs?.recentCompleted?.shotId === shot.sceneId && inlineRender.clipJobs.recentCompleted.filename === item.filename),
    rendererLabel: item.video ? takeModels?.get(item.filename) : null,
  }));

  const isPreviewingAlternate = Boolean(preview && current && (preview.file || preview.src !== current.src));

  const header = (
    <header {...passPointerFocusProps} className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-port-border px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="min-w-0 truncate text-sm font-semibold">Shot editor · {shot.sceneId}</h2>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-port-text-muted">
          {formatDurationSec(shot.startSec)}–{formatDurationSec(shot.endSec)} ({Math.round(shotSec * 100) / 100} s)
        </span>
      </div>
      <ShotStepper scenes={scenes} time={shot.startSec} onSeek={skip} disabled={busy} keys />
      <div className="flex flex-wrap items-center gap-1.5">
        {continuity && (
          <ShotContinuityLedger
            kind="film"
            projectId={continuity.workId}
            draftId={continuity.draftId}
            shotId={shot.sceneId}
            bindable={!continuityBlock(continuity, dirty)}
            unbindableReason={continuityBlock(continuity, dirty)}
            unbindableAction={!continuity.stable
              ? (onPromoteShot
                ? { label: 'Name this shot', onClick: () => onPromoteShot(shot.sceneId) }
                : onOpenScript
                  ? { label: 'Open in Script', onClick: () => onOpenScript(shot.sceneId) }
                  : onEditScript
                    ? { label: 'Open in Script', onClick: onEditScript }
                    : null)
              : null}
          />
        )}
        {onApplySettings && <button type="button" className="port-studio-btn" onClick={() => onApplySettings(shot.sceneId)}>Apply settings to other shots…</button>}
        <button type="button" className="port-studio-btn" aria-pressed={comparing}
          disabled={compareChoices.length < 2} onClick={toggleCompare}>Compare</button>
        <button type="button" className="port-studio-btn" onClick={onClose}>Close</button>
      </div>
    </header>
  );

  const footer = (
    <div {...passPointerFocusProps} className="flex flex-wrap items-center justify-end gap-2">
      <div className="mr-auto min-w-0 flex-1 text-xs text-port-text-muted max-sm:basis-full">
        <p role="status" className="truncate">
          {isPreviewingAlternate && !comparing
            ? `${unsaved ? 'Unsaved script changes · ' : ''}Previewing · ${preview.name}`
            : `${unsaved ? 'Unsaved script changes' : 'In cut'} · ${current?.name || 'No linked take'}`}
        </p>
        {finishingSaving && <p role="status">Saving shot settings…</p>}
        <FilmSaveError label="Shot settings" error={finishingError} onRetry={onRetryFinishing} />
      </div>
      <FilmUndoButtons lastEdit={lastEdit} nextEdit={nextEdit} disabled={busy} />
      {!comparing && <TakeChoice take={preview} current={current} busy={busy} onChoose={onChoose} />}
      {unsaved && (
        <button type="button" className="port-btn port-btn-primary" disabled={busy}
          onClick={() => onSave()}>{busy ? 'Saving…' : 'Save script'}</button>
      )}
    </div>
  );

  return (
    <Drawer
      open
      onClose={onClose}
      widthClass="sm:w-[72rem]"
      title="Shot editor"
      showHeader={false}
      beforeBody={header}
      footer={footer}
      bodyClassName="@container"
    >
      <div ref={groupRef} role="group" aria-label="Shot preview and takes" {...passPointerFocusProps} className="scroll-mt-4 @3xl:h-full">
        {comparing ? (
          <FilmComparison shot={shot} scenes={scenes} left={left} right={right} choices={compareChoices} shortfalls={shortfalls} travel={travel}
            onPickLeft={item => setCandidate(keyOf(item))} onPickRight={item => setOtherCandidate(keyOf(item))}
            frameAspect={frameAspect} actions={buildActionProps({ inCompare: true })} onChoose={onChoose} finishingShots={finishingShots} repair={repair} repairOwner={repairOwner} playRef={playRef} />
        ) : (
          <div className="grid min-w-0 gap-3 @3xl:h-full @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @3xl:grid-rows-1">
            {/* Each desktop column scrolls as a unit. Timing must always follow the picture in normal flow. */}
            <div className="min-w-0 @max-3xl:contents @3xl:space-y-3 @3xl:overflow-y-auto @3xl:p-0.5">
              <ShotPreviewPlayer
                compactPreview={effectsOpen}
                take={preview}
                aspect={frameRatio(frameAspect)}
                crop={shot.crop}
                cutControls={onPatchFinishing && ((source, player) => (
                  <FilmShotFraming shot={shot} frameAspect={frameAspect} frameHeight={frameHeight} projectFit={projectFit} source={source} player={player}
                    onPatch={onPatchFinishing} onPreview={onPreviewFinishing} onSettle={onSettleFinishing} disabled={busy} />
                ))}
                shotSec={shotSec}
                glitches={shot.glitches}
                glitchDraft={glitchDraft}
                startSec={activeStartSec}
                speedFps={savedFinishing?.speedFps ?? 0}
                reverse={savedFinishing?.reverse === true}
                mirror={savedFinishing?.mirror === true}
                clipVolume={savedFinishing?.clipVolume ?? 0}
                holdLastFrame={savedFinishing?.holdLastFrame === true}
                cutAudio={cutAudio}
                clipMuted={clipMuted}
                videoRef={playerVideoRef}
                playRef={playRef}
                onDuration={(src, sec) => setClipDurations((prev) => (prev[src] === sec ? prev : { ...prev, [src]: sec }))}
                onPlayheadChange={setPlayheadSec}
                emptyMessage={choices.length ? 'No takes in this view.' : 'No takes linked to this shot.'}
                audition={isPreviewingAlternate ? {
                  previewName: preview.name,
                  activeName: current.name,
                  onBackToActive: () => { setGroup('all'); setCandidate(keyOf(current)); },
                } : null}
              />

              <section className="order-1 min-w-0 space-y-3">
                {preview?.video && onPatchFinishing && (
                  <ShotClipTimingBar
                    idPrefix="film-studio-clip"
                    clipSec={previewDuration}
                    shotSec={shotSec}
                    startSec={activeStartSec}
                    speedFps={savedFinishing?.speedFps ?? 0}
                    reverse={savedFinishing?.reverse === true}
                    mirror={savedFinishing?.mirror === true}
                    holdLastFrame={savedFinishing?.holdLastFrame === true}
                    clipVolume={savedFinishing?.clipVolume ?? 0}
                    screenTravel={savedFinishing?.screenTravel ?? null}
                    playheadSec={playheadSec}
                    disabled={busy}
                    onPreviewStartSec={setScrubStartSec}
                    onTrimToShot={editable && onTrimTake ? async (range) => {
                      const trimmed = await onTrimTake(preview, range);
                      if (trimmed) {
                        setScrubStartSec(null);
                        setCandidate(selected => (!selected || selected === keyOf(preview) ? keyOf(trimmed) : selected));
                      }
                    } : null}
                    onChangeStartSec={(clipStartSec) => {
                      setScrubStartSec(null);
                      onPatchFinishing(shot.sceneId, { clipStartSec });
                    }}
                    onChangeSpeedFps={(speedFps) => onPatchFinishing(shot.sceneId, { speedFps: speedFps || null })}
                    onChangeReverse={(reverse) => onPatchFinishing(shot.sceneId, { reverse })}
                    onChangeMirror={(mirror) => onPatchFinishing(shot.sceneId, { mirror })}
                    onChangeHoldLastFrame={(holdLastFrame) => onPatchFinishing(shot.sceneId, { holdLastFrame })}
                    onPreviewVolume={onPreviewFinishing ? (clipVolume) => onPreviewFinishing(shot.sceneId, { clipVolume }) : null}
                    onSettleVolume={onSettleFinishing}
                    onScreenTravelChange={(screenTravel) => onPatchFinishing(shot.sceneId, { screenTravel })}
                    shotLength={shotLength}
                    offerFit={!isPreviewingAlternate}
                  />
                )}

                {shotLength && !(preview?.video && onPatchFinishing) && (
                  <ShotLengthControl key={shot.sceneId} idPrefix="film-studio" shotSec={shotSec} shotLength={shotLength} disabled={busy} />
                )}

                {!preview?.video && onPatchFinishing && (
                  <ScreenTravelSelect
                    id="film-studio-screen-travel"
                    value={savedFinishing?.screenTravel ?? null}
                    disabled={busy}
                    onChange={(screenTravel) => onPatchFinishing(shot.sceneId, { screenTravel })}
                  />
                )}

                <div className="space-y-1">
                  {preview && <p className="break-words text-sm font-medium">{preview.name}</p>}
                  {preview?.filename && <FilmTakeShortfall shortfall={shortfalls?.get(preview.filename)} />}
                  {preview?.filename && (
                    onPatchFinishing
                      ? (
                        <TakeTravel
                          advice={travel?.get(preview.filename)}
                          onMirror={() => onPatchFinishing(shot.sceneId, { mirror: savedFinishing?.mirror !== true })}
                          onStartAt={(startSec) => onPatchFinishing(shot.sceneId, { clipStartSec: startSec })}
                          onTrim={onTrimTake && !busy && !preview.file ? (range) => onTrimTake(preview, range) : null}
                        />
                      )
                      : <ClipTravelBadge advice={travel?.get(preview.filename)} />
                  )}
                  <p className="text-xs text-port-text-muted">{shot.direction || shot.heading}</p>
                  <p className="whitespace-pre-line text-sm">{shot.action}</p>
                </div>
              </section>
            </div>

            <div className="min-w-0 @max-3xl:contents @3xl:space-y-3 @3xl:overflow-y-auto @3xl:p-0.5">
              {onPatchFinishing && (
                <ShotEffects beatTrack={beatTrack} shot={shot} isLast={scenes.at(-1)?.sceneId === shot.sceneId} open={effectsOpen} onToggle={onToggleEffects}
                  onPreviewGlitches={previewGlitches}
                  onChange={busy ? null : patch => onPatchFinishing(shot.sceneId, patch)} />
              )}

              <section className="order-2 min-w-0 space-y-3">
                <ShotRenderTools key={shot.sceneId} workId={workId} shot={shot} take={preview} inlineRender={inlineRender}
                  videoRef={playerVideoRef} onKeep={busy ? null : onKeep} onSave={unsaved && !busy ? onSave : null}
                  onEdit={busy ? null : editPreview} editBlocked={dirty ? 'Save the script before editing a take.' : null}
                  promptContext={promptContext} onGenerate={onGenerate} generateBlocked={generateBlocked} />
                {panelTake && inlineRender && panel.kind === 'refine' && (
                  <FilmStillRefine key={panelTake.filename} workId={workId} shot={shot} take={panelTake} render={inlineRender} onClose={() => setPanel(null)} />
                )}
                <ShotTakeBin
                  takes={normalizedTakes}
                  pendingClips={inlineRender?.clipJobs?.inFlight?.filter(job => job.shotId === shot.sceneId)}
                  group={group}
                  onGroupChange={setGroup}
                  aspect={frameRatio(frameAspect)}
                  ariaLabel="Shot takes"
                  onPreview={(item) => { setScrubStartSec(null); setCandidate(keyOf(item.raw)); }}
                  onUse={(item) => onChoose(item.raw)}
                  isUseDisabled={(item) => busy || item.review === 'rejected' || (item.active && item.raw === choices[0])}
                  renderMeta={(item) => item.raw.filename && (
                    <>
                      <FilmTakeShortfall shortfall={shortfalls?.get(item.raw.filename)} className="px-0.5" />
                      <ClipTravelBadge advice={travel?.get(item.raw.filename)} className="px-0.5" />
                    </>
                  )}
                />

                <RejectUnused count={unused.length} busy={busy} onReject={onRejectUnused && (() => onRejectUnused(unused))}
                  title="Keeps the takes this shot uses and the approved ones. The files stay in the gallery." />

                {preview && (
                  <FilmTakeActionBar
                    take={preview}
                    {...buildActionProps()}
                    reasonTake={reasonTake(preview)}
                    header={<p className="truncate text-xs font-medium" title={preview.name}>Take · {preview.name}</p>}
                  />
                )}

                {panelTake && inlineRender && panel.kind === 'check' && (
                  <FilmStillCheck key={panelTake.filename} workId={workId} shot={shot} take={panelTake} render={inlineRender} onClose={() => setPanel(null)} />
                )}

                {panelTake && inlineRender && panel.kind === 'treat' && (
                  <FilmStillTreatment key={panelTake.filename} workId={workId} shot={shot} take={panelTake} render={inlineRender} onClose={() => setPanel(null)} />
                )}

                <div className="space-y-1.5 rounded border border-port-border/70 bg-port-bg/30 p-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*"
                      onChange={event => { setCandidate(null); setGroup('all'); onTryFiles(event); }}>
                      Upload frames or clips
                    </FilePickerButton>
                    <button type="button" className="port-studio-btn" onClick={onEditScript} disabled={busy}>Edit script</button>
                    {onOpenText && <button type="button" className="port-studio-btn" onClick={onOpenText}>{savedFinishing?.textEffect ? 'Edit text on shot' : 'Add text to shot'}</button>}
                    {startFromPrevious && (
                      <button type="button" className="port-studio-btn" disabled={Boolean(startFromPrevious.blocked) || startFromPrevious.busy} onClick={startFromPrevious.onStart}>
                        {startFromPrevious.busy ? 'Taking the frame…' : 'Start from previous shot'}
                      </button>
                    )}
                    {workId && onStoryboardTake && <FilmStoryboardPicks key={`${workId}:${shot.sceneId}`} workId={workId} onPick={onStoryboardTake} />}
                    {onStoryboardTake && <FilmGalleryPick moodBoardId={moodBoardId} onPick={(filename) => onStoryboardTake(filename, 'Gallery')} onPickClip={(filename) => onStoryboardTake(filename, 'Gallery')} />}
                  </div>
                  {startFromPrevious?.blocked && <p className="text-[11px] text-port-text-muted">{startFromPrevious.blocked}</p>}
                  <p className="text-xs text-port-text-muted">Choose local files to preview. Keep a take to upload it to the gallery.</p>
                </div>

                {(shot.notes?.length > 0 || onAddNote) && (
                  <ShotNotes shot={shot} onAddNote={onAddNote} onDoneNote={onDoneNote} />
                )}
              </section>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
