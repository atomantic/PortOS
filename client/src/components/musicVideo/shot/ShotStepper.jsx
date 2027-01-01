import { useContext, useEffect, useMemo, useRef } from 'react';
import { ChevronFirst, Pencil, SkipBack, SkipForward } from '../../icons';
import { FocusTrapParent } from '../../../hooks/useFocusTrap.js';
import { shouldIgnoreGlobalKey } from '../../../lib/a11yKeyboard.js';
import { isPreMusicShot } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';

// Back within this far into a shot goes to the shot before it; further in, to its own start.
export const RESTART_SEC = 1;
// A seek lands a hair off the start it aimed at; this much counts as being on it.
export const ON_START_SEC = 0.05;

// The film's frame rate: a shot shows from the first whole frame at or after its start.
const FPS = 24;

/**
 * The song time of a shot's first frame. A start between frames (5.37 s at 24
 * fps sits inside frame 128, which still shows the shot before) rounds up to
 * the next frame, so a jump to a shot shows that shot.
 *
 * A media element keeps whole microseconds and truncates (1109 / 24 reads back
 * as 46.208333), which floors to the frame before: the shot before under this
 * shot's number. A frame time it cannot hold exactly rounds up to a millisecond.
 */
export const shotStartFrameSec = (startSec, fps = FPS) => {
  const t = Math.max(0, Math.ceil(startSec * fps - 1e-6)) / fps;
  // Multiples of 1/8 s are exact in both binary and microseconds.
  return Number.isInteger(t * 8) ? t : Math.ceil(t * 1000 + 0.1) / 1000;
};

// A shot before the song (the cold open) keeps no place on the song's clock.
const onSongClock = (scene) => Number.isFinite(scene?.startSec) && !isPreMusicShot(scene);

const shotsIn = (scenes, range) => (scenes || [])
  .filter(onSongClock)
  .filter((scene) => Number.isFinite(scene.startSec)
    && (!range || (scene.startSec >= range.startSec - ON_START_SEC && (range.endSec == null || scene.startSec < range.endSec))))
  .sort((a, b) => a.startSec - b.startSec);

