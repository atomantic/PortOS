import { useEffect, useRef } from 'react';
import { drawTitleCard, TITLE_CARD_FONT_FACES } from '../../../../../server/lib/musicVideo/musicVideoTitleCard.js';
import { shotTextCard } from '../../../../../server/lib/film/shotText.js';
import { frameRatio } from '../../../../../server/lib/film/filmFrame.js';

const faces = new Map();
function loadFace(font) {
  const face = TITLE_CARD_FONT_FACES[font];
  if (!face || typeof FontFace !== 'function' || !document.fonts) return null;
  if (!faces.has(font)) {
    const bundle = new FontFace(face.family, `url(/fonts/title-card/${face.file})`, { weight: '100 900' });
    document.fonts.add(bundle);
    faces.set(font, bundle.load().catch(() => document.fonts.delete(bundle)));
  }
  return faces.get(font);
}

export default function FilmShotTextOverlay({ effect, startSec, endSec, clock, time, aspect }) {
  const canvas = useRef(null);
  const width = Math.round(1080 * frameRatio(aspect));
  useEffect(() => {
    const node = canvas.current;
    const ctx = node.getContext('2d');
    if (!ctx) return undefined;
    const card = shotTextCard(effect, startSec, endSec);
    let animation = 0;
    let cancelled = false;
    function draw(at) {
      ctx.clearRect(0, 0, width, 1080);
      drawTitleCard(ctx, card, at, { width, height: 1080 });
    }
    function tick() {
      draw(clock.read().t);
      animation = requestAnimationFrame(tick);
    }
    const fit = () => {
      const bounds = node.parentElement.getBoundingClientRect();
      const scale = Math.min(bounds.width / width, bounds.height / 1080);
      node.style.width = `${width * scale}px`;
      node.style.height = `${1080 * scale}px`;
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    observer?.observe(node.parentElement);
    fit();
    if (clock.playing) tick();
    else draw(time);
    loadFace(effect.font)?.then(() => { if (!cancelled && !clock.playing) draw(time); });
    return () => {
      cancelled = true;
      cancelAnimationFrame(animation);
      observer?.disconnect();
    };
  }, [effect, startSec, endSec, clock, time, width]);
  return <canvas ref={canvas} width={width} height={1080} role="img" aria-label={effect.text}
    className="pointer-events-none absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2" />;
}
