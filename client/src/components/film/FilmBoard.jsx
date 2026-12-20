// Dockable Film Editor workspace composing Stage, Timeline, Shots, Takes & Prompt, Effects, Film Look, Script, Cast, and Guide panes.

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { safeWriteJsonStorage } from '../../lib/safeStorage.js';
import { formatDurationSec, plural } from '../../lib/formatters.js';
import { noPointerFocusSurfaceProps } from '../../lib/a11yKeyboard.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { lazyWithReload } from '../../lib/lazyWithReload.js';
import { findPaneForPanel } from '../../lib/dockLayout.js';
import { isFilmLookNeutral } from '../../lib/filmLook.js';
import { shotEffects } from '../../lib/musicVideoShotEffects.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import useMounted from '../../hooks/useMounted.js';
import useFilmPlayheadFrame from '../../hooks/useFilmPlayheadFrame.js';
import { Aperture, BookOpen, Box, Clapperboard, FileText, Film as FilmIcon, FolderOpen, List, Loader2, Music, Orbit, Sparkles, Users, Zap } from '../icons';
import { trackAudioUrl } from '../../services/apiTracks.js';
import { uploadGalleryImage, uploadGalleryVideo } from '../../services/apiImageVideo.js';
import toast from '../ui/Toast';
import { shotFilmLook } from '../../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { defaultFilmPrevizShot, filmPrevizFrameAt, filmPrevizProblems, filmPrevizProject, filmPrevizSet } from '../../../../server/lib/film/filmPreviz.js';
import FilmLookFrame from '../media/FilmLookFrame.jsx';
import MediaImage from '../MediaImage.jsx';
import CutEffectOverlay from './CutEffectOverlay.jsx';
import PreviewFilmLook from '../musicVideo/PreviewFilmLook.jsx';
import TransitionGlitch from '../musicVideo/TransitionGlitch.jsx';
import WipeOverlay from '../musicVideo/WipeOverlay.jsx';
import ShotStepper from '../musicVideo/shot/ShotStepper';
import ShotTimeline from '../musicVideo/shot/ShotTimeline';
import FilePickerButton from '../ui/FilePickerButton';
import DockWorkspace from '../ui/dock/DockWorkspace.jsx';
import FilmLookStudioPanel from './FilmLookStudioPanel.jsx';
import FilmScriptEditor, { ScriptLines } from './FilmScriptEditor';
import useFilmPlayback from './useFilmPlayback';
import FilmSoundtrackPanel from './FilmSoundtrackPanel';
import FilmPrevizPanel from './FilmPrevizPanel.jsx';
import FilmDevelopmentPanel from './FilmDevelopmentPanel.jsx';
import FilmPrevizView from './FilmPrevizView.jsx';
import useFilmPrevizCatalog from './useFilmPrevizCatalog.js';
import useFilmPromptCast from './useFilmPromptCast.js';
import { composeShotPrompt, scriptShotPrompt } from '../../lib/filmShotPrompt.js';
import { FILM_SHOT_PROMPT_MAX } from '../../../../server/lib/film/shotEffectsValidation.js';
import { chooseFilmTake, stableFilmShotIds } from '../../../../server/lib/film/filmScript.js';
import FilmShotEditor from './FilmShotEditor.jsx';
import { failedStillShots, shotChoices, shotPosters } from './filmTakes.js';
import FilmStillsBatch from './FilmStillsBatch.jsx';
import useFilmStillJobs from './useFilmStillJobs.js';
import { FILM_SHOT_STATUSES, filmDefaultTake, filmScript, filmShotStatus, filmShotStatusLabel, filmSpeakers, filmSrt, filmVoiceLinesStatus, filmVoiceSource, insertFilmTake, lengthenFilmShot, moveFilmTakeFirst, setFilmTakeReview } from '../../lib/filmScript.js';

const CatalogCastPanel = lazyWithReload(() => import('../CatalogCastPanel'));
const shotName = (shot) => `shot ${shot.sceneId}`;
const time = formatDurationSec;
const FILM_FPS = 24;
const FILM_EFFECT_OPTIONS = Object.freeze({ layered: false });
const EMPTY_FINISHING = Object.freeze({
  filmLook: null,
  frame: { aspect: '16:9', height: 1080 },
  shots: {},
  available: false,
  busy: false,
  setFilmLookLocal: () => {},
  saveFilmLook: () => {},
  saveFrame: () => {},
  patchShot: () => {},
});
const NO_SCENES = Object.freeze([]);
const NO_SHOTS = Object.freeze(new Set());
const NO_FAILED_STILLS = Object.freeze(new Map());
const EMPTY_PREVIZ = Object.freeze({ previz: { cast: [], shots: {} }, available: false, busy: false, commit: () => {} });
const EMPTY_DEVELOPMENT = Object.freeze({ library: null, artifacts: [], busy: false, error: null });