function findShotIndex(shots, t, precise = false) {
  const cutoff = t + (precise ? 0 : ON_START_SEC);
  let lo = 0;
  let hi = shots.length - 1;
  let current = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (shots[mid].startSec <= cutoff) {
      current = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return current;
}

function shotStepsFromShot(shots, activeShotId, canRestart) {
  const current = shots.findIndex((scene) => scene.sceneId === activeShotId);
  const back = current < 0
    ? null
    : shotStartFrameSec(canRestart || current === 0 ? shots[current].startSec : shots[current - 1].startSec);
  const next = current + 1 < shots.length ? shotStartFrameSec(shots[current + 1].startSec) : null;
  return { back, next, index: current + 1, count: shots.length, scene: current < 0 ? null : shots[current] };
}

function shotStepsFromSorted(shots, t, precise = false) {
  const current = findShotIndex(shots, t, precise);
  const back = current < 0
    ? null
    : shotStartFrameSec(t - shots[current].startSec > RESTART_SEC || current === 0 ? shots[current].startSec : shots[current - 1].startSec);
  const next = current + 1 < shots.length ? shotStartFrameSec(shots[current + 1].startSec) : null;
  return { back, next, index: current + 1, count: shots.length, scene: current < 0 ? null : shots[current] };
}

/**
 * Where Back and Next go from song time `t`: Back to the current shot's start
 * when more than a second into it, else to the shot before; Next to the next
 * shot's start. `range` (`{ startSec, endSec }`) keeps both inside a rendered
 * excerpt. `index`/`count` name the shot on screen (1-based; 0 before the first).
 */
export function shotSteps(scenes, t, range = null, precise = false) {
  return shotStepsFromSorted(shotsIn(scenes, range), t, precise);
}

/**
 * Each shot's number as the player counts it ("Shot n / N"): its place in song
 * order. A shot with no start time, or one before the song, has no number.
 */
export function shotNumbers(scenes) {
  const timed = (scenes || []).filter(onSongClock).sort((a, b) => a.startSec - b.startSec);
  return new Map(timed.map((scene, i) => [scene.sceneId, i + 1]));
}

const buttonCls = 'flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded border border-port-border bg-port-bg text-port-text disabled:opacity-40 pointer-fine:sm:min-h-[28px] pointer-fine:sm:min-w-[28px]';

/**
 * A Start button (the song's start, or the excerpt's), then Back and Next
 * buttons that jump the player to a shot's start, with the shot number between
 * them. `onSeek(songSec)` moves the player and leaves it playing
 * or paused as it was. `keys` also binds the left and right arrows on the page.
 * With `onEditShot(sceneId)`, an Edit shot button opens the shot on screen.
 * `precise` keeps the last frame before a cut on its own shot, without seek tolerance.
 */
export default function ShotStepper({ scenes, time, activeShotId = null, canRestart = null, atStart = null, onSeek, onEditShot = null, range = null, disabled = false, keys = false, precise = false, className = '' }) {
  const allShots = useMemo(() => shotsIn(scenes, null), [scenes]);
  const hasRange = range != null;
  const rangeStart = range?.startSec;
  const rangeEnd = range?.endSec;
  const shots = useMemo(
    () => (hasRange
      ? allShots.filter((scene) => scene.startSec >= rangeStart - ON_START_SEC && (rangeEnd == null || scene.startSec < rangeEnd))
      : allShots),
    [allShots, hasRange, rangeStart, rangeEnd],
  );
  const { back, next, index, count, scene: stepScene } = activeShotId != null
    ? shotStepsFromShot(shots, activeShotId, Boolean(canRestart))
    : shotStepsFromSorted(shots, time, precise);
  const onScreen = hasRange
    ? (activeShotId != null ? (allShots.find((scene) => scene.sceneId === activeShotId) ?? null) : (allShots[findShotIndex(allShots, time, precise)] ?? null))
    : stepScene;
  const start = range?.startSec ?? 0;
  const startDisabled = atStart != null ? atStart : time <= start + (precise ? 0 : ON_START_SEC);
  const dialogRef = useContext(FocusTrapParent);
  const latest = useRef({ back, next, onSeek, disabled });
  latest.current = { back, next, onSeek, disabled };
  useEffect(() => {
    if (!keys) return undefined;
    // Modal swallows keydown before it reaches the window. Listen inside its focus scope.
    const dialog = dialogRef?.current?.matches('[aria-modal="true"]') ? dialogRef.current : null;
    const surface = dialog || window;
    const onKey = (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      // A focused player or slider already moves by itself on the arrows.
      if (dialog && event.target?.closest?.('[aria-modal="true"]') !== dialog) return;
      if (event.defaultPrevented || shouldIgnoreGlobalKey(event, { enabledInDialog: Boolean(dialog) })
        || event.target?.closest?.('audio, video, input')) return;
      const { back: to, next: forward, onSeek: seek, disabled: off } = latest.current;
      const target = event.key === 'ArrowLeft' ? to : forward;
      if (off || target == null) return;
      event.preventDefault();
      seek(target);
    };
    surface.addEventListener('keydown', onKey);
    return () => surface.removeEventListener('keydown', onKey);
  }, [keys, dialogRef]);
  if (!count) return null;
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-port-text-muted ${className}`}>
      <button type="button" onClick={() => onSeek(start)} disabled={disabled || startDisabled} aria-label="Jump to start" title="Jump to start" className={buttonCls}>
        <ChevronFirst size={14} aria-hidden="true" />
      </button>
      <button type="button" onClick={() => onSeek(back)} disabled={disabled || back == null} aria-label="Previous shot" title="Previous shot" className={buttonCls}>
        <SkipBack size={14} aria-hidden="true" />
      </button>
      <span className="whitespace-nowrap tabular-nums" aria-live="off">Shot {index || '–'} / {count}</span>
      <button type="button" onClick={() => onSeek(next)} disabled={disabled || next == null} aria-label="Next shot" title="Next shot" className={buttonCls}>
        <SkipForward size={14} aria-hidden="true" />
      </button>
      {onScreen && onEditShot && (
        <button type="button" onClick={() => onEditShot(onScreen.sceneId)} title="Pause and open this shot's card" className={`${buttonCls} gap-1 px-2`}>
          <Pencil size={14} aria-hidden="true" /> Edit shot
        </button>
      )}
    </div>
  );
}
