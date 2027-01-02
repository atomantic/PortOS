// Stage preview and Guide panels, split out of FilmWorkspace.jsx.

import { filmShotLabel } from './filmShotLabel.js';
import { useCallback, useMemo, useRef } from 'react';
import { formatDurationSec } from '../../lib/formatters.js';
import { Box, ChevronLeft, ChevronRight, Orbit, Pause, Play } from '../icons';
import FilmLookFrame from '../media/FilmLookFrame.jsx';
import { FILM_FPS, frameRatio } from '../../../../server/lib/film/filmFrame.js';
import CutEffectOverlay from './CutEffectOverlay.jsx';
import { shotEdgePosters } from './filmTakes.js';
import PreviewFilmLook from '../musicVideo/PreviewFilmLook.jsx';
import TransitionGlitch from '../musicVideo/TransitionGlitch.jsx';
import FilePickerButton from '../ui/FilePickerButton';
import { ScriptLines } from './FilmScriptEditor';
import FilmOrbitBar from './stage/FilmOrbitBar.jsx';
import FilmShotTextOverlay from './stage/FilmShotTextOverlay.jsx';
import FilmStagePicture from './stage/FilmStagePicture.jsx';
import FilmPrevizView from './FilmPrevizView.jsx';

const time = formatDurationSec;

