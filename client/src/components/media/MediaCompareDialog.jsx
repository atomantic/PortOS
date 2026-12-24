import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from '../icons';
import useKeyCapture from '../../hooks/useKeyCapture.js';
import { passPointerFocusProps } from '../../lib/a11yKeyboard.js';
import { formatDateTime } from '../../lib/formatters.js';
import { buildSettingsDiff } from '../../lib/mediaSettingsDiff.js';
import Modal from '../ui/Modal.jsx';
import SideBySideDiff from '../ui/SideBySideDiff.jsx';
import { isAssembledVideo } from '../../../../server/lib/video/assembledVideo.js';
import { hydrateMediaItem } from './mediaDetail.js';
import MediaComparePane from './MediaComparePane.jsx';
import useCompareVideoTransport from './useCompareVideoTransport.js';

const BUTTON = 'port-btn port-btn-secondary';
const SLOTS = ['A', 'B'];
const MIN_SCALE = 1;
const MAX_SCALE = 8;
const PAN_STEP = 60;
const RESET_VIEW = { scale: 1, x: 0, y: 0 };

function ratioOf(item) {
  return item.width > 0 && item.height > 0 ? item.width / item.height : item.kind === 'video' ? 16 / 9 : 1;
}

/** One zoom/pan transform shared by every image in the dialog. */
function useSharedView() {
  const [view, setView] = useState(RESET_VIEW);
  const drag = useRef(null);
  const zoom = (factor) => setView((v) => {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor));
    // The pan is in screen pixels: it grows with the picture, so the middle of the view stays there.
    const ratio = scale / v.scale;
    return scale === MIN_SCALE ? RESET_VIEW : { scale, x: v.x * ratio, y: v.y * ratio };
  });
  const pan = (dx, dy) => setView((v) => (
    v.scale <= MIN_SCALE ? v : { ...v, x: v.x + dx, y: v.y + dy }
  ));
  const resetPan = () => setView((v) => (v.x === 0 && v.y === 0 ? v : { ...v, x: 0, y: 0 }));
  const stageProps = {
    onPointerDown: (event) => {
      if (view.scale === 1) return;
      drag.current = { x: event.clientX, y: event.clientY, view };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove: (event) => {
      const start = drag.current;
      if (!start) return;
      setView({ ...start.view, x: start.view.x + event.clientX - start.x, y: start.view.y + event.clientY - start.y });
    },
    onPointerUp: () => { drag.current = null; },
    onPointerCancel: () => { drag.current = null; },
    onDoubleClick: () => setView(RESET_VIEW),
  };
  const style = { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transformOrigin: 'center' };
  return { view, zoom, pan, resetPan, reset: () => setView(RESET_VIEW), stageProps, style };
}

function SettingsDiff({ a, b }) {
  const [showAll, setShowAll] = useState(false);
  const rows = useMemo(() => buildSettingsDiff(a, b), [a, b]);
  const shown = showAll ? rows : rows.filter((row) => row.differs);
  return (
    <section aria-label="Settings diff" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Settings</h3>
        <button type="button" className={BUTTON} aria-pressed={showAll} onClick={() => setShowAll((on) => !on)}>Show all</button>
      </div>
      {shown.length === 0 && <p role="status" className="text-xs text-port-text-muted">All settings match.</p>}
      <div className="space-y-2">
        {shown.map((row) => (
          <div key={row.label} className="min-w-0 rounded border border-port-border p-2 text-xs">
            <p className="mb-1 font-medium">{row.label}{row.differs ? '' : ' · same'}</p>
            {row.text && row.differs
              ? <SideBySideDiff oldText={row.left} newText={row.right} oldLabel="A" newLabel="B" />
              : (
                <dl className="grid min-w-0 grid-cols-2 gap-2">
                  {[['A', row.left], ['B', row.right]].map(([slot, value]) => (
                    <div key={slot} className="min-w-0"><dt className="text-port-text-muted">{slot}</dt><dd className="break-words whitespace-pre-wrap">{value}</dd></div>
                  ))}
                </dl>
              )}
          </div>
        ))}
      </div>
    </section>
  );
}

