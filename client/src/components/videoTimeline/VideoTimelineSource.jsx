// The source monitor: plays one take of the library, marks In and Out on it, and cuts that range into the timeline at the playhead.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, FastForward, Pause, Play, Rewind, X } from '../icons';
import { NumberField } from './VideoTimelineInspector';
import VideoTimelineSourceDialogue from './VideoTimelineSourceDialogue';
import VideoTimelineSourcePreview from './VideoTimelineSourcePreview';
import useSourceTransport from './useSourceTransport';
import useKeyCapture from '../../hooks/useKeyCapture';
import useMounted from '../../hooks/useMounted';
import useSwapFocus from '../../hooks/useSwapFocus';
import useVideoFrame from '../../hooks/useVideoFrame.js';
import { formatTimecode } from '../../lib/formatters';
import { segmentLabel } from '../../lib/videoTimelineModel';
import { resolveSourceRange, sourceFps, sourceLengthSec } from '../../lib/videoTimelineSource.js';

const ICON_BUTTON = 'inline-flex min-h-9 min-w-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center justify-center rounded border border-port-border bg-port-card text-port-text hover:border-port-accent disabled:opacity-40';

/** Owns the per-frame timecode and scrubber so playback frames do not re-render the monitor root or dialogue list. */
function VideoTimelineSourceReadout({ videoRef, fps, grid, lengthSec, sourceKey, matchedSec, onSeek, registerMarkFrame, children }) {
  const { frame, markFrame } = useVideoFrame(videoRef, grid, sourceKey);
  useEffect(() => registerMarkFrame(markFrame), [registerMarkFrame, markFrame]);
  const positionSec = frame / grid;

  return (
    <>
      <p className="tabular-nums">
        Source time <span className="font-mono text-port-text">{formatTimecode(positionSec)}</span> / {lengthSec == null ? 'unknown' : formatTimecode(lengthSec)}
        {fps && ` · frame ${frame}`}
      </p>
      {matchedSec != null && (
        <p>Opened from {formatTimecode(matchedSec)} in the cut. The time above is the take’s own, for reading only: moving here does not change the cut.</p>
      )}
      <div>
        <input
          type="range"
          aria-label="Source position"
          aria-valuetext={formatTimecode(positionSec)}
          min={0}
          max={lengthSec ?? 0}
          step={fps ? 1 / fps : 0.01}
          value={positionSec}
          disabled={lengthSec == null}
          onChange={(event) => onSeek(Number(event.target.value))}
          className="w-full pointer-coarse:min-h-11"
        />
        {children}
      </div>
    </>
  );
}

/**
 * `source` comes from `useSourceMonitor`. Give it a `key` of the take's id: the length read from the file, a failed
 * load and an open preview all belong to one take. `onStart` stops everything else that plays.
 */
