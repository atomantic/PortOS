import { DOCUMENT_PALETTE } from '../../../../../server/lib/musicVideo/musicVideoDocumentPalette.js';
import { documentCameraView } from '../../../../../server/lib/musicVideo/musicVideoDocumentCamera.js';
import { createDocumentPainters, frameOf, isHighEnergy, pulse } from '../../../../../server/lib/musicVideo/musicVideoDocumentPainters.js';
import { narrativeFrameState } from '../../../../../server/lib/musicVideo/musicVideoNarrativeEvents.js';
import { imageEffectState, IMAGE_EFFECT_FOG_COLOR } from '../../../../../server/lib/musicVideo/musicVideoImageEffects.js';
import { formatPercent } from '../../../lib/formatters.js';
import { templateEffects } from '../../../../../server/lib/musicVideo/musicVideoTemplateEffects.js';

export function createDocumentTemplateDrawing(canvas, data, rig) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height, FPS = data.render.fps;
  const U = Math.min(W, H) / 1080;
  const style = data.composition?.style || {};
  const C = { ...DOCUMENT_PALETTE, paper: style.color || DOCUMENT_PALETTE.paper };
  const F = { stencil: px => `900 ${px}px "MV Stencil", Impact, sans-serif`, mono: (px, w = 400) => `${w} ${px}px "MV Mono", Menlo, monospace` };
  const beats = (data.song.beats || []).filter(Number.isFinite);
  const downs = (data.song.downbeats || []).filter(Number.isFinite);
  const sections = data.song.sections || [];
  const state = t => narrativeFrameState({ ...data.song, sections: data.song.narrativeSections || sections }, t, FPS);
  const HUD = data.composition?.overlay && data.composition.overlay.enabled !== false ? data.composition.overlay : null;
  const painters = createDocumentPainters({
    surface: () => ({ canvas, ctx, W, H, U }),
    fps: FPS,
    palette: C,
    fonts: F,
    hud: HUD,
    downs,
    beatReaction: (scene) => templateEffects(data.project, scene).beatReaction,
    formatPercent: (pct) => formatPercent(pct, { decimals: 0 }),
  });
  const CARDS = { title: painters.title };
  const cardFor = (scene) => (scene?.visualLayer === 'card' ? CARDS.title : null);

  painters.buildGrain();
  return {
    state,
    scene(t, scene, source, { index = 0, footage = false, effect = null, end = null, filter = null } = {}) {
      const s = state(t); t = s.t;
      const additions = templateEffects(data.project, scene);
      ctx.fillStyle = C.ink; ctx.fillRect(0, 0, W, H);
      if (!scene) return null;
      const card = cardFor(scene);
      const fx = !footage && source && effect ? imageEffectState(effect, (frameOf(t, FPS) - Math.round(scene.startSec * FPS)) / FPS, { fps: FPS }) : null;
      if (card) card(t, t - scene.startSec, scene.endSec - scene.startSec, scene, source, s);
      else if (source) {
        const energetic = isHighEnergy(t, sections) || scene.shotMode === 'performance';
        const punch = 1 + 0.018 * pulse(t, energetic ? beats : downs, 8) * s.reactiveGain * additions.beatReaction;
        const view = documentCameraView(rig, scene, t, { footage, index, aspect: W / H, beats, downbeats: downs, templateEffects: data.project.templateEffects });
        ctx.save();
        const filters = [filter, fx ? `contrast(${fx.contrast}) saturate(${fx.saturation})` : null].filter(Boolean);
        if (filters.length) ctx.filter = filters.join(' ');
        painters.drawCover(source, view, punch);
        if (fx?.end > 0 && end) { ctx.globalAlpha = fx.end; painters.drawCover(end, view, punch); }
        ctx.restore();
        if (fx) painters._flash(fx.fog, IMAGE_EFFECT_FOG_COLOR);
      }
      if (isHighEnergy(t, sections)) painters.glitch(t, pulse(t, downs, 8) * s.reactiveGain * additions.beatReaction);
      return fx;
    },
    finish(t, effect, scene) {
      const additions = templateEffects(data.project, scene);
      if (additions.vignette > 0) painters.vignette(additions.vignette);
      if (additions.grain > 0) painters.grain(t, additions.grain);
      if (effect) painters._flash(effect.flash);
    },
    hud: painters.drawHud,
  };
}
