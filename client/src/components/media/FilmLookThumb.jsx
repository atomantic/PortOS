import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { filmLookFilterMarkup, isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';

// Small enough that a full grid of stock previews composites cleanly without slowing the panel.
const WIDTH = 160;
const HEIGHT = 90;
const REST_FRAME = 17;
const PLAY_FPS = 12;

// Rich mini reference scene (bright specular lamp, warm skin/amber midtones, deep twilight shadows,
// and saturated red/teal accents) so stocks, bloom, halation, grain, B&W and gate borders read clearly
// even before a shot has media attached.
function StandInScene({ id }) {
  return (
    <svg viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice" className="block h-full w-full" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-sky`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1b2b4a" />
          <stop offset="52%" stopColor="#6c5268" />
          <stop offset="100%" stopColor="#d98c57" />
        </linearGradient>
        <radialGradient id={`${id}-lamp`} cx="0.72" cy="0.28" r="0.22">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="45%" stopColor="#fff3cf" />
          <stop offset="100%" stopColor="#fff3cf" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="160" height="90" fill={`url(#${id}-sky)`} />
      <rect x="0" y="56" width="160" height="34" fill="#171923" />
      <rect x="14" y="28" width="38" height="44" fill="#2d3345" />
      <rect x="21" y="35" width="10" height="14" fill="#ffe6b5" />
      <rect x="35" y="35" width="10" height="14" fill="#ffffff" />
      <circle cx="78" cy="46" r="14" fill="#d8a27c" />
      <rect x="64" y="59" width="28" height="24" rx="8" fill="#a8343b" />
      <rect x="106" y="42" width="18" height="30" fill="#1f8a7b" />
      <circle cx="115" cy="25" r="18" fill={`url(#${id}-lamp)`} />
      <circle cx="115" cy="25" r="5.5" fill="#ffffff" />
    </svg>
  );
}

/**
 * Compact 16:9 visual preview tile of a film look, rendered with the same
 * `filmLookFilterMarkup` pipeline as the Stage and final render over `src`
 * (the active shot's picture) or a rich reference scene. At rest it shows a
 * single frame; with `playing` (hover/focus) it steps grain, dust, scratches,
 * flicker and breath live.
 */
export default function FilmLookThumb({ look, src = null, playing = false, className = '' }) {
  const uid = useId().replace(/:/g, '');
  const filterId = `portos-look-thumb-${uid}`;
  const hostRef = useRef(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  const [imgFailed, setImgFailed] = useState(false);
  const [frame, setFrame] = useState(REST_FRAME);

  useEffect(() => { setImgFailed(false); }, [src]);

  useEffect(() => {
    const node = hostRef.current;
    if (!node || visible || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: '120px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!playing) {
      setFrame(REST_FRAME);
      return undefined;
    }
    let handle = 0;
    let started = null;
    let last = REST_FRAME;
    const tick = (now) => {
      if (started == null) started = now;
      const next = REST_FRAME + (Math.floor(((now - started) / 1000) * PLAY_FPS) % 60);
      if (next !== last) {
        last = next;
        setFrame(next);
      }
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [playing]);

  const normalized = useMemo(() => normalizeFilmLook(look), [look]);
  const active = Boolean(normalized && !isFilmLookNeutral(normalized));
  const built = useMemo(
    () => (visible && active ? filmLookFilterMarkup(normalized, { frame, width: WIDTH, height: HEIGHT, id: filterId }) : null),
    [visible, active, normalized, frame, filterId],
  );
  const showImage = Boolean(src && !imgFailed);

  return (
    <span
      ref={hostRef}
      aria-hidden="true"
      className={`relative block aspect-video w-full overflow-hidden rounded-sm bg-black ${className}`}
    >
      {built && <span className="pointer-events-none absolute h-0 w-0 overflow-hidden" dangerouslySetInnerHTML={{ __html: built.svg }} />}
      <span
        className="block h-full w-full"
        style={{ filter: built?.active ? built.css : undefined }}
      >
        {showImage ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={() => setImgFailed(true)}
            className="block h-full w-full object-cover"
          />
        ) : (
          <StandInScene id={uid} />
        )}
      </span>
    </span>
  );
}