export default function VideoTimelineSource({ source, onMark, onClose, onStart, playersRef, playheadRef, sourceEdit, metaFor, onLoadSaved }) {
  const { clip } = source;
  const sectionRef = useRef(null);
  const videoRef = useRef(null);
  const [measuredSec, setMeasuredSec] = useState(null);
  const [failed, setFailed] = useState(false);
  const [pictureOnly, setPictureOnly] = useState(false);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  // `{ text, error, outdated }` of the last preview or apply.
  const [notice, setNotice] = useState(null);
  const mounted = useMounted();
  const planRef = useRef(null);
  const planButtonRef = useSwapFocus(plan !== null);
  const lastModeRef = useRef('insert');

  const fps = sourceFps(clip);
  const lengthSec = sourceLengthSec(clip, measuredSec);
  const { rate, grid, position, seek, step, shuttle, toggle, stop, registerMarkFrame } = useSourceTransport({
    videoRef, fps, lengthSec, sourceKey: clip.id, onStart,
  });
  const dialogueSource = useMemo(() => ({
    id: clip.id,
    durationSec: failed ? null : lengthSec,
    fps,
    cues: clip.captionCues,
    captionSrc: clip.captionSrc,
  }), [clip.id, failed, lengthSec, fps, clip.captionCues, clip.captionSrc]);
  const name = segmentLabel({ type: 'clip' }, clip);
  const request = { clip, measuredSec, inSec: source.inSec, outSec: source.outSec, pictureOnly };
  const range = failed
    ? { reason: 'This video file did not load. Retry, or choose another take.' }
    : resolveSourceRange(request);

  useEffect(() => {
    const players = playersRef.current;
    players.stopSource = stop;
    return () => { players.stopSource = null; };
  }, [playersRef, stop]);

  const showPlan = useCallback((next) => {
    planRef.current = next;
    setPlan(next);
  }, []);
  // A preview belongs to the marks it was made from.
  useEffect(() => {
    showPlan(null);
    setNotice(null);
  }, [source.inSec, source.outSec, pictureOnly, showPlan]);

  useEffect(() => {
    if (source.seek) seek(source.seek.sec);
    // Below a long list of takes, or on a phone, the monitor can open out of view.
    sectionRef.current.scrollIntoView?.({ block: 'nearest' });
    // Only a new request moves the picture, not a length that was read later.
  }, [source.seek]);

  const mark = (edge) => onMark({ [edge]: position() });
  const preview = (mode) => {
    playersRef.current.stopCut?.();
    stop();
    lastModeRef.current = mode;
    const next = sourceEdit.plan(mode, request, playheadRef.current);
    setNotice(next.reason ? { text: next.reason, error: true } : null);
    showPlan(next.reason ? null : next);
  };
  const apply = async () => {
    playersRef.current.stopCut?.();
    setBusy(true);
    const done = { text: `${plan.mode === 'insert' ? 'Inserted' : 'Overwrote'} ${(plan.endSec - plan.startSec).toFixed(2)}s at ${formatTimecode(plan.startSec)}. Undo takes it back.` };
    const refusal = await sourceEdit.apply(plan, playheadRef.current, () => mounted.current && planRef.current === plan, () => {
      if (mounted.current) setNotice(done);
    });
    if (!mounted.current) return;
    setBusy(false);
    if (refusal?.canceled) return;
    showPlan(null);
    // Asked: the page shows a question about what is attached to the picture, and the edit waits for it.
    if (refusal?.asked) setNotice(null);
    else setNotice(refusal ? { text: refusal.reason, error: true, outdated: refusal.outdated } : done);
  };

  const keys = {
    j: () => shuttle(-1), k: stop, l: () => shuttle(1),
    ',': () => step(-1), '.': () => step(1),
    i: () => mark('inSec'), o: () => mark('outSec'),
  };
  useKeyCapture({
    onKeyDown: (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return false;
      // Space plays the cut unless the keyboard is in this monitor.
      const action = event.code === 'Space'
        ? sectionRef.current.contains(event.target) && toggle
        : keys[event.key.toLowerCase()];
      if (!action) return false;
      if (!event.repeat || event.key === ',' || event.key === '.') action();
      return true;
    },
  });

  const percent = (sec) => `${Math.min(100, Math.max(0, (sec / lengthSec) * 100))}%`;
  const planRefFor = (mode) => (!plan && lastModeRef.current === mode ? planButtonRef : undefined);

  return (
    <section
      ref={sectionRef}
      data-source-monitor=""
      aria-label="Source monitor"
      className="mb-2 space-y-2 border-b border-port-border pb-2 text-xs text-port-text-muted"
    >
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate font-medium text-port-text" title={name}>Source: {name}</h3>
        <button type="button" onClick={onClose} title="Close the source monitor" aria-label="Close the source monitor" className={ICON_BUTTON}>
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      <video
        ref={videoRef}
        src={`/data/videos/${encodeURIComponent(clip.filename)}`}
        playsInline
        preload="auto"
        aria-label={`Source picture of ${name}`}
        onLoadedMetadata={(event) => { setFailed(false); setMeasuredSec(event.currentTarget.duration); }}
        onError={() => { stop(); setFailed(true); }}
        className="aspect-video max-h-[40dvh] w-full rounded bg-black object-contain"
      />
      <VideoTimelineSourceReadout
        videoRef={videoRef}
        fps={fps}
        grid={grid}
        lengthSec={lengthSec}
        sourceKey={clip.id}
        matchedSec={source.matchedSec}
        onSeek={seek}
        registerMarkFrame={registerMarkFrame}
      >
        {lengthSec != null && !range.reason && (
          <div aria-hidden="true" className="relative mx-2 h-1 rounded bg-port-border">
            <div className="absolute inset-y-0 rounded bg-port-accent" style={{ left: percent(range.inSec), width: percent(range.durationSec) }} />
          </div>
        )}
      </VideoTimelineSourceReadout>
      <div role="group" aria-label="Source playback" className="flex flex-wrap items-center gap-1">
        <button type="button" onClick={() => shuttle(-1)} title="Rewind (J). Press again to go faster." aria-label="Rewind" aria-keyshortcuts="j" className={ICON_BUTTON}>
          <Rewind className="size-4" aria-hidden="true" />
        </button>
        <button type="button" onClick={() => step(-1)} title="Previous frame (,)" aria-label="Previous source frame" aria-keyshortcuts="," className={ICON_BUTTON}>
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>
        <button type="button" onClick={toggle} title={rate === 0 ? 'Play the source (L)' : 'Pause the source (K)'} aria-label={rate === 0 ? 'Play source' : 'Pause source'} className={ICON_BUTTON}>
          {rate === 0 ? <Play className="size-4" aria-hidden="true" /> : <Pause className="size-4" aria-hidden="true" />}
        </button>
        <button type="button" onClick={() => step(1)} title="Next frame (.)" aria-label="Next source frame" aria-keyshortcuts="." className={ICON_BUTTON}>
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
        <button type="button" onClick={() => shuttle(1)} title="Fast forward (L). Press again to go faster." aria-label="Fast forward" aria-keyshortcuts="l" className={ICON_BUTTON}>
          <FastForward className="size-4" aria-hidden="true" />
        </button>
        {Math.abs(rate) > 1 && <span className="tabular-nums">{rate}×</span>}
      </div>
      <div className="flex flex-wrap gap-1">
        <button type="button" onClick={() => mark('inSec')} title="Mark In (I)" aria-keyshortcuts="i" className="port-studio-btn pointer-coarse:min-h-11">Mark In</button>
        <button type="button" onClick={() => mark('outSec')} title="Mark Out (O). The range ends before this picture." aria-keyshortcuts="o" className="port-studio-btn pointer-coarse:min-h-11">Mark Out</button>
        <button
          type="button"
          onClick={() => onMark({ inSec: null, outSec: null })}
          disabled={source.inSec == null && source.outSec == null}
          className="port-studio-btn pointer-coarse:min-h-11 disabled:opacity-40"
        >
          Clear
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <NumberField id="source-in" label="Source In (s)" value={source.inSec ?? 0} resetKey={clip.id} onCommit={(inSec) => onMark({ inSec })} />
        <NumberField id="source-out" label="Source Out (s)" value={source.outSec ?? lengthSec} resetKey={clip.id} onCommit={(outSec) => onMark({ outSec })} />
      </div>
      <p role="status" className={range.reason ? 'text-port-warning' : 'tabular-nums'}>
        {range.reason ?? `Range ${range.durationSec.toFixed(2)}s${source.inSec == null && source.outSec == null ? ', the whole take' : ''}`}
      </p>
      {failed && (
        <button type="button" onClick={() => { setFailed(false); videoRef.current.load(); }} className="port-studio-btn pointer-coarse:min-h-11">Retry</button>
      )}
      <VideoTimelineSourceDialogue
        source={dialogueSource}
        onSeek={seek}
        onMark={onMark}
      />
      <label htmlFor="source-picture-only" className="flex items-center gap-2 pointer-coarse:min-h-11">
        <input id="source-picture-only" type="checkbox" checked={pictureOnly} onChange={(event) => setPictureOnly(event.target.checked)} />
        Picture only, without the take’s sound
      </label>
      {plan ? (
        <VideoTimelineSourcePreview panelRef={planButtonRef} plan={plan} metaFor={metaFor} busy={busy} onApply={apply} onCancel={() => showPlan(null)} />
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <button ref={planRefFor('insert')} type="button" onClick={() => preview('insert')} disabled={!!range.reason}
            title="Adds the range at the playhead and moves later picture" className="port-btn port-btn-secondary min-h-9 pointer-coarse:min-h-11 px-2 text-xs">
            Insert…
          </button>
          <button ref={planRefFor('overwrite')} type="button" onClick={() => preview('overwrite')} disabled={!!range.reason}
            title="Replaces the picture from the playhead and keeps the length of the cut" className="port-btn port-btn-secondary min-h-9 pointer-coarse:min-h-11 px-2 text-xs">
            Overwrite…
          </button>
        </div>
      )}
      <div role="status">
        {notice && <p className={notice.error ? 'text-port-warning' : 'text-port-success'}>{notice.text}</p>}
      </div>
      {notice?.outdated && (
        <button type="button" onClick={onLoadSaved} title="Discards edits that are not saved yet" className="port-studio-btn pointer-coarse:min-h-11">Load saved version</button>
      )}
    </section>
  );
}
