import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, useCallback } from 'react';
import { peakAreaPath, waveformColumns, waveformTiles } from '../../../lib/waveformMapping.js';
import { holdWaveformCache, readPeaks, subscribePeaks, waveformKey } from './waveformStore.js';
import { useWaveformsShown } from './waveformPreference.js';

// Columns drawn per source window at the deepest zoom; a narrower one draws one per pixel.
const MAX_COLUMNS = 4096;

const PENDING = ['pending', 'Waveform loading', '…'];
const FAILED = ['failed', 'Waveform unavailable', 'no waveform'];
// The first that applies to the windows in view names the block's state.
const STATES = [
  ['missing', 'Audio file missing', 'missing audio'],
  FAILED,
  ['no-audio', 'No audio stream', 'no audio'],
  PENDING,
  ['silent', 'Silent audio', 'silent'],
  ['ready', 'Waveform', null],
];

const stateOf = (results) => {
  const seen = new Set(results.map((result) => {
    if (!result) return 'pending';
    return result.status === 'ready' && result.silent ? 'silent' : result.status;
  }));
  // Silent only when everything in view is.
  if (seen.has('ready')) seen.delete('silent');
  return STATES.find(([id]) => seen.has(id)) ?? FAILED;
};

// The windows of this block that are on screen. Without IntersectionObserver every window counts.
function useVisibleWindows(rootRef, tiles) {
  const observes = typeof IntersectionObserver !== 'undefined';
  const all = tiles.map((tile) => tile.window).join(',');
  const [visible, setVisible] = useState('');
  useEffect(() => {
    if (!observes || !rootRef.current) return undefined;
    const inView = new Set();
    const observer = new IntersectionObserver((records) => {
      for (const { target, isIntersecting } of records) {
        const window = Number(target.dataset.window);
        if (isIntersecting) inView.add(window);
        else inView.delete(window);
      }
      setVisible([...inView].sort((a, b) => a - b).join(','));
    }, { rootMargin: '0px 200px' });
    for (const element of rootRef.current.querySelectorAll('[data-window]')) observer.observe(element);
    return () => observer.disconnect();
  }, [observes, all]);
  const wanted = observes ? visible : all;
  return useMemo(() => {
    const present = new Set(all.split(',').filter(Boolean));
    return wanted.split(',').filter((window) => present.has(window)).map(Number);
  }, [wanted, all]);
}

function usePeaks(kind, asset, windows) {
  const subscribe = useCallback((notify) => {
    const releases = windows.map((window) => subscribePeaks({ kind, ref: asset, window }, notify));
    // What another waveform already loaded is there now.
    notify();
    return () => { for (const release of releases) release(); };
  }, [kind, asset, windows]);
  // A string, so React re-renders only when a reply arrives.
  const snapshot = () => windows.map((window) => readPeaks(waveformKey(kind, asset, window))?.status ?? '').join(',');
  const arrived = useSyncExternalStore(subscribe, snapshot);
  return useMemo(
    () => new Map(windows.map((window) => [window, readPeaks(waveformKey(kind, asset, window))])),
    [kind, asset, windows, arrived],
  );
}

function Waveform({
  kind, asset, sourceStart, sourceEnd, rate = 1, reverse = false, leadSec = 0, blockSec, widthPx, muted = false, className = '', style,
}) {
  const rootRef = useRef(null);
  const placement = useMemo(
    () => ({ sourceStart, sourceEnd, rate, reverse, leadSec, blockSec }),
    [sourceStart, sourceEnd, rate, reverse, leadSec, blockSec],
  );
  const tiles = useMemo(() => waveformTiles(placement), [placement]);
  useEffect(() => holdWaveformCache(), []);
  const windows = useVisibleWindows(rootRef, tiles);
  const peaks = usePeaks(kind, asset, windows);
  const [state, label, note] = windows.length ? stateOf([...peaks.values()]) : PENDING;
  const pxPerSec = blockSec > 0 ? widthPx / blockSec : 0;
  const drawn = useMemo(() => tiles.map((tile) => {
    const data = peaks.get(tile.window);
    if (data?.status !== 'ready') return { ...tile, path: '', count: 0 };
    const count = Math.max(1, Math.min(MAX_COLUMNS, Math.round((tile.toSec - tile.fromSec) * pxPerSec)));
    return { ...tile, count, path: peakAreaPath(waveformColumns(data, placement, tile, count)) };
  }), [tiles, peaks, placement, pxPerSec]);

  if (!tiles.length) return null;
  const caption = [muted ? 'muted' : null, note].filter(Boolean).join(' · ');
  return (
    <span
      ref={rootRef}
      role="img"
      aria-label={muted ? `${label} (muted)` : label}
      data-waveform-state={state}
      className={`pointer-events-none block overflow-hidden ${className}`}
      style={style}
    >
      {drawn.map(({ window, fromSec, toSec, path, count }) => (
        <span
          key={window}
          data-window={window}
          className="absolute inset-y-0"
          style={{ left: `${(fromSec / blockSec) * 100}%`, width: `${((toSec - fromSec) / blockSec) * 100}%` }}
        >
          {path && (
            <svg aria-hidden="true" viewBox={`0 0 ${count} 2`} preserveAspectRatio="none" className={`block h-full w-full ${muted ? 'text-port-text-muted opacity-35' : 'text-port-accent opacity-70'}`}>
              <path d={path} fill="currentColor" />
            </svg>
          )}
        </span>
      ))}
      {caption && (
        <span aria-hidden="true" className="absolute right-0.5 top-0 rounded bg-port-bg/70 px-0.5 text-[8px] leading-3 text-port-text-muted">{caption}</span>
      )}
    </span>
  );
}

/**
 * The source waveform of one placed sound, aligned to the block that holds it.
 * Position it with `className`/`style`; the placement is lib/waveformMapping.js's,
 * `widthPx` the block's true width. Nothing loads for a part that is off screen,
 * or while waveforms are switched off. Every prop is a primitive (keep `style`
 * stable), so a moving playhead never redraws it.
 */
const SourceWaveform = memo(function SourceWaveform(props) {
  return useWaveformsShown() && props.asset ? <Waveform {...props} /> : null;
});

export default SourceWaveform;