export function FilmGuidePanel() {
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

const transportButton = 'port-studio-btn min-h-[44px] min-w-[44px] justify-center';

// One column shows either the picture or the Timeline, so the Stage carries its own transport there (#27405).
// It drives the same playback as the Timeline: one clock, one playing state.
function StageTransport({ shot, scenes, duration, position, read, preview, onSelectShot }) {
  const index = scenes.findIndex((item) => item.sceneId === shot.sceneId);
  const previous = scenes[index - 1];
  const next = scenes[index + 1];
  const action = position.playing ? 'Pause' : 'Play';
  return (
    <div role="group" aria-label="Stage transport" className="hidden shrink-0 items-center justify-center gap-2 border-t border-port-border/60 px-2 py-1 in-data-[dock-single-column]:flex">
      <button type="button" className={transportButton} disabled={!previous} onClick={() => onSelectShot(previous)} aria-label="Previous shot" title="Previous shot">
        <ChevronLeft size={18} aria-hidden="true" />
      </button>
      <button type="button" className={`${transportButton} port-studio-btn-primary`} onClick={() => preview(read().t, !position.playing)} aria-label={action} title={action}>
        {position.playing ? <Pause size={18} aria-hidden="true" /> : <Play size={18} aria-hidden="true" />}
      </button>
      <button type="button" className={transportButton} disabled={!next} onClick={() => onSelectShot(next)} aria-label="Next shot" title="Next shot">
        <ChevronRight size={18} aria-hidden="true" />
      </button>
      <output aria-label="Stage playhead time" aria-live="off" className="font-mono text-xs tabular-nums text-port-text">
        {time(position.t)} / {time(duration)}
      </output>
    </div>
  );
}

export function FilmStagePanel({
  shot, take, src, nextShot, nextTake, nextStartSec, scenes, duration, takeSeconds = null, position, read, onOpenEditor,
  activeLook, lookEnabled, onToggleLook, textEffect, frameAspect,
  preview, onSelectShot, videoRef, stillRef, stageMediaRef, sync, error, setError, onTryFiles, previz3d, clipVolume = 0, clipStartSec = 0, speedFps = 0, reversed = false, mirrored = false, onClipLength = null, fileState = null, onChooseTake,
}) {
  const figureRef = useRef(null);
  const clock = useMemo(() => ({ read, playing: position.playing }), [read, position.playing]);
  const frameAt = useCallback(() => read().t * FILM_FPS, [read]);
  const edges = useMemo(() => shotEdgePosters(scenes, shot, take, src, takeSeconds), [scenes, shot, take, src, takeSeconds]);
  // `fileState` explains a picture that did not open. One on another machine plays from there, so by itself it is no error.
  const missingText = fileState && (fileState === 'elsewhere'
    ? `The file of take "${take.name}" is only on another machine and could not be opened from there.`
    : `The file of take "${take.name}" is missing.`);
  const hasAnyLook = Boolean(activeLook);
  const ratio = frameRatio(frameAspect);
  const transport = <StageTransport shot={shot} scenes={scenes} duration={duration} position={position} read={read} preview={preview} onSelectShot={onSelectShot} />;

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-port-bg/30">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-port-border/60 px-2.5 py-1 text-[11px] text-port-text-muted">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono font-semibold text-port-accent" title={shot.sceneId}>
            S{shot.section} · {filmShotLabel(shot)}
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
              <button type="button" className={`port-studio-btn px-1.5 ${previz3d.orbit ? 'port-studio-btn-primary' : ''}`} aria-pressed={previz3d.orbit} title="Look around the set; drag a person to move them" onClick={() => previz3d.setOrbit(!previz3d.orbit)}>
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
              orbitRef={previz3d.directing.orbitRef}
              actorHandle={previz3d.directing.actorHandle}
              onBuildShot={previz3d.onBuildShot}
              frameAspect={previz3d.frameAspect}
            />
          </div>
          {previz3d.orbit && <FilmOrbitBar view={previz3d.directing.keepView} />}
          {transport}
          <div className="max-h-28 shrink-0 overflow-y-auto border-t border-port-border/60 px-3 py-2">
            <ScriptLines shot={shot} compact />
          </div>
        </>
      ) : src ? (
        <>
          <div ref={stageMediaRef} className="grid min-h-0 flex-1 place-items-center [container-type:size]">
            <div className="relative flex min-h-0 flex-col overflow-hidden bg-black ring-1 ring-port-border"
              style={{ aspectRatio: ratio, width: `min(100cqw, 100cqh * ${ratio})` }}>
              <FilmLookFrame
                look={lookEnabled ? activeLook : null}
                frame={Math.round(position.t * FILM_FPS)}
                frameAt={frameAt}
                playing={position.playing}
                className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
              >
                <figure ref={figureRef} data-preview-picture className="relative flex h-full w-full items-center justify-center">
                  <FilmStagePicture
                    scenes={scenes} shot={shot} take={take} src={src} playing={position.playing}
                    nextShot={nextShot} nextTake={nextTake} nextStartSec={nextStartSec}
                    videoRef={videoRef} stillRef={stillRef} clipVolume={clipVolume} clipStartSec={clipStartSec} speedFps={speedFps} reversed={reversed} mirrored={mirrored}
                    onClipLength={onClipLength} sync={sync} setError={setError} clock={clock}
                  />
                </figure>
                <TransitionGlitch scenes={scenes} figureRef={figureRef} clock={clock} posters={edges.last} time={position.t} endSec={duration} fps={FILM_FPS} />
                <CutEffectOverlay scenes={scenes} figureRef={figureRef} posters={edges.first} endPosters={edges.last} clock={clock} time={position.t} endSec={duration} fps={FILM_FPS} />
              </FilmLookFrame>
              {textEffect && <FilmShotTextOverlay effect={textEffect} startSec={shot.startSec} endSec={shot.endSec}
                clock={clock} time={position.playing ? null : position.t} aspect={frameAspect} />}
            </div>
          </div>
          {transport}
          <div className="max-h-28 shrink-0 overflow-y-auto border-t border-port-border/60 px-3 py-2">
            <ScriptLines shot={shot} compact />
          </div>
        </>
      ) : (
        <>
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
          {transport}
        </>
      )}

      {position.buffering && !error && (
        <p role="status" className="port-media-overlay pointer-events-none absolute bottom-2 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded px-3 py-1 text-xs">
          Buffering preview…
        </p>
      )}
      {error && (
        <p role="alert" className="shrink-0 border-t border-port-error/40 bg-port-error/10 px-3 py-1 text-xs text-port-error">
          {missingText ?? error}
          {missingText && <button type="button" className="port-studio-btn ml-2" onClick={onChooseTake}>Choose another take</button>}
        </p>
      )}
    </div>
  );
}

