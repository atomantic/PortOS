// A shot's text over its picture, on the film clock: the simple styles on a canvas, a designed title in its sandboxed frame.
import { useEffect, useRef } from 'react';
import { drawTitleCard, TITLE_CARD_FONT_FACES } from '../../../../../server/lib/musicVideo/musicVideoTitleCard.js';
import { shotTextCard, shotTextWindow } from '../../../../../server/lib/film/shotText.js';
import { activeTitleVersion, TITLE_DESIGN_FONTS } from '../../../../../server/lib/film/title/titleDesign.js';
import { frameRatio } from '../../../../../server/lib/film/filmFrame.js';
import TitleDesignFrame from '../text/TitleDesignFrame.jsx';
import useFittedFrame from '../text/useFittedFrame.js';

// The painter's own names for the two lyric faces are the design fonts' Archivo and Plex Mono files.
const FACES = { ...TITLE_CARD_FONT_FACES, display: TITLE_DESIGN_FONTS.find(({ id }) => id === 'sans'), mono: TITLE_DESIGN_FONTS.find(({ id }) => id === 'mono') };
const faces = new Map();
function loadFace(font) {
  const face = FACES[font];
  if (!face || typeof FontFace !== 'function' || !document.fonts) return null;
  if (!faces.has(font)) {
    const bundle = new FontFace(face.family, `url(/fonts/title-card/${face.file})`, { weight: '100 900' });
    document.fonts.add(bundle);
    faces.set(font, bundle.load().catch(() => document.fonts.delete(bundle)));
  }
  return faces.get(font);
}

function SimpleText({ effect, startSec, endSec, clock, time, aspect }) {
  const canvas = useRef(null);
  const ratio = frameRatio(aspect);
  const width = Math.round(1080 * ratio);
  useFittedFrame(canvas, ratio);
  useEffect(() => {
    const ctx = canvas.current.getContext('2d');
    if (!ctx) return undefined;
    const card = shotTextCard(effect, startSec, endSec);
    let animation = 0;
    let cancelled = false;
    function draw(at) {
      ctx.clearRect(0, 0, width, 1080);
      if (card) drawTitleCard(ctx, card, at, { width, height: 1080 });
    }
    function tick() {
      draw(clock.read().t);
      animation = requestAnimationFrame(tick);
    }
    if (clock.playing) tick();
    else draw(time);
    loadFace(effect.font)?.then(() => { if (!cancelled && !clock.playing) draw(time); });
    return () => {
      cancelled = true;
      cancelAnimationFrame(animation);
    };
  }, [effect, startSec, endSec, clock, time, width]);
  return <canvas ref={canvas} width={width} height={1080} role="img" aria-label={effect.text}
    className="pointer-events-none absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2" />;
}

export default function FilmShotTextOverlay({ effect, startSec, endSec, clock, time, aspect }) {
  if (effect.hidden) return null;
  const version = activeTitleVersion(effect.design);
  if (!version) return <SimpleText effect={effect} startSec={startSec} endSec={endSec} clock={clock} time={time} aspect={aspect} />;
  const window = shotTextWindow(effect, startSec, endSec);
  // Remount the size observer and worker handshake with the iframe when the drawing changes.
  return window && <TitleDesignFrame key={version.code} code={version.code} placement={effect.designPlacement} title={effect.text} subtitle={effect.subtitle}
    window={window} clock={clock} time={time} aspect={aspect} />;
}