function ShotPrompt({ shot, title, worldStyle, cast, savedPrompt, onSavePrompt, onOpen, onGenerate, generateBlocked }) {
  const scriptPrompt = scriptShotPrompt(shot);
  // Typed text until saved; otherwise the saved prompt, else the script's own wording (which follows script edits).
  const [typed, setTyped] = useState(null);
  const text = typed ?? savedPrompt ?? scriptPrompt;
  const [dropped, setDropped] = useState([]);
  const { prompt, chips, referenceFiles } = useMemo(
    () => composeShotPrompt({ title, shot, text, worldStyle, characters: cast.characters, places: cast.places, dropped }),
    [title, shot, text, worldStyle, cast.characters, cast.places, dropped],
  );
  const over = text.length > FILM_SHOT_PROMPT_MAX;
  const saveText = () => {
    if (over || typed == null || text === (savedPrompt ?? scriptPrompt)) { if (!over) setTyped(null); return; }
    onSavePrompt(!text.trim() || text === scriptPrompt ? null : text);
  };
  const toggleChip = (id) => setDropped((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  const open = (kind) => onGenerate(kind, prompt, shot, kind === 'image' ? referenceFiles : []);
  return (
    <details className="rounded border border-port-border/80 bg-port-bg/40 p-2" onToggle={(event) => { if (event.currentTarget.open) onOpen(); }}>
      <summary className="cursor-pointer text-xs font-medium text-port-text">Prepare a frame or clip</summary>
      <label className="mt-2 block text-[11px] text-port-text-muted" htmlFor="film-prompt">Visual prompt for this shot</label>
      <textarea
        className="my-1.5 w-full rounded border border-port-border bg-port-bg p-2 text-xs leading-relaxed"
        rows={4}
        id="film-prompt"
        value={text}
        aria-invalid={over}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={saveText}
      />
      {over && (
        <p role="alert" className="text-[11px] text-port-error">
          This prompt is {text.length} characters; the limit is {FILM_SHOT_PROMPT_MAX}. It is not saved until it is shorter.
        </p>
      )}
      {chips.length > 0 && (
        <div className="mb-1.5 space-y-1">
          <p className="text-[11px] text-port-text-muted">Added to the prompt from your work. Click to leave one out.</p>
          <ul className="flex flex-wrap gap-1" aria-label="Prompt additions">
            {chips.map((chip) => (
              <li key={chip.id}>
                <button
                  type="button"
                  aria-pressed={!chip.dropped}
                  title={chip.text}
                  className={`port-studio-btn max-w-full truncate text-[11px] ${chip.dropped ? 'opacity-60 line-through' : ''}`}
                  onClick={() => toggleChip(chip.id)}
                >
                  {chip.label}: {chip.text.length > 40 ? `${chip.text.slice(0, 40)}…` : chip.text}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <label className="block text-[11px] text-port-text-muted" htmlFor="film-prompt-sent">Sent to the generator</label>
      <textarea
        id="film-prompt-sent"
        readOnly
        className="my-1.5 w-full rounded border border-port-border bg-port-bg/60 p-2 text-xs leading-relaxed text-port-text-muted"
        rows={3}
        value={prompt}
      />
      {referenceFiles.length > 0 && (
        <p className="mb-1.5 text-[11px] text-port-text-muted">
          Image Gen opens with {plural(referenceFiles.length, 'reference sheet')} loaded.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" disabled={generateBlocked || !prompt.trim()} className="port-studio-btn" onClick={() => open('image')}>
          Open Image Gen
        </button>
        <button type="button" disabled={generateBlocked || !prompt.trim()} className="port-studio-btn port-studio-btn-primary" onClick={() => open('video')}>
          Open Video Gen
        </button>
        <button
          type="button"
          className="port-studio-btn"
          disabled={savedPrompt == null && text === scriptPrompt}
          onClick={() => { setTyped(null); onSavePrompt(null); }}
        >
          Reset to script
        </button>
        {generateBlocked && <span className="text-[11px] text-port-text-subtle">Save the script first to open a generator.</span>}
      </div>
    </details>
  );
}

function cueSheet(plan) {
  return plan.scenes.flatMap((shot) => shot.blocks.filter((line) => line.name).map((line) =>
    `${time(shot.startSec)} – ${time(shot.endSec)}   ${line.name}\n${line.text}`)).join('\n\n');
}

function FilmGuidePanel() {
  return (
    <div className="space-y-2 text-xs text-port-text-muted">
      <p className="font-medium text-port-text">Timing a screenplay</p>
      <p>
        Start scenes with <code>INT.</code> or <code>EXT.</code> and place{' '}
        <code>[[SHOT A1 10s | Wide on the doorway]]</code> above the action. Give each shot a unique ID.
      </p>
      <p>
        Add <code>[[SOUND Floorboards creak]]</code> for sound direction. Put a speaker in capitals above their lines and add <code>(V.O.)</code> for narration.
      </p>
      <p>
        Keep gallery takes across visits with <code>[[TAKE doorway.mp4 | First pass]]</code> under the shot note. Add <code>| approved</code> or <code>| rejected</code> after the label to record your review.
      </p>
      <p>
        Use the <strong>Film Look</strong> and <strong>Effects</strong> tabs to grade the whole film or individual shots, and add start/end transitions, wipes, fades, or mid-shot effects.
      </p>
    </div>
  );
}

function FilmStagePanel({
  shot, take, src, scenes, duration, posters, position, read, onOpenEditor,
  activeLook, lookEnabled, onToggleLook,
  videoRef, stageMediaRef, sync, error, setError, onTryFiles, previz3d, clipVolume = 0, clipStartSec = 0,
}) {
  const figureRef = useRef(null);
  const [videoReady, setVideoReady] = useState(false);
  useEffect(() => { setVideoReady(false); }, [src]);
  useEffect(() => { if (videoRef?.current) videoRef.current.volume = clipVolume; }, [videoRef, clipVolume, src]);
  const clock = useMemo(() => ({ read, playing: position.playing }), [read, position.playing]);
  const frameAt = useCallback(() => read().t * FILM_FPS, [read]);
  const hasAnyLook = Boolean(activeLook);

  return (
    <div className="flex h-full min-h-0 flex-col bg-port-bg/30" {...noPointerFocusSurfaceProps}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-port-border/60 px-2.5 py-1 text-[11px] text-port-text-muted">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono font-semibold text-port-accent">
            S{shot.section} · {shot.sceneId}
          </span>
          <h3 className="min-w-0 truncate text-xs font-semibold text-port-text" title={shot.heading}>
            {shot.heading}
          </h3>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div role="group" aria-label="Stage view" className="inline-flex flex-wrap gap-0.5">
            <button type="button" className="port-studio-btn" onClick={onOpenEditor}>Shot editor</button>
            <button type="button" className={`port-studio-btn px-1.5 ${previz3d.on ? '' : 'port-studio-btn-primary'}`} aria-pressed={!previz3d.on} onClick={() => previz3d.setOn(false)}>Take</button>
            <button type="button" className={`port-studio-btn px-1.5 ${previz3d.on ? 'port-studio-btn-primary' : ''}`} aria-pressed={previz3d.on} onClick={() => previz3d.setOn(true)}>
              <Box size={12} aria-hidden="true" />3D
            </button>
            {previz3d.on && (
              <button type="button" className={`port-studio-btn px-1.5 ${previz3d.orbit ? 'port-studio-btn-primary' : ''}`} aria-pressed={previz3d.orbit} title="Look around the set; the shot's camera stays as framed" onClick={() => previz3d.setOrbit(!previz3d.orbit)}>
                <Orbit size={12} aria-hidden="true" />Orbit
              </button>
            )}
          </div>
          {hasAnyLook && !previz3d.on && <PreviewFilmLook enabled={lookEnabled} onToggle={onToggleLook} />}
          <span className="font-mono tabular-nums">
            {time(shot.startSec)} – {time(shot.endSec)}
          </span>
        </div>
      </div>

      {previz3d.on ? (
        <>
          <div ref={stageMediaRef} className="flex min-h-0 flex-1 flex-col">
            <FilmPrevizView
              model={previz3d.model}
              setNotes={previz3d.setNotes}
              duration={duration}
              position={position}
              read={read}
              orbit={previz3d.orbit}
              onBuildShot={previz3d.onBuildShot}
              frameAspect={previz3d.frameAspect}
            />
          </div>
          <div className="max-h-28 shrink-0 overflow-y-auto border-t border-port-border/60 px-3 py-2">
            <ScriptLines shot={shot} compact />
          </div>
        </>
      ) : src ? (
        <>
          <div ref={stageMediaRef} className="flex min-h-0 flex-1 flex-col">
            <FilmLookFrame
              look={lookEnabled ? activeLook : null}
              frame={Math.round(position.t * FILM_FPS)}
              frameAt={frameAt}
              playing={position.playing}
              className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
            >
              <figure ref={figureRef} data-preview-picture className="relative flex h-full w-full items-center justify-center">
                {take.video ? (
                  <video
                    key={src}
                    ref={videoRef}
                    src={src}
                    data-ready={videoReady ? 'true' : undefined}
                    playsInline
                    muted={!(clipVolume > 0)}
                    className="h-full w-full object-contain"
                    aria-label={take.name}
                    onLoadedMetadata={(e) => { e.currentTarget.volume = clipVolume; sync(e.currentTarget, shot.startSec - clipStartSec); }}
                    onLoadedData={() => setVideoReady(true)}
                    onCanPlay={() => setVideoReady(true)}
                    onSeeked={() => setVideoReady(true)}
                    onError={() => setError('This clip could not be opened.')}
                  >
                    <track kind="captions" />
                  </video>
                ) : (
                  <img
                    src={src}
                    data-shown="true"
                    className="h-full w-full object-contain"
                    alt={take.name}
                    onError={() => setError('This frame could not be opened.')}
                  />
                )}
              </figure>
              <CutEffectOverlay scenes={scenes} posters={posters} clock={clock} time={position.t} endSec={duration} fps={FILM_FPS} />
              <WipeOverlay scenes={scenes} figureRef={figureRef} clock={clock} posters={posters} time={position.t} endSec={duration} fps={FILM_FPS} />
              <TransitionGlitch scenes={scenes} figureRef={figureRef} clock={clock} time={position.t} endSec={duration} fps={FILM_FPS} />
            </FilmLookFrame>
          </div>
          <div className="max-h-28 shrink-0 overflow-y-auto border-t border-port-border/60 px-3 py-2">
            <ScriptLines shot={shot} compact />
          </div>
        </>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col justify-between overflow-y-auto p-4">
          <div className="mx-auto my-auto w-full max-w-xl space-y-3">
            <ScriptLines shot={shot} />
            <div className="pt-1">
              <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*" onChange={onTryFiles}>
                Drop or pick frame / clip
              </FilePickerButton>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="shrink-0 border-t border-port-error/40 bg-port-error/10 px-3 py-1 text-xs text-port-error">
          {error}
        </p>
      )}
    </div>
  );
}

export function FilmShotsPanel({ plan, scenes, shot, position, select, lines, subtitles = null, recording, setRecording, preview, read, blockedShots, posters, onEdit, onOpenEditor, rendering = NO_SHOTS, stills = null }) {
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
  const matches = scenes.filter(item => {
    const status = statuses.get(item.sceneId);
    if (filter === 'picture') return status !== 'none';
    if (filter === 'voice') return item.narration.length || item.dialogue.length;
    return filter === 'all' || filter === status;
  });
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-port-border/60 px-2 py-1">
        <span className="text-[11px] tabular-nums text-port-text-muted">
          {plural(plan.sections.length, 'scene')} · {plural(scenes.length, 'shot')} · {time(plan.duration)}
        </span>
        <ShotStepper
          scenes={scenes}
          time={position.t}
          onSeek={(t) => {
            const next = scenes.findLast((scene) => scene.startSec <= t);
            if (next) select(next);
          }}
        />
      </div>

      {scenes.some((scene) => scene.estimated) && (
        <p className="shrink-0 border-b border-port-warning/30 bg-port-warning/10 px-2 py-1 text-[11px] text-port-warning">
          Provisional 8s timing on unnoted scenes.
        </p>
      )}

      <button type="button" className="port-studio-btn mx-2 my-1" onClick={() => onEdit(shot.sceneId)}>Edit shot</button>
      {stills && <FilmStillsBatch {...stills} rendering={rendering} scenes={scenes} onOpenShot={select} />}
      <label className="flex items-center justify-between gap-2 px-2 py-1 text-xs">Filter shots
        <select className="min-h-7 rounded border border-port-border bg-port-bg px-2 pointer-coarse:min-h-11" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">All shots ({scenes.length})</option>
          <option value="picture">With picture ({scenes.length - statusCount('none')})</option>
          {FILM_SHOT_STATUSES.map(({ id, label }) => <option key={id} value={id}>{label} ({statusCount(id)})</option>)}
          <option value="voice">Voice</option>
        </select>
      </label>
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
                  {failedStills.has(item.sceneId) && (
                    <span className="rounded bg-port-error/15 px-1 text-[10px] text-port-error" title={failedStills.get(item.sceneId).error || 'The still failed'}>
                      Still failed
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
          <button
            className="port-studio-btn max-w-full truncate"
            type="button"
            title={`Remove ${recording.name}`}
            onClick={() => { preview(read().t); setRecording(null); }}
          >
            Remove {recording.name}
          </button>
        )}
      </div>
    </div>
  );
}

// Per-shot clip sound and start for the default video take; rehearsal and Prepare cut both follow them.
function ClipFinishing({ shotId, saved, onPatch }) {
  const volume = saved?.clipVolume ?? 0;
  const start = saved?.clipStartSec ?? 0;
  const [startText, setStartText] = useState(String(start));
  useEffect(() => { setStartText(String(start)); }, [shotId, start]);
  const field = 'min-h-7 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" role="group" aria-label="Clip finishing">
      <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor="film-clip-volume">
        Clip sound
        <input
          id="film-clip-volume" type="range" min="0" max="100" step="5" value={Math.round(volume * 100)}
          onChange={(event) => onPatch(shotId, { clipVolume: Number(event.target.value) / 100 })}
        />
        <span className="w-9 tabular-nums">{Math.round(volume * 100)}%</span>
      </label>
      <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor="film-clip-start">
        Start clip at
        <input
          id="film-clip-start" type="number" min="0" step="0.1" className={`${field} w-20`} value={startText}
          onChange={(event) => setStartText(event.target.value)}
          onBlur={() => {
            const next = Number(startText);
            if (Number.isFinite(next) && next >= 0 && next !== start) onPatch(shotId, { clipStartSec: next });
            else setStartText(String(start));
          }}
        />
        s
      </label>
    </div>
  );
}

function FilmTakesPromptPanel({ shot, take, choices, savedFinishing, onPatchFinishing, changeTakes, onTryFiles, onGenerate, generateBlocked, onReview, promptContext, onUseDefault, onKeep }) {
  return (
    <div className="space-y-2.5">
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*" onChange={onTryFiles}>
            Try frames or clips
          </FilePickerButton>
          {take && (
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <label htmlFor="film-take" className="shrink-0 text-xs text-port-text-muted">Take</label>
              <select
                id="film-take"
                className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11"
                value="0"
                onChange={(event) => {
                  const index = Number(event.target.value);
                  changeTakes([choices[index], ...choices.filter((_, i) => i !== index)]);
                }}
              >
                {choices.map((item, i) => <option key={i} value={i}>{item.name}</option>)}
              </select>
            </div>
          )}
        </div>
        {choices.length > 1 && (
          <div className="flex flex-wrap gap-1">
            {choices.map((item, i) => (
              <button
                key={`${item.name}-${i}`}
                type="button"
                aria-pressed={i === 0}
                className={`port-studio-btn text-[11px] ${i === 0 ? 'port-studio-btn-primary' : ''}`}
                onClick={() => changeTakes([choices[i], ...choices.filter((_, idx) => idx !== i)])}
              >
                {item.name}
              </button>
            ))}
          </div>
        )}
        {take && !take.file && take.filename && onUseDefault && take.review !== 'rejected' && take.src !== filmDefaultTake(shot)?.src && (
          <button type="button" className="port-studio-btn" onClick={() => onUseDefault(take)}>Use as default</button>
        )}
        {take?.file && onKeep && (
          <button type="button" className="port-studio-btn" onClick={() => onKeep(take)}>Keep this take</button>
        )}
        {take && !take.file && take.filename && onReview && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={`Review ${take.name}`}>
            {['approved', 'rejected'].map((review) => (
              <button
                key={review}
                type="button"
                aria-pressed={take.review === review}
                className={`port-studio-btn text-[11px] ${take.review === review ? 'port-studio-btn-primary' : ''}`}
                onClick={() => onReview(take, take.review === review ? null : review)}
              >
                {review === 'approved' ? 'Approve' : 'Reject'}
              </button>
            ))}
            {take.review && <span className="text-[11px] text-port-text-muted">Marked {take.review} in the script.</span>}
          </div>
        )}
        {take?.video && onPatchFinishing && (
          <ClipFinishing shotId={shot.sceneId} saved={savedFinishing} onPatch={onPatchFinishing} />
        )}
        <p className="text-[11px] text-port-text-subtle">
          Local files stay for this visit unless you keep them; short clips hold their final frame.
        </p>
      </div>

      {onGenerate && <ShotPrompt key={shot.sceneId} shot={shot} onGenerate={onGenerate} generateBlocked={generateBlocked} {...promptContext} />}
    </div>
  );
}

function FilmCastPane({ workId, title, loaded, onLoad }) {
  if (!loaded) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-3 text-center">
        <p className="text-xs text-port-text-muted">Link characters and ingredients from your Catalog.</p>
        <button type="button" className="port-studio-btn" onClick={onLoad}>Load cast</button>
      </div>
    );
  }
  return (
    <Suspense fallback={<p role="status" className="text-xs text-port-text-muted">Opening cast…</p>}>
      <CatalogCastPanel refKind="work" refId={workId} refLabel={title} />
    </Suspense>
  );
}

// onChange applies a script edit the open shot editor follows (it folds any outside body change into its frozen excerpt);
// onReplaceBody is for a rewrite it cannot follow and remounts the editor.
export default function FilmWorkspace({
  workId, title, body, plan, shotId, reading, scriptEditReset, onChange, onReplaceBody, onSave, saving, onView, onGenerate, generateBlocked = false, worldStyle = '',
  disabled, dirty, missing, playingShotRef, soundtrack, finishing = EMPTY_FINISHING, previz = EMPTY_PREVIZ,
  development = EMPTY_DEVELOPMENT, drafts = [], activeDraftId = null,
  dockLayout, onDockLayoutChange, castLoaded, onLoadCast, takes, setTakes, recording, setRecording,
}) {
  const [editRequest, setEditRequest] = useState(null);
  useEffect(() => { if (!reading) setEditRequest(null); }, [reading]);
  const [reviewing, setReviewing] = useState(false);
  const [keeping, setKeeping] = useState(false);
  const mounted = useMounted();
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const [effectsEl, setEffectsEl] = useState(null);
  const [stageLookOn, setStageLookOn] = useState(true);
  const [stage3d, setStage3d] = useState(false);
  const [orbit, setOrbit] = useState(false);
  const [loopShot, setLoopShot] = useState(false);
  const stageMediaRef = useRef(null);
  const internalPlayingShot = useRef(null);
  const playingShot = playingShotRef || internalPlayingShot;
  const stillJobs = useFilmStillJobs(workId);
  const stillsRevision = drafts.find((item) => item.id === activeDraftId) || null;
  const ready = !plan.issues.length && !!plan.scenes.length;
  const selected = plan.scenes.find((item) => item.sceneId === shotId);
  const staleShot = !reading && ready && Boolean(shotId) && !selected;

  const open = (id) => onView(id, false);
  const script = (id) => onView(id, true);
  function editShot(id) {
    setEditRequest(previous => ({ id, sequence: (previous?.sequence ?? 0) + 1 }));
    script(id);
  }

  // Merge persisted film look + per-shot looks & start/mid/end shot effects onto the screenplay scenes.
  const filmProject = useMemo(() => ({
    id: workId,
    filmLook: finishing.filmLook ?? null,
    scenes: plan.scenes.map((scene) => {
      const extra = finishing.shots?.[scene.sceneId];
      return extra ? { ...scene, ...extra } : scene;
    }),
  }), [workId, finishing.filmLook, finishing.shots, plan.scenes]);

  const totalEffects = useMemo(
    () => filmProject.scenes.reduce((sum, scene) => sum + shotEffects(scene, FILM_EFFECT_OPTIONS).length, 0),
    [filmProject.scenes],
  );
  const lookActive = !isFilmLookNeutral(finishing.filmLook)
    || filmProject.scenes.some((scene) => !isFilmLookNeutral(scene.filmLook));

  // Keep route mode (/script vs /shot) synchronized with the pane hosting Stage / Script.
  useEffect(() => {
    onDockLayoutChange((prev) => {
      if (reading) {
        const pane = findPaneForPanel(prev, 'script');
        if (!pane || pane.activeTab === 'script') return prev;
        return activateInTree(prev, pane.id, 'script');
      }
      const stagePane = findPaneForPanel(prev, 'stage');
      const sharedWithScript = stagePane?.tabs.includes('script');
      if (!stagePane || !sharedWithScript || stagePane.activeTab === 'stage') return prev;
      return activateInTree(prev, stagePane.id, 'stage');
    });
  }, [reading, onDockLayoutChange]);

  // Activate cast lazy loading automatically if the user clicks the Cast tab in the dock.
  const castPane = findPaneForPanel(dockLayout, 'cast');
  const castTabActive = castPane?.activeTab === 'cast';
  const prevCastActive = useRef(castTabActive);
  useEffect(() => {
    if (!prevCastActive.current && castTabActive && !castLoaded) onLoadCast?.();
    prevCastActive.current = castTabActive;
  }, [castTabActive, castLoaded, onLoadCast]);

  const audioUrl = useFileObjectUrl(recording);
  const clipStarts = useMemo(() => Object.fromEntries(Object.entries(finishing.shots ?? {})
    .filter(([, entry]) => entry?.clipStartSec > 0).map(([id, entry]) => [id, entry.clipStartSec])), [finishing.shots]);
  const playback = useFilmPlayback(ready ? plan : { scenes: [], duration: 0 }, shotId, soundtrack.tracks, loopShot, clipStarts);
  const missingTracks = Object.fromEntries(soundtrack.tracks.map((track) => [track.role, !!playback.trackErrors[track.filename]]));
  const rawShot = ready && !staleShot ? playback.shot : null;
  const shot = rawShot ? (filmProject.scenes.find((item) => item.sceneId === rawShot.sceneId) || rawShot) : null;
  const currentShotId = shot?.sceneId;
  if (shot) playingShot.current = shot.sceneId;
  useEffect(() => {
    if (workId && activeDraftId && currentShotId && !reading && !dirty && !disabled) {
      safeWriteJsonStorage('film.lastShot', { work: workId, draft: activeDraftId, shot: currentShotId });
    }
  }, [workId, activeDraftId, currentShotId, reading, dirty, disabled]);

  const choices = shot ? shotChoices(shot, takes) : [];
  const take = choices[0] ?? null;
  const localUrl = useFileObjectUrl(take?.file);
  const src = take?.file ? localUrl : take?.src;

  // Map each shot to its still image for Timeline strips, EffectThumb previews, WipeOverlay, CutEffectOverlay and FilmLookPreview.
  const posters = useMemo(() => shotPosters(plan.scenes, shot, take, src), [plan.scenes, shot, take, src]);

  const activeStageLook = useMemo(
    () => (shot ? shotFilmLook(filmProject, shot) : null),
    [filmProject, shot],
  );

  const select = (next) => {
    playback.preview(next.startSec);
    open(next.sceneId);
  };
  const reviewShot = (item) => {
    select(item);
    setReviewing(true);
  };
  const changeTakes = (list) => {
    if (!shot) return;
    playback.preview(shot.startSec);
    setTakes((prev) => ({ ...prev, [shot.sceneId]: list }));
  };
  const choose = (item) => {
    if (!item.file) onChange(chooseFilmTake(body, shot, item.src));
    changeTakes([item, ...choices.filter(other => other !== item)]);
    setStage3d(false);
  };
  const onTryFiles = (event) => {
    const files = Array.from(event.target.files, (file) => ({ file, name: file.name, video: file.type.startsWith('video/') }));
    if (files.length) changeTakes([...files, ...choices]);
  };
  // The Take select and buttons only preview. This writes the on-screen saved take to the top of the shot's TAKE notes, an unsaved script edit.
  const setDefaultTake = (saved) => {
    if (!shot || !saved.filename) return;
    const next = moveFilmTakeFirst(body, shot.sceneId, saved.filename);
    if (next !== body) onChange(next);
  };
  // Upload a local audition into the gallery, then list it in the shot's TAKE notes under its original name.
  const keepTake = async (item) => {
    if (!item.file || !shot || keeping || disabled) return;
    const { sceneId } = shot;
    setKeeping(true);
    const saved = await (item.video
      ? uploadGalleryVideo(item.file, item.file.name, { silent: true })
      : uploadGalleryImage(item.file, { silent: true })
    ).catch((err) => { if (mounted.current) toast.error(`Could not keep ${item.name}: ${err.message}`); return null; });
    if (!mounted.current) return;
    setKeeping(false);
    if (!saved) return;
    // The gallery owns the bytes now; the script may have moved on while they uploaded.
    const next = saved.filename ? insertFilmTake(bodyRef.current, sceneId, saved.filename, item.name) : bodyRef.current;
    const listed = filmScript(next).scenes.find((scene) => scene.sceneId === sceneId)?.takes.some((t) => t.filename === saved.filename);
    if (!listed) {
      toast.error(`${item.name} is in the gallery, but shot ${sceneId} changed. Add a TAKE note for ${saved.filename || 'it'} in Script.`);
      return;
    }
    if (next !== bodyRef.current) onChange(next);
    setTakes((prev) => ({ ...prev, [sceneId]: (prev[sceneId] || []).map((entry) => (
      entry === item ? { name: item.name, video: item.video, src: `/data/${item.video ? 'videos' : 'images'}/${saved.filename}` } : entry
    )) }));
    toast.success('Take added to the script. Save script to keep it.');
  };
  const reviewTake = (saved, review) => {
    const next = setFilmTakeReview(body, saved, review);
    if (next !== null && next !== body) onReplaceBody(next);
  };
  const lines = useMemo(() => (ready ? cueSheet(plan) : ''), [ready, plan]);
  const speakers = useMemo(() => (ready ? filmSpeakers(plan.scenes) : []), [ready, plan]);
  const voiceSource = useMemo(() => (ready ? filmVoiceSource(plan.scenes, soundtrack.voices) : null), [ready, plan, soundtrack.voices]);
  const dialogue = soundtrack.tracks.find((track) => track.role === 'dialogue');
  const voiceStatus = filmVoiceLinesStatus(dialogue, voiceSource);
  const subtitles = useMemo(() => ({
    text: dialogue?.lines?.length ? filmSrt(dialogue.lines.map((line) => ({ ...line, startSec: line.startSec + dialogue.offsetSec }))) : '',
    blocked: !dialogue?.lines?.length ? 'Render voice lines to make subtitles.'
      : voiceStatus === 'stale' ? 'Voice lines are out of date. Render them again.' : '',
  }), [dialogue, voiceStatus]);
  // Rewrites the shot's length in the script buffer through the same path as other script rewrites, so an open shot editor follows it.
  const lengthenShot = (sceneId, addSec) => {
    const next = lengthenFilmShot(bodyRef.current, sceneId, addSec);
    if (next === null) {
      toast.error(`Shot ${sceneId} has no [[SHOT]] length note to change. Add one in Script.`);
      return;
    }
    onReplaceBody(next);
    soundtrack.clearOverrun(sceneId);
  };

  const scriptPane = findPaneForPanel(dockLayout, 'script');
  const stagePane = findPaneForPanel(dockLayout, 'stage');
  const effectsPane = findPaneForPanel(dockLayout, 'effects');
  const lookPane = findPaneForPanel(dockLayout, 'look');
  const scriptVisible = reading || scriptPane?.activeTab === 'script';
  const stageVisible = !reading && stagePane?.activeTab === 'stage';
  const effectsVisible = effectsPane?.activeTab === 'effects';
  const lookVisible = lookPane?.activeTab === 'look';
  const blockingVisible = findPaneForPanel(dockLayout, 'blocking')?.activeTab === 'blocking';
  const activeTakeFallback = take && !take.video && src ? src : (shot ? posters.get(shot.sceneId) || null : null);
  const playheadFrameSrc = useFilmPlayheadFrame({
    container: stageMediaRef,
    videoRef: !stage3d && take?.video ? playback.video : null,
    fallbackSrc: activeTakeFallback,
    time: playback.position.t,
    playing: playback.position.playing,
    songClock: playback.read,
    active: ready && !staleShot && (lookVisible || effectsVisible),
    captureWhilePlaying: lookVisible,
    revision: `${shot?.sceneId || ''}:${src || ''}:${stage3d ? '3d' : '2d'}:${orbit ? 'orbit' : 'cam'}`,
  });

  // 3D blocking: the linked Catalog cast is read only once the 3D view or the Blocking panel opens.
  // The work's cast is read the first time a shot's prompt panel is opened, not on every visit.
  const [promptOpened, setPromptOpened] = useState(false);
  const promptCast = useFilmPromptCast(workId, ready && promptOpened);
  const catalog = useFilmPrevizCatalog(workId, ready && (stage3d || blockingVisible));
  const previzScenes = ready ? plan.scenes : NO_SCENES;
  const previzModel = useMemo(() => filmPrevizProject(previz.previz, previzScenes, catalog), [previz.previz, previzScenes, catalog]);
  const previzProblems = useMemo(() => filmPrevizProblems(previz.previz, previzScenes, catalog), [previz.previz, previzScenes, catalog]);
  const stableIds = useMemo(() => stableFilmShotIds(previzScenes), [previzScenes]);
  const blockedShots = useMemo(() => new Set([...stableIds].filter((id) => Object.hasOwn(previz.previz.shots, id))), [previz.previz, stableIds]);
  const setNotes = useMemo(() => Object.fromEntries([...blockedShots].map((id) => [id, filmPrevizSet(previz.previz.shots[id], catalog)])), [previz.previz, blockedShots, catalog]);
  const shotFraction = shot ? Math.min(1, Math.max(0, (playback.position.t - shot.startSec) / (shot.endSec - shot.startSec))) : 0;
  const frameCamera = blockingVisible ? filmPrevizFrameAt(previzModel, playback.position.t, plan.duration)?.camera ?? null : null;
  const buildShot = shot && stableIds.has(shot.sceneId) && previz.available && !dirty && !blockedShots.has(shot.sceneId)
    ? () => previz.commit((current) => ({ ...current, shots: { ...current.shots, [shot.sceneId]: defaultFilmPrevizShot(shot, current.cast) } }))
    : null;
  const previz3d = { on: stage3d, setOn: setStage3d, orbit, setOrbit, model: previzModel, setNotes, onBuildShot: buildShot, frameAspect: finishing.frame?.aspect };

  // Ensure a blank or broken draft opens directly on the Script panel.
  useEffect(() => {
    if (!ready && scriptPane && scriptPane.activeTab !== 'script') {
      onDockLayoutChange((prev) => activateInTree(prev, scriptPane.id, 'script'));
    }
  }, [ready, scriptPane, onDockLayoutChange]);

  const panels = [
    {
      id: 'shots',
      title: 'Shots',
      icon: List,
      badge: ready ? filmProject.scenes.length : null,
      padless: true,
      content: ready && !staleShot && shot ? (
        <FilmShotsPanel
          plan={plan}
          scenes={filmProject.scenes}
          shot={shot}
          position={playback.position}
          select={select}
          lines={lines}
          subtitles={subtitles}
          recording={recording}
          setRecording={setRecording}
          preview={playback.preview}
          read={playback.read}
          blockedShots={blockedShots}
          posters={posters}
          onEdit={editShot}
          onOpenEditor={reviewShot}
          rendering={stillJobs.rendering}
          stills={{
            workId, revision: stillsRevision, stableIds, onQueued: stillJobs.add, failed: stillJobs.failed, loadError: stillJobs.loadError,
            blocked: dirty || saving || disabled || !stillsRevision?.contentHash ? 'Save the script before rendering stills.' : null,
          }}
        />
      ) : (
        <div className="p-3 text-xs text-port-text-muted">
          {staleShot ? 'Choose a shot from the start of the draft.' : 'No timed shots yet.'}
        </div>
      ),
    },
    {
      id: 'stage',
      title: 'Stage',
      icon: Clapperboard,
      padless: true,
      content: !ready ? (
        stageVisible ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
            <p role="alert" className="text-sm text-port-warning">{plan.issues[0] || 'Open the script to write your first scene.'}</p>
            <button type="button" className="port-studio-btn" onClick={() => script(undefined)}>Open script</button>
          </div>
        ) : null
      ) : staleShot ? (
        <div className="flex h-full items-center justify-center p-4 text-sm">{missing}</div>
      ) : (
        <FilmStagePanel
          shot={shot}
          onOpenEditor={() => reviewShot(shot)}
          take={take}
          src={src}
          scenes={filmProject.scenes}
          duration={plan.duration}
          posters={posters}
          position={playback.position}
          read={playback.read}
          activeLook={activeStageLook}
          lookEnabled={stageLookOn}
          onToggleLook={() => setStageLookOn((on) => !on)}
          videoRef={playback.video}
          clipVolume={finishing.shots[shot.sceneId]?.clipVolume ?? 0}
          clipStartSec={finishing.shots[shot.sceneId]?.clipStartSec ?? 0}
          stageMediaRef={stageMediaRef}
          sync={playback.sync}
          error={playback.error}
          setError={playback.setError}
          onTryFiles={onTryFiles}
          previz3d={previz3d}
        />
      ),
    },
    {
      id: 'blocking',
      title: 'Blocking',
      icon: Box,
      badge: blockedShots.size || null,
      content: blockingVisible ? (
        ready && !staleShot ? (
          <FilmPrevizPanel
            scenes={plan.scenes}
            stableIds={stableIds}
            scene={shot}
            previz={previz.previz}
            catalog={catalog}
            problems={previzProblems}
            at={shotFraction}
            frameCamera={frameCamera}
            commit={previz.commit}
            available={previz.available && !dirty}
            busy={previz.busy}
            loop={loopShot}
            onToggleLoop={() => setLoopShot((on) => !on)}
          />
        ) : (
          <p className="text-xs text-port-text-muted">Add timed shots in Script to block them in 3D.</p>
        )
      ) : null,
    },
    {
      id: 'script',
      title: 'Script',
      icon: FileText,
      content: scriptVisible ? (
        <FilmScriptEditor
          key={`${scriptEditReset}:${editRequest?.sequence ?? 0}`}
          editShotId={reading ? editRequest?.id : null}
          body={body}
          onChange={onChange}
          onSave={onSave}
          saving={saving}
          plan={plan}
          shotId={shotId}
          onSelect={script}
          onRehearse={open}
          disabled={disabled}
          dirty={dirty}
        />
      ) : null,
    },
    {
      id: 'timeline',
      title: 'Timeline',
      icon: FilmIcon,
      padless: true,
      content: ready && !staleShot && shot ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <ShotTimeline
            flush
            project={filmProject}
            posters={posters}
            playheadPicture={playheadFrameSrc}
            sections={plan.sections}
            sectionLabel="Scenes"
            cueTracks={plan.tracks}
            fitLabel="Fit the whole film"
            activeSceneId={shot.sceneId}
            songClock={playback.read}
            onSeek={playback.preview}
            onPreview={playback.preview}
            onOpenShot={next => next.sceneId === currentShotId ? reviewShot(next) : select(next)}
            shotName={shotName}
            effectOptions={FILM_EFFECT_OPTIONS}
            onEditShot={finishing.available ? finishing.patchShot : null}
            libraryEl={effectsVisible ? effectsEl : null}
          />
        </div>
      ) : (
        <div className="flex h-full items-center justify-center p-3 text-xs text-port-text-muted">
          Add timed shots in Script to populate the timeline.
        </div>
      ),
    },
    {
      id: 'takes',
      title: 'Takes & Prompt',
      icon: Sparkles,
      badge: choices.length > 0 ? choices.length : null,
      content: ready && !staleShot && shot ? (
        <FilmTakesPromptPanel
          shot={shot}
          take={take}
          choices={choices}
          savedFinishing={finishing.shots[shot.sceneId]}
          onPatchFinishing={finishing.available ? finishing.patchShot : null}
          changeTakes={changeTakes}
          onTryFiles={onTryFiles}
          onUseDefault={disabled ? null : setDefaultTake}
          onKeep={disabled || keeping ? null : keepTake}
          onGenerate={onGenerate}
          generateBlocked={generateBlocked}
          promptContext={{
            title, worldStyle, cast: promptCast,
            savedPrompt: finishing.shots[shot.sceneId]?.prompt,
            onOpen: () => setPromptOpened(true),
            onSavePrompt: (value) => finishing.patchShot(shot.sceneId, { prompt: value }),
          }}
          onReview={disabled ? null : reviewTake}
        />
      ) : (
        <p className="text-xs text-port-text-muted">Select a shot to audition takes or craft a visual prompt.</p>
      ),
    },
    {
      id: 'effects',
      title: 'Effects',
      icon: Zap,
      badge: totalEffects || null,
      padless: true,
      content: effectsVisible ? (
        ready && !staleShot && shot ? (
          <div ref={setEffectsEl} className="h-full overflow-y-auto" />
        ) : (
          <p className="p-3 text-xs text-port-text-muted">
            Select a timed shot to add start/end transitions, wipes, fades, or mid-shot effects.
          </p>
        )
      ) : null,
    },
    {
      id: 'look',
      title: 'Film Look',
      icon: Aperture,
      badge: lookActive ? 'On' : null,
      content: lookVisible ? (
        <FilmLookStudioPanel
          project={filmProject}
          shot={shot}
          posters={posters}
          playheadFrameSrc={playheadFrameSrc}
          finishing={finishing}
        />
      ) : null,
    },
    {
      id: 'cast',
      title: 'Cast',
      icon: Users,
      content: <FilmCastPane workId={workId} title={title} loaded={castLoaded} onLoad={onLoadCast} />,
    },
    {
      id: 'soundtrack',
      title: 'Soundtrack',
      icon: Music,
      badge: soundtrack.tracks.length || null,
      content: <FilmSoundtrackPanel soundtrack={soundtrack} missing={missingTracks} speakers={speakers} scriptDirty={dirty} voiceStale={voiceStatus === 'stale'} onLengthenShot={lengthenShot} />,
    },
    {
      id: 'guide',
      title: 'Guide',
      icon: BookOpen,
      content: <FilmGuidePanel />,
    },
    {
      id: 'development',
      title: 'Development',
      icon: FolderOpen,
      badge: development.artifacts.length || null,
      padless: true,
      content: (
        <FilmDevelopmentPanel
          workId={workId}
          title={title}
          development={development}
          plan={plan}
          shotId={shot?.sceneId ?? shotId ?? null}
          drafts={drafts}
          activeDraftId={activeDraftId}
        />
      ),
    },
  ];

  // The audio elements live outside the dock so hiding a panel never stops them.
  return (
    <>
      <DockWorkspace
        layout={dockLayout}
        onLayoutChange={onDockLayoutChange}
        panels={panels}
        ariaLabel="Film editor workspace"
        className="flex-1 min-h-0"
      />
      {reviewing && shot && !reading && (
        <FilmShotEditor key={shot.sceneId} frameAspect={finishing.frame?.aspect} shot={shot} scenes={filmProject.scenes} choices={choices}
          onClose={() => setReviewing(false)} onSelect={select} onChoose={choose} onTryFiles={onTryFiles}
          onKeep={disabled || keeping ? null : keepTake}
          onEditText={() => { setReviewing(false); editShot(shot.sceneId); }}
          onSave={onSave} dirty={dirty} busy={saving || disabled} />
      )}
      {audioUrl && (
        <audio
          ref={playback.voice}
          src={audioUrl}
          preload="auto"
          onLoadedMetadata={(e) => playback.sync(e.currentTarget, 0)}
          onError={() => playback.setError('This recording could not be opened.')}
        >
          <track kind="captions" />
        </audio>
      )}
      {soundtrack.tracks.map((track) => (
        <audio
          key={`${track.role}:${track.filename}`}
          data-soundtrack={track.role}
          ref={(element) => {
            if (!element) return;
            element.volume = track.gain;
            element.muted = track.muted;
            playback.trackMedia.current.set(track.role, element);
          }}
          src={trackAudioUrl(track.filename)}
          preload="auto"
          onLoadedMetadata={(e) => playback.syncTrack(e.currentTarget, track)}
          onError={() => playback.failTrack(track.filename)}
        >
          <track kind="captions" />
        </audio>
      ))}
    </>
  );
}

function activateInTree(node, paneId, tabId) {
  if (!node) return node;
  if (node.type === 'pane') {
    if (node.id !== paneId) return node;
    const { folded: _f, collapsed: _c, ...rest } = node;
    return { ...rest, activeTab: tabId };
  }
  const children = node.children.map((c) => activateInTree(c, paneId, tabId));
  return { ...node, children };
}
