import { Pause, Play, RotateCcw, Square } from '../icons';
import ProgressBar from '../ui/ProgressBar';

const clock = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return '–:––';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};

const TEETH = [0, 60, 120, 180, 240, 300];

/** One hub with its tape pack. The pack radius is the share of tape on this side (0–1). */
function Reel({ cx, pack, spinning }) {
  return (
    <g>
      <circle cx={cx} cy="50" r={14 + pack * 22} className="fill-[#3b2f2a]" />
      <g
        className={spinning ? 'motion-safe:animate-spin' : ''}
        style={{ transformOrigin: `${cx}px 50px`, transformBox: 'view-box', animationDuration: '2.4s' }}
      >
        <circle cx={cx} cy="50" r="13" className="fill-[#ece6d6]" />
        <circle cx={cx} cy="50" r="5.5" className="fill-[#1a1a1c]" />
        {TEETH.map((angle) => (
          <rect key={angle} x={cx - 1.2} y="38.5" width="2.4" height="5" rx="0.6" className="fill-[#1a1a1c]" transform={`rotate(${angle} ${cx} 50)`} />
        ))}
      </g>
    </g>
  );
}

function TransportButton({ label, onClick, disabled, primary, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border px-3 text-sm font-medium tracking-wide transition-colors disabled:opacity-40 ${primary
        ? 'min-w-[112px] border-[#ece6d6] bg-[#ece6d6] text-[#1a1a1c] hover:bg-white'
        : 'min-w-[44px] border-[#4a4a50] bg-[#26262a] text-[#ece6d6] hover:border-[#ece6d6]'}`}
    >
      {children}
    </button>
  );
}

/**
 * A cassette-tape transport for anything that plays over time: an animation, a generated film, a song.
 * It owns no playback. The caller says whether it is playing, how far in it is and how long it runs,
 * and handles Play, Pause, Stop and Replay. Reels spin while playing and the tape moves from the left
 * reel to the right as the time runs. `details` are short facts printed on the label, and `children`
 * (the picture, when there is one) sits above the shell.
 *
 * @param {object} props
 * @param {string} props.title label line, such as the film's title
 * @param {string} [props.subtitle] second label line, such as the model
 * @param {string} [props.side] side letter on the label
 * @param {boolean} props.playing
 * @param {number} [props.elapsed] seconds played
 * @param {number} [props.duration] total seconds, when known
 * @param {string} [props.status] one short line under the timer, such as a hint
 * @param {Array<{label: string, value: string}>} [props.details]
 * @param {() => void} [props.onPlay] @param {() => void} [props.onPause] @param {() => void} [props.onStop] @param {() => void} [props.onReplay]
 */
export default function CassettePlayer({
  title, subtitle, side = 'A', playing, elapsed = 0, duration, status, details = [], onPlay, onPause, onStop, onReplay, children,
}) {
  const progress = duration > 0 ? Math.min(1, Math.max(0, elapsed / duration)) : 0;
  // A source that cannot pause (a page that only restarts) gets Stop on the main button instead.
  const toggle = playing ? (onPause || onStop) : onPlay;
  const toggleLabel = playing ? (onPause ? 'Pause' : 'Stop') : 'Play';
  return (
    <div className="space-y-3">
      {children}
      <section aria-label={`Cassette player: ${title}`} className="relative mx-auto w-full max-w-xl rounded-2xl border border-[#3a3a40] bg-gradient-to-b from-[#2c2c31] to-[#1f1f23] p-3 shadow-lg sm:p-4">
        {['left-2 top-2', 'right-2 top-2', 'left-2 bottom-2', 'right-2 bottom-2'].map((at) => (
          <span key={at} aria-hidden="true" className={`absolute ${at} h-2 w-2 rounded-full border border-[#55555c] bg-[#151517]`} />
        ))}
        <div className="rounded-xl bg-[#ece6d6] px-3 pb-2 pt-2 text-[#1a1a1c]">
          <div className="flex items-start gap-2">
            <span aria-hidden="true" className="mt-0.5 rounded bg-[#1a1a1c] px-1.5 font-mono text-xs font-bold text-[#ece6d6]">{side}</span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-sm font-bold uppercase tracking-wide">{title}</p>
              {subtitle && <p className="truncate font-mono text-[11px] text-[#55504a]">{subtitle}</p>}
            </div>
            <span className="shrink-0 font-mono text-sm font-semibold tabular-nums" aria-label={`${clock(elapsed)} of ${clock(duration)}`}>
              {clock(elapsed)}<span className="text-[#7a746a]"> / {clock(duration)}</span>
            </span>
          </div>
          <div className="mx-auto my-2 max-w-sm rounded-lg bg-[#1a1a1c] p-1.5">
            <svg viewBox="0 0 200 100" className="block h-auto w-full" aria-hidden="true">
              <rect x="70" y="40" width="60" height="20" rx="3" className="fill-[#2a2a2e]" />
              <line x1="50" y1="86" x2="150" y2="86" className="stroke-[#3b2f2a]" strokeWidth="2" />
              <Reel cx={50} pack={1 - progress} spinning={playing} />
              <Reel cx={150} pack={progress} spinning={playing} />
            </svg>
          </div>
          <ProgressBar percent={progress * 100} label="Played" duration={300} className="!bg-[#cfc7b3]" fillClassName="!bg-[#1a1a1c]" />
          {details.length > 0 && (
            <dl className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px]">
              {details.map(({ label, value }) => (
                <div key={label} className="flex min-w-0 gap-1">
                  <dt className="text-[#7a746a]">{label}</dt>
                  <dd className="truncate font-semibold">{value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        <div className="mx-auto mt-3 flex max-w-md flex-wrap items-center justify-center gap-2">
          {onStop && onPause && (
            <TransportButton label="Stop" onClick={onStop} disabled={!playing && elapsed === 0}>
              <Square size={16} aria-hidden="true" />
            </TransportButton>
          )}
          {toggle && (
            <TransportButton label={toggleLabel} onClick={toggle} primary>
              {!playing && <Play size={18} aria-hidden="true" />}
              {playing && (onPause ? <Pause size={18} aria-hidden="true" /> : <Square size={16} aria-hidden="true" />)}
              {toggleLabel.toUpperCase()}
            </TransportButton>
          )}
          {onReplay && (
            <TransportButton label="Replay from the start" onClick={onReplay}>
              <RotateCcw size={16} aria-hidden="true" />
            </TransportButton>
          )}
        </div>
        {status && <p role="status" className="mt-2 text-center text-xs text-[#b8b2a4]">{status}</p>}
      </section>
    </div>
  );
}
