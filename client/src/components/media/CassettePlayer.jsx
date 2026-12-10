import { Pause, Play, RotateCcw, Square } from '../icons';
import ProgressBar from '../ui/ProgressBar';

const clock = (seconds, tenths = false) => {
  if (!Number.isFinite(seconds) || seconds < 0) return '–:––';
  const whole = Math.floor(seconds);
  const base = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  return tenths ? `${base}.${Math.floor((seconds - whole) * 10)}` : base;
};

const SPOKES = [0, 120, 240];

/** One reel: a tape pack whose size is the share of tape on this side (0–1), and a hub that turns while playing. */
function Reel({ pack, spinning }) {
  return (
    <svg viewBox="0 0 100 100" className="h-14 w-14 shrink-0 @lg:h-24 @lg:w-24" aria-hidden="true">
      <circle cx="50" cy="50" r="47" className="fill-[#151517] stroke-[#ece6d6]" strokeWidth="2" />
      <circle cx="50" cy="50" r={22 + pack * 22} className="fill-[#4a3f38]" />
      <g
        className={spinning ? 'motion-safe:animate-spin' : ''}
        style={{ transformOrigin: '50px 50px', transformBox: 'view-box', animationDuration: '2.4s' }}
      >
        <circle cx="50" cy="50" r="20" className="fill-[#ece6d6]" />
        <circle cx="50" cy="50" r="7" className="fill-[#151517]" />
        {SPOKES.map((angle) => (
          <rect key={angle} x="48.5" y="31" width="3" height="9" rx="1" className="fill-[#151517]" transform={`rotate(${angle} 50 50)`} />
        ))}
      </g>
    </svg>
  );
}

/**
 * A cassette-tape transport for anything that plays over time: an animation, a generated film, a song.
 * The cassette is the controls: two reels flank the timer, progress and buttons, and the label carries
 * the title and every fact passed in `details`. It owns no playback. The caller says whether it is playing,
 * how far in it is and how long it runs, and handles Play, Pause, Stop and Restart. Without `onPause` the
 * main button stops while playing, for sources that can only restart.
 *
 * @param {object} props
 * @param {string} props.title label line, such as the film's title
 * @param {string} [props.subtitle] second label line, such as the model
 * @param {string} [props.side] side letter on the label
 * @param {boolean} props.playing
 * @param {number} [props.elapsed] seconds played
 * @param {number} [props.duration] total seconds, when known
 * @param {string} [props.status] one short line under the buttons, such as a hint
 * @param {Array<{label: string, value: string}>} [props.details] facts printed on the cassette
 * @param {() => void} [props.onPlay] @param {() => void} [props.onPause] @param {() => void} [props.onStop] @param {() => void} [props.onRestart]
 */
export default function CassettePlayer({
  title, subtitle, side = 'A', playing, elapsed = 0, duration, status, details = [], onPlay, onPause, onStop, onRestart,
}) {
  const progress = duration > 0 ? Math.min(1, Math.max(0, elapsed / duration)) : 0;
  const toggle = playing ? (onPause || onStop) : onPlay;
  const toggleLabel = playing ? (onPause ? 'Pause' : 'Stop') : 'Play';
  const ToggleIcon = playing ? (onPause ? Pause : Square) : Play;
  return (
    <section aria-label={`Cassette player: ${title}`} className="@container relative rounded-2xl border border-[#3a3a40] bg-gradient-to-b from-[#2c2c31] to-[#1c1c20] px-3 pb-3 pt-2 shadow-lg">
      {['left-1.5 top-1.5', 'right-1.5 top-1.5', 'left-1.5 bottom-1.5', 'right-1.5 bottom-1.5'].map((at) => (
        <span key={at} aria-hidden="true" className={`absolute ${at} h-1.5 w-1.5 rounded-full border border-[#55555c] bg-[#151517]`} />
      ))}
      <div className="flex min-w-0 items-center gap-2 rounded-md bg-[#ece6d6] px-2 py-1 font-mono text-[#1a1a1c]">
        <span aria-hidden="true" className="rounded bg-[#1a1a1c] px-1 text-[11px] font-bold text-[#ece6d6]">{side}</span>
        <p className="min-w-0 truncate text-xs font-bold uppercase tracking-wide @lg:text-sm">{title}</p>
        {subtitle && <p className="hidden min-w-0 truncate text-[11px] text-[#55504a] @lg:block">{subtitle}</p>}
      </div>
      <div className="mt-2 flex items-center gap-2 @lg:gap-4">
        <Reel pack={1 - progress} spinning={playing} />
        <div className="min-w-0 flex-1 space-y-2 text-center">
          <p className="font-mono text-2xl font-semibold tabular-nums text-[#ece6d6] @lg:text-4xl" aria-label={`${clock(elapsed)} of ${clock(duration)}`}>
            {clock(elapsed, true)}<span className="text-base text-[#8a857a] @lg:text-xl"> / {clock(duration)}</span>
          </p>
          <ProgressBar percent={progress * 100} label="Played" duration={300} className="!bg-[#3a3a40]" fillClassName="!bg-[#ece6d6]" />
          <div className="flex items-center justify-center gap-2">
            {onRestart && (
              <button type="button" onClick={onRestart} aria-label="Restart" title="Restart"
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-[#4a4a50] bg-[#26262a] text-[#ece6d6] hover:border-[#ece6d6]">
                <RotateCcw size={16} aria-hidden="true" />
              </button>
            )}
            {toggle && (
              <button type="button" onClick={toggle} aria-label={toggleLabel} title={toggleLabel}
                className="inline-flex min-h-[44px] min-w-[120px] items-center justify-center gap-2 rounded-lg bg-[#ece6d6] px-4 text-sm font-semibold tracking-[0.2em] text-[#1a1a1c] hover:bg-white">
                <ToggleIcon size={16} aria-hidden="true" /> {toggleLabel.toUpperCase()}
              </button>
            )}
          </div>
        </div>
        <Reel pack={progress} spinning={playing} />
      </div>
      {status && <p role="status" className="mt-1 text-center text-xs text-[#b8b2a4]">{status}</p>}
      {(subtitle || details.length > 0) && (
        <dl className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-1 border-t border-[#3a3a40] pt-2 font-mono text-[11px] uppercase">
          {subtitle && (
            <div className="flex min-w-0 gap-1 @lg:hidden">
              <dt className="sr-only">Source</dt>
              <dd className="truncate text-[#ece6d6]">{subtitle}</dd>
            </div>
          )}
          {details.map(({ label, value }) => (
            <div key={label} className="flex min-w-0 gap-1">
              <dt className="text-[#8a857a]">{label}</dt>
              <dd className="truncate text-[#ece6d6]">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