function SideActions({ item, starred, onToggleStar, onRemix, onOpen }) {
  return (
    <>
      <button type="button" className={BUTTON} aria-pressed={starred} onClick={() => onToggleStar(item)}>{starred ? 'Unfavorite' : 'Favorite'}</button>
      {!isAssembledVideo(item) && <button type="button" className={BUTTON} onClick={() => onRemix(item)}>Remix</button>}
      <button type="button" className={BUTTON} onClick={() => onOpen(item)}>Open</button>
    </>
  );
}

function ImageStage({ item, label, shared }) {
  return (
    <div className={`absolute inset-0 overflow-hidden ${shared.view.scale > MIN_SCALE ? 'touch-none' : ''}`} {...shared.stageProps}>
      <img src={item.previewUrl} alt={`${label} image`} draggable={false} style={shared.style} className="h-full w-full select-none object-contain" />
    </div>
  );
}

function SwipeStage({ a, b, shared, split }) {
  return (
    <div className={`absolute inset-0 overflow-hidden ${shared.view.scale > MIN_SCALE ? 'touch-none' : ''}`} {...shared.stageProps}>
      <img src={a.previewUrl} alt="A image" draggable={false} style={shared.style} className="absolute inset-0 h-full w-full select-none object-contain" />
      <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${split}%)` }}>
        <img src={b.previewUrl} alt="B image" draggable={false} style={shared.style} className="h-full w-full select-none object-contain" />
      </div>
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-0.5 bg-white/80" style={{ left: `${split}%` }} />
    </div>
  );
}

export default function MediaCompareDialog({ items, annotations, onToggleStar, onRemix, onOpen, onClose }) {
  const heading = useId();
  const bodyRef = useRef(null);
  const [full, setFull] = useState(null);
  const [failed, setFailed] = useState(false);
  const [swipe, setSwipe] = useState(false);
  const [split, setSplit] = useState(50);
  const shared = useSharedView();
  const pairKey = items.map((item) => item.key).join('|');
  const kind = items[0].kind;
  const isVideo = kind === 'video';
  const transport = useCompareVideoTransport(isVideo && !!full);
  useKeyCapture({
    enabled: isVideo && !!full,
    enabledInDialog: true,
    onKeyDown: (event) => {
      if (event.code !== 'Space' || event.metaKey || event.ctrlKey || event.altKey) return false;
      if (!event.repeat) transport.toggle();
      return true;
    },
  });

  // The pair is identified by its keys; row objects change identity on every list refresh.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    let active = true;
    setFull(null);
    setFailed(false);
    Promise.all(itemsRef.current.map(hydrateMediaItem)).then(
      (records) => { if (active) setFull(records); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [pairKey]);

  const [a, b] = full || [];
  const ratio = full ? Math.max(ratioOf(a), ratioOf(b)) : 1;
  const status = failed ? 'Full details are unavailable for one of these items. Close and try again.' : !full ? 'Loading details…' : null;

  return (
    // The body takes the focus: on Close, the first button, Space would close the dialog instead of playing.
    <Modal open onClose={onClose} size="3xl" ariaLabelledBy={heading} initialFocusRef={bodyRef}
      panelClassName="port-opaque-surface rounded-xl border border-port-border bg-port-card shadow-xl">
      <div ref={bodyRef} tabIndex={-1} style={{ outline: 'none' }} className="space-y-3 p-3 sm:p-4" {...passPointerFocusProps}>
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 id={heading} className="text-lg font-semibold">Compare {isVideo ? 'videos' : 'images'}</h2>
          <button type="button" className={BUTTON} onClick={onClose}>Close</button>
        </header>
        {status && <p role={failed ? 'alert' : 'status'} className={`text-sm ${failed ? 'text-port-warning' : 'text-port-text-muted'}`}>{status}</p>}
        {full && (
          <>
            {isVideo ? (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <button type="button" className={BUTTON} title="Space" onClick={transport.toggle}>{transport.playing ? 'Pause' : 'Play'}</button>
                <button type="button" className={BUTTON} aria-pressed={transport.muted} onClick={transport.toggleMute}>{transport.muted ? 'Unmute' : 'Mute'}</button>
                <label className="flex min-w-48 flex-1 items-center gap-2">
                  <span className="shrink-0">Scrub</span>
                  <input type="range" min={0} max={transport.duration || 0} step="any" disabled={!transport.duration} value={transport.time}
                    onChange={(event) => transport.seek(event.currentTarget.valueAsNumber)} className="h-8 min-w-0 flex-1" />
                </label>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <button type="button" className={BUTTON} aria-label="Zoom in" onClick={() => shared.zoom(1.5)}>+</button>
                <button type="button" className={BUTTON} aria-label="Zoom out" onClick={() => shared.zoom(1 / 1.5)}>−</button>
                <button type="button" className={BUTTON} disabled={shared.view.scale === 1} onClick={shared.reset}>Reset zoom</button>
                {shared.view.scale > 1 && (
                  <div role="group" aria-label="Pan view" className="inline-flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      className={`${BUTTON} min-h-[44px] min-w-[44px] inline-flex items-center justify-center`}
                      aria-label="Pan up"
                      title="Pan up"
                      onClick={() => shared.pan(0, PAN_STEP)}
                    >
                      <ArrowUp size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${BUTTON} min-h-[44px] min-w-[44px] inline-flex items-center justify-center`}
                      aria-label="Pan down"
                      title="Pan down"
                      onClick={() => shared.pan(0, -PAN_STEP)}
                    >
                      <ArrowDown size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${BUTTON} min-h-[44px] min-w-[44px] inline-flex items-center justify-center`}
                      aria-label="Pan left"
                      title="Pan left"
                      onClick={() => shared.pan(PAN_STEP, 0)}
                    >
                      <ArrowLeft size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${BUTTON} min-h-[44px] min-w-[44px] inline-flex items-center justify-center`}
                      aria-label="Pan right"
                      title="Pan right"
                      onClick={() => shared.pan(-PAN_STEP, 0)}
                    >
                      <ArrowRight size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${BUTTON} min-h-[44px] min-w-[44px]`}
                      disabled={shared.view.x === 0 && shared.view.y === 0}
                      onClick={shared.resetPan}
                    >
                      Reset pan
                    </button>
                  </div>
                )}
                <button type="button" className={BUTTON} aria-pressed={swipe} onClick={() => setSwipe((on) => !on)}>Swipe divider</button>
                {swipe && (
                  <label className="flex min-w-40 flex-1 items-center gap-2">
                    <span className="shrink-0">Divider</span>
                    <input type="range" min={0} max={100} value={split} onChange={(event) => setSplit(event.currentTarget.valueAsNumber)} className="h-8 min-w-0 flex-1" />
                  </label>
                )}
              </div>
            )}
            <div className={`grid gap-2 ${!isVideo && swipe ? 'grid-cols-1' : 'sm:grid-cols-2'}`}>
              {!isVideo && swipe ? (
                <MediaComparePane ariaLabel="Swipe compare" ratio={ratio} title="A | B">
                  <SwipeStage a={a} b={b} shared={shared} split={split} />
                </MediaComparePane>
              ) : full.map((item, index) => (
                <MediaComparePane key={item.key} ariaLabel={`Item ${SLOTS[index]}`} ratio={ratioOf(item)} title={SLOTS[index]}
                  badges={[item.modelId, formatDateTime(item.createdAt, null)]}
                  actions={<SideActions item={item} starred={Boolean(annotations[item.key]?.starred)} onToggleStar={onToggleStar} onRemix={onRemix} onOpen={onOpen} />}>
                  {isVideo
                    ? <video ref={transport.videoRef(index)} src={item.downloadUrl} poster={item.previewUrl || undefined} muted={index > 0 || transport.muted} playsInline preload="metadata"
                      aria-label={`${SLOTS[index]} video`} className="absolute inset-0 h-full w-full object-contain" />
                    : <ImageStage item={item} label={SLOTS[index]} shared={shared} />}
                </MediaComparePane>
              ))}
            </div>
            {!isVideo && swipe && (
              <div className="flex flex-wrap gap-4">
                {full.map((item, index) => (
                  <div key={item.key} className="flex flex-wrap items-center gap-2 text-xs">
                    <strong>{SLOTS[index]}</strong>
                    <SideActions item={item} starred={Boolean(annotations[item.key]?.starred)} onToggleStar={onToggleStar} onRemix={onRemix} onOpen={onOpen} />
                  </div>
                ))}
              </div>
            )}
            <SettingsDiff a={a} b={b} />
          </>
        )}
      </div>
    </Modal>
  );
}
