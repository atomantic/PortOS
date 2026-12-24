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

function resolveTranscriptText({ transcript, cues }) {
  if (typeof transcript === 'string' && transcript.trim()) {
    return transcript.trim();
  }
  if (Array.isArray(cues) && cues.length > 0) {
    return cues.map((cue) => String(cue?.text ?? '').trim()).filter(Boolean).join('\n');
  }
  return '';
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

function TextAlternativeControls({
  canToggleTranscript,
  transcriptOpen,
  onToggleTranscript,
  transcriptLabel,
  panelId,
  panelText,
  renderUnavailable,
}) {
  const label = transcriptLabel || 'Transcript';
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {canToggleTranscript ? (
          <button
            type="button"
            onClick={onToggleTranscript}
            aria-expanded={transcriptOpen}
            aria-controls={panelId}
            className="text-[11px] text-port-accent hover:underline"
          >
            {transcriptOpen ? `Hide ${label.toLowerCase()}` : label}
          </button>
        ) : null}
        {renderUnavailable ? (
          <span className="text-[11px] text-port-text-muted">Captions unavailable</span>
        ) : null}
      </div>
      {canToggleTranscript && transcriptOpen ? (
        <div
          id={panelId}
          role="region"
          aria-label={label}
          className="rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-port-text"
        >
          <p className="mb-0.5 text-[10px] uppercase tracking-wider text-port-text-muted">{label}</p>
          <p className="whitespace-pre-wrap break-words">{panelText}</p>
        </div>
      ) : null}
    </>
  );
}

/**
 * Shared `<video>` wrapper that wires valid WebVTT `<track kind="captions">`
 * elements ONLY when an explicit `.vtt` URL (`captionSrc`) or validated timed
 * `cues` exist. Untimed text alternatives (`transcript`) are rendered
 * separately as a labeled panel when `showTranscriptToggle` is enabled and
 * never fabricated into a caption track.
 */
export function CaptionedVideo({
  ref,
  cues,
  captionSrc,
  captionLang = 'en',
  captionLabel = 'English captions',
  captionDefault = false,
  transcript,
  transcriptLabel = 'Transcript',
  mediaAlternativeLabel,
  showTranscriptToggle = false,
  showUnavailableNotice = false,
  wrapperClassName,
  children,
  ...videoProps
}) {
  const { internalRef, setRef } = useMergedMediaRef(ref);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const panelId = useId();

  const { trackSrc } = useWebVttTrack({
    src: captionSrc,
    cues,
  });

  const fallbackTranscript = useMemo(
    () => resolveTranscriptText({ transcript, cues }),
    [transcript, cues],
  );
  const useLiveCues = transcriptOpen && Boolean(trackSrc) && !transcript;
  const panelText = useActiveCueText(internalRef, useLiveCues, fallbackTranscript);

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

  const canToggleTranscript = showTranscriptToggle && Boolean(fallbackTranscript);
  const renderUnavailable = showUnavailableNotice && !trackSrc && !mediaAlternativeLabel && !videoProps.muted;
  if (!canToggleTranscript && !renderUnavailable) return videoEl;

  return (
    <div className={wrapperClassName || 'space-y-1.5'}>
      {videoEl}
      <TextAlternativeControls
        canToggleTranscript={canToggleTranscript}
        transcriptOpen={transcriptOpen}
        onToggleTranscript={() => setTranscriptOpen((open) => !open)}
        transcriptLabel={transcriptLabel}
        panelId={panelId}
        panelText={panelText}
        renderUnavailable={renderUnavailable}
      />
    </div>
  );
}

/**
 * Shared `<audio>` wrapper that wires valid WebVTT `<track kind="captions">`
 * elements ONLY when an explicit `.vtt` URL (`captionSrc`) or validated timed
 * `cues` exist. Untimed supplied text (`transcript`, such as a heard
 * transcript, script, or lyrics) is displayed separately via a clearly labeled
 * toggleable panel when `showTranscriptToggle` is enabled and never fabricated
 * into a caption track.
 */
export function CaptionedAudio({
  ref,
  cues,
  captionSrc,
  captionLang = 'en',
  captionLabel = 'English captions',
  captionDefault = false,
  transcript,
  transcriptLabel = 'Transcript',
  mediaAlternativeLabel,
  showTranscriptToggle = false,
  showUnavailableNotice = false,
  wrapperClassName,
  children,
  ...audioProps
}) {
  const { internalRef, setRef } = useMergedMediaRef(ref);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const panelId = useId();

  const { trackSrc } = useWebVttTrack({
    src: captionSrc,
    cues,
  });

  const fallbackTranscript = useMemo(
    () => resolveTranscriptText({ transcript, cues }),
    [transcript, cues],
  );
  const useLiveCues = transcriptOpen && Boolean(trackSrc) && !transcript;
  const panelText = useActiveCueText(internalRef, useLiveCues, fallbackTranscript);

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
      <TextAlternativeControls
        canToggleTranscript={canToggleTranscript}
        transcriptOpen={transcriptOpen}
        onToggleTranscript={() => setTranscriptOpen((open) => !open)}
        transcriptLabel={transcriptLabel}
        panelId={panelId}
        panelText={panelText}
        renderUnavailable={renderUnavailable}
      />
    </div>
  );
}
