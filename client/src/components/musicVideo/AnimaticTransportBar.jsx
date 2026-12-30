import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Captions, Music, Pause, Play, Scissors, Volume2, VolumeX } from '../icons';
import { formatDurationSec, formatTimecode } from '../../lib/formatters.js';
import { sceneShotName } from '../../lib/musicVideoStages.js';
import { MUSIC_VIDEO_CUT_EFFECT_LABELS } from '../../../../server/lib/musicVideo/musicVideoCutEffects.js';
import ShotStepper from './shot/ShotStepper.jsx';
import FrameStepper from './FrameStepper.jsx';
import PreviewFilmLook from './PreviewFilmLook.jsx';

const iconButton = 'port-studio-btn min-w-7 shrink-0 px-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11';

// Native controls can only scrub one audio file. This bar spans both without exposing a second play button.
function FilmScrub({ transport, songRef }) {
  const { cold, position, durationSec, playing, toggle, seekTo } = transport;
  const id = useId();
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const adjust = (level, silent) => {
    setVolume(level);
    setMuted(silent);
    for (const media of [songRef.current, cold.audioRef.current]) {
      if (media) {
        media.volume = level;
        media.muted = silent;
      }
    }
  };
  const action = playing ? 'Pause preview' : 'Play preview';
  const volumeAction = muted ? 'Unmute preview' : 'Mute preview';
  const elapsed = formatDurationSec(position);
  const total = formatDurationSec(durationSec);
  return (
    <div data-preview-scrub role="group" aria-label="Preview playback" className="@container flex min-w-0 items-center gap-1.5 text-xs text-port-text">
      <button type="button" aria-label={action} title={action} className={iconButton} onClick={toggle}>
        {playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
      </button>
      <output className="whitespace-nowrap tabular-nums" aria-label="Preview position" aria-live="off">{elapsed} / {total}</output>
      <label htmlFor={id} className="sr-only">Preview time</label>
      <input type="range" id={id} value={position} min={0} max={durationSec} step={0.001}
        aria-valuetext={`${elapsed} of ${total}`} onChange={e => seekTo(e.target.valueAsNumber)}
        className="h-7 min-w-0 flex-1 cursor-pointer accent-port-accent pointer-coarse:h-11" />
      <button type="button" className={iconButton} aria-label={volumeAction} title={volumeAction} onClick={() => adjust(volume || 1, !muted)}>
        {muted ? <VolumeX size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
      </button>
      <label htmlFor={`${id}-volume`} className="sr-only">Preview volume</label>
      <input id={`${id}-volume`} type="range" min={0} max={1} step={0.01} value={muted ? 0 : volume}
        onChange={e => adjust(e.target.valueAsNumber, e.target.valueAsNumber === 0)}
        className="hidden h-7 w-16 cursor-pointer accent-port-accent @min-[23rem]:block pointer-coarse:h-11" />
    </div>
  );
}

/** The animatic's film-time navigation, frame capture, look, lyrics and audio sources. */
export default function AnimaticTransportBar({ project, audioUrl, playback, captureFrame }) {
  const {
    audioRef, transport, number,
    lyricsOn, setLyricsOn, lookOn, toggleLook, lookAvailable,
    documentVariant, composite, film, fps,
    lyricsAvailable, cardOnly, cardOverWords, lyricLayer, cardLayer,
    outro, cold, stepped, seekTo, stepFrame, editShot,
    shot, picture, timed, filmGap, filmClip, filmCutEffect, label,
  } = playback;

  const cardInFrame = cold.active || !lyricLayer.overlay;
  const hasOpening = cold.seconds > 0;
  const { position, durationSec } = transport;
  const shotStart = shot ? shot.startSec + (cold.active ? 0 : cold.seconds) : 0;
  const cueLabel = Number.isInteger(cold.seconds) ? formatDurationSec(cold.seconds) : formatTimecode(cold.seconds);
  const songLabel = film ? 'Song for the film preview' : composite || documentVariant ? 'Song for the composition preview' : 'Song for the storyboard animatic';
  const showFallbackLabel = !film && !cardInFrame && shot && !picture?.referenceImageId && !picture?.videoHistoryId;

  return (
    <>
      <div data-preview-controls className="space-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="min-w-0 basis-full text-[11px] text-port-text-muted @min-[32rem]/mv-preview:flex-1 @min-[32rem]/mv-preview:basis-auto">
            {shot && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <ShotStepper scenes={hasOpening ? transport.shots : timed} time={position} onSeek={seekTo} onEditShot={editShot} keys precise={hasOpening} />
                <span className="tabular-nums">{formatDurationSec(shotStart)}</span>
                {film && (filmGap || filmClip) && (
                  <span>{filmGap ? 'No shot here' : `${filmClip.quality === 'final' ? 'Final' : 'Preview'} render${filmClip.stale ? ', out of date' : ''}`}</span>
                )}
                {filmCutEffect && (
                  <span>{`${MUSIC_VIDEO_CUT_EFFECT_LABELS[filmCutEffect.style]} (drawn in cuts)`}</span>
                )}
              </div>
            )}
            {stepped && !cold.active && (
              <p data-testid="animatic-stepped-note">Stepped: the final holds frames</p>
            )}
            {showFallbackLabel && (
              <p className="line-clamp-2 break-words">
                <span className="font-medium text-port-text">{label}</span>{shot.visualIntent ? ` · ${shot.visualIntent}` : ''}
              </p>
            )}
            {lyricLayer.needsAnalysis && (
              <p>
                {cardOnly ? 'The title card appears' : 'The lyrics appear'} here after the song is analyzed.{' '}
                <Link to={`/music-video/${encodeURIComponent(project.id)}/setup#mv-analyze`} className="text-port-accent hover:underline">Open the Song step</Link>
              </p>
            )}
            {(cardOnly || lyricsOn) && lyricLayer.failed && (
              <p role="alert" className="text-port-error">{cardOnly ? 'The title card' : 'The lyrics'} could not be drawn over the animatic.</p>
            )}
            {cardOverWords && cardLayer.failed && !lyricLayer.failed && (
              <p role="alert" className="text-port-error">The title card could not be drawn over the animatic.</p>
            )}
          </div>
          {hasOpening && (
            <button type="button" onClick={() => seekTo(cold.seconds)}
              title="Jump to the start of the song" className="port-studio-btn shrink-0 tabular-nums pointer-coarse:min-h-11">
              <Music size={14} aria-hidden="true" /> Song at {cueLabel}
            </button>
          )}
          {outro.seconds > 0 && (
            <button
              type="button"
              onClick={() => {
                if (outro.active) { outro.stop(); return; }
                transport.pause();
                outro.start();
              }}
              aria-pressed={outro.active}
              title={`The ending that plays for ${outro.seconds}s after the song`}
              className={`flex min-h-[44px] shrink-0 items-center gap-1 rounded border px-2 text-xs pointer-fine:sm:min-h-0 sm:py-1 ${outro.active ? 'border-port-accent text-port-accent' : 'border-port-border text-port-text-muted'}`}
            >
              <Scissors size={14} aria-hidden="true" /> Ending
            </button>
          )}
          {lookAvailable && <PreviewFilmLook enabled={lookOn} onToggle={toggleLook} />}
          {lyricsAvailable && (
            <button
              type="button"
              onClick={() => setLyricsOn((on) => !on)}
              aria-pressed={lyricsOn}
              className={`flex min-h-[44px] shrink-0 items-center gap-1 rounded border px-2 text-xs pointer-fine:sm:min-h-0 sm:py-1 ${lyricsOn ? 'border-port-accent text-port-accent' : 'border-port-border text-port-text-muted'}`}
            >
              <Captions size={14} aria-hidden="true" /> Lyrics
            </button>
          )}
        </div>
        {shot && (
          <FrameStepper
            time={position}
            fps={fps}
            maxSec={hasOpening ? durationSec : Number(project.audioAnalysis?.durationSec) || null}
            onSeek={stepFrame}
            capture={captureFrame}
            label={[project.name, shot ? sceneShotName(shot, { number }) : null].filter(Boolean).join(' · ')}
            keys
          />
        )}
      </div>
      {hasOpening && <FilmScrub transport={transport} songRef={audioRef} />}
      <audio
        ref={audioRef}
        src={audioUrl}
        controls={!hasOpening}
        data-preview-scrub={hasOpening ? undefined : true}
        preload={hasOpening ? 'auto' : 'metadata'}
        aria-label={songLabel}
        className={hasOpening ? 'hidden' : 'w-full'}
        {...transport.songEvents}
      />
      {hasOpening && (
        <audio ref={cold.audioRef} preload="auto" aria-label="Sound before the song" className="hidden" {...cold.events} />
      )}
    </>
  );
}
