import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useWebVttTrack } from './useWebVttTrack.js';

function assignRef(ref, value) {
  if (!ref) return;
  if (typeof ref === 'function') ref(value);
  else ref.current = value;
}

function useMergedMediaRef(forwardedRef) {
  const internalRef = useRef(null);
  const setRef = useCallback((node) => {
    internalRef.current = node;
    assignRef(forwardedRef, node);
  }, [forwardedRef]);
  return { internalRef, setRef };
}

function plainTranscriptText({ captions, cues }) {
  if (Array.isArray(cues) && cues.length > 0) {
    return cues.map((cue) => String(cue?.text ?? '').trim()).filter(Boolean).join('\n');
  }
  return typeof captions === 'string' ? captions.trim() : '';
}

function useActiveCueText(mediaRef, enabled, fallbackText) {
  const [activeText, setActiveText] = useState('');

  useEffect(() => {
    const media = mediaRef.current;
    if (!enabled || !media || !media.textTracks) {
      setActiveText('');
      return undefined;
    }

    const readActive = () => {
      const tracks = media.textTracks;
      const lines = [];
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i];
        if (track.kind !== 'captions' && track.kind !== 'subtitles') continue;
        const active = track.activeCues;
        if (!active) continue;
        for (let j = 0; j < active.length; j += 1) {
          const text = String(active[j]?.text ?? '').trim();
          if (text) lines.push(text);
        }
      }
      setActiveText(lines.join('\n'));
    };

    const tracks = media.textTracks;
    const attached = [];
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      if (typeof track?.addEventListener === 'function') {
        track.addEventListener('cuechange', readActive);
        attached.push(track);
      }
    }
    readActive();
    return () => {
      for (const track of attached) {
        track.removeEventListener('cuechange', readActive);
      }
    };
  }, [mediaRef, enabled, fallbackText]);

  return activeText || fallbackText;
}

/**
 * Shared `<video>` wrapper that wires valid WebVTT `<track kind="captions">`
 * elements when caption text, cues, or a `.vtt` URL exists and omits empty
 * sourceless `<track>` stubs otherwise.
 */
export function CaptionedVideo({
  ref,
  captions,
  cues,
  captionSrc,
  captionLang = 'en',
  captionLabel = 'English captions',
  captionDefault = true,
  duration,
  mediaAlternativeLabel,
  showUnavailableNotice = false,
  wrapperClassName,
  onLoadedMetadata,
  children,
  ...videoProps
}) {
  const { setRef } = useMergedMediaRef(ref);
  const [measuredDuration, setMeasuredDuration] = useState(null);
  const { trackSrc } = useWebVttTrack({
    src: captionSrc,
    cues,
    text: captions,
    duration: duration ?? measuredDuration,
  });

  const handleLoadedMetadata = useCallback((event) => {
    const sec = event.currentTarget?.duration;
    if (Number.isFinite(sec) && sec > 0) setMeasuredDuration(sec);
    onLoadedMetadata?.(event);
  }, [onLoadedMetadata]);

  const a11yProps = mediaAlternativeLabel
    ? {
        'aria-label': videoProps['aria-label'] || mediaAlternativeLabel,
        'aria-description': videoProps['aria-description'] || mediaAlternativeLabel,
      }
    : {};

  const videoEl = (
    <video
      ref={setRef}
      {...videoProps}
      {...a11yProps}
      onLoadedMetadata={handleLoadedMetadata}
    >
      {trackSrc ? (
        <track
          kind="captions"
          src={trackSrc}
          srcLang={captionLang}
          label={captionLabel}
          default={captionDefault || undefined}
        />
      ) : null}
      {children}
    </video>
  );

  const renderUnavailable = showUnavailableNotice && !trackSrc && !mediaAlternativeLabel && !videoProps.muted;
  if (!renderUnavailable) return videoEl;

  return (
    <div className={wrapperClassName}>
      {videoEl}
      <p className="mt-1 text-[11px] text-port-text-muted">Captions unavailable</p>
    </div>
  );
}

/**
 * Shared `<audio>` wrapper that wires valid WebVTT `<track kind="captions">`
 * elements when caption text, cues, or a `.vtt` URL exists, supports an
 * optional toggleable transcript panel (since browsers do not render visual
 * `<track>` overlays on `<audio>`), and omits sourceless `<track>` stubs.
 */
export function CaptionedAudio({
  ref,
  captions,
  cues,
  captionSrc,
  captionLang = 'en',
  captionLabel = 'English captions',
  captionDefault = true,
  duration,
  mediaAlternativeLabel,
  showTranscriptToggle = false,
  showUnavailableNotice = false,
  wrapperClassName,
  onLoadedMetadata,
  children,
  ...audioProps
}) {
  const { internalRef, setRef } = useMergedMediaRef(ref);
  const [measuredDuration, setMeasuredDuration] = useState(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const panelId = useId();

  const { trackSrc } = useWebVttTrack({
    src: captionSrc,
    cues,
    text: captions,
    duration: duration ?? measuredDuration,
  });

  const fallbackTranscript = useMemo(() => plainTranscriptText({ captions, cues }), [captions, cues]);
  const liveTranscript = useActiveCueText(internalRef, transcriptOpen && Boolean(trackSrc), fallbackTranscript);

  const handleLoadedMetadata = useCallback((event) => {
    const sec = event.currentTarget?.duration;
    if (Number.isFinite(sec) && sec > 0) setMeasuredDuration(sec);
    onLoadedMetadata?.(event);
  }, [onLoadedMetadata]);

  const a11yProps = mediaAlternativeLabel
    ? {
        'aria-label': audioProps['aria-label'] || mediaAlternativeLabel,
        'aria-description': audioProps['aria-description'] || mediaAlternativeLabel,
      }
    : {};

  const audioEl = (
    <audio
      ref={setRef}
      {...audioProps}
      {...a11yProps}
      onLoadedMetadata={handleLoadedMetadata}
    >
      {trackSrc ? (
        <track
          kind="captions"
          src={trackSrc}
          srcLang={captionLang}
          label={captionLabel}
          default={captionDefault || undefined}
        />
      ) : null}
      {children}
    </audio>
  );

  const canToggleTranscript = showTranscriptToggle && Boolean(fallbackTranscript);
  const renderUnavailable = showUnavailableNotice && !trackSrc && !mediaAlternativeLabel && !audioProps.muted;

  if (!canToggleTranscript && !renderUnavailable) return audioEl;

  return (
    <div className={wrapperClassName || 'space-y-1.5'}>
      {audioEl}
      <div className="flex flex-wrap items-center gap-2">
        {canToggleTranscript ? (
          <button
            type="button"
            onClick={() => setTranscriptOpen((open) => !open)}
            aria-expanded={transcriptOpen}
            aria-controls={panelId}
            className="text-[11px] text-port-accent hover:underline"
          >
            {transcriptOpen ? 'Hide captions' : 'Captions'}
          </button>
        ) : null}
        {renderUnavailable ? (
          <span className="text-[11px] text-port-text-muted">Captions unavailable</span>
        ) : null}
      </div>
      {canToggleTranscript && transcriptOpen ? (
        <div
          id={panelId}
          className="rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-port-text whitespace-pre-wrap break-words"
        >
          {liveTranscript}
        </div>
      ) : null}
    </div>
  );
}
