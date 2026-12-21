// Stage preview and Guide panels, split out of FilmWorkspace.jsx.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatDurationSec } from '../../lib/formatters.js';
import { noPointerFocusSurfaceProps } from '../../lib/a11yKeyboard.js';
import { Box, Orbit } from '../icons';
import FilmLookFrame from '../media/FilmLookFrame.jsx';
import CutEffectOverlay from './CutEffectOverlay.jsx';
import PreviewFilmLook from '../musicVideo/PreviewFilmLook.jsx';
import TransitionGlitch from '../musicVideo/TransitionGlitch.jsx';
import WipeOverlay from '../musicVideo/WipeOverlay.jsx';
import FilePickerButton from '../ui/FilePickerButton';
import { ScriptLines } from './FilmScriptEditor';
import FilmPrevizView from './FilmPrevizView.jsx';

const time = formatDurationSec;
const FILM_FPS = 24;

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


export function FilmStagePanel({
  shot, take, src, scenes, duration, posters, position, read, onOpenEditor,
  activeLook, lookEnabled, onToggleLook,
  videoRef, stageMediaRef, sync, error, setError, onTryFiles, previz3d, clipVolume = 0, clipStartSec = 0, mirrored = false, onClipLength = null,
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
                    style={mirrored ? { transform: 'scaleX(-1)' } : undefined}
                    aria-label={take.name}
                    onLoadedMetadata={(e) => { e.currentTarget.volume = clipVolume; onClipLength?.(src, e.currentTarget.duration); sync(e.currentTarget, shot.startSec - clipStartSec); }}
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
                    style={mirrored ? { transform: 'scaleX(-1)' } : undefined}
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

