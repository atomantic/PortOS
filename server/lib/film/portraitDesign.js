/** Declarative portrait presentation, separate from native Film timeline edits. */
import { z } from '../schema/index.js';

export const PORTRAIT_WIDTH = 1080;
export const PORTRAIT_HEIGHT = 1920;
export const PORTRAIT_BRIEF_MAX = 4000;
export const DEFAULT_PORTRAIT_BRIEF = 'Preserve the entire finished film, original frame, shot order, music, mix and duration. Design cohesive top and bottom artwork for a native 9:16 presentation, using the film’s visual language. Do not crop, stretch, blur, repeat the video, or use empty filler. Keep text restrained, legible and out of the film picture.';

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const band = z.object({
  background: color,
  accent: color,
  foreground: color,
  motif: z.enum(['waves', 'rings', 'grid', 'rays', 'stripes']),
  title: z.string().max(48),
  subtitle: z.string().max(80),
}).strict();
export const portraitPlanSchema = z.object({ top: band, bottom: band, rationale: z.string().max(1200) }).strict();
const artFilename = z.string().max(255).regex(/^[a-zA-Z0-9][a-zA-Z0-9_. -]*\.png$/i).refine(s => !s.includes('..'));
export const portraitArtworkSchema = z.object({ top: artFilename, bottom: artFilename }).strict();
export const AUTHORED_PORTRAIT_PROFILES = Object.freeze(['portos-standard', 'h264-fast-crf17-6threads']);
const importedVideoSchema = z.object({
  videoHistoryId: z.string().regex(/^upload-[a-zA-Z0-9_-]{1,120}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  profile: z.enum(AUTHORED_PORTRAIT_PROFILES),
}).strict();
export const portraitDesignInputSchema = z.object({
  brief: z.string().trim().min(1).max(PORTRAIT_BRIEF_MAX),
  providerId: z.string().min(1).max(128).optional(),
  model: z.string().min(1).max(256).optional(),
  effort: z.string().max(40).optional(),
  artwork: portraitArtworkSchema.optional(),
  importedVideo: importedVideoSchema.optional(),
}).strict().refine(input => input.artwork ? !input.providerId && !input.model && !input.effort : Boolean(input.providerId && input.model && !input.importedVideo), {
  message: 'Choose an exact provider and model, or two explicit reviewed artwork strips.'
});

export function portraitGeometry({ width, height }) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < height || height <= 0) return null;
  const innerHeight = Math.max(2, Math.round((PORTRAIT_WIDTH * height / width) / 2) * 2);
  const top = Math.floor((PORTRAIT_HEIGHT - innerHeight) / 2);
  return { width: PORTRAIT_WIDTH, height: PORTRAIT_HEIGHT, pictureWidth: PORTRAIT_WIDTH, pictureHeight: innerHeight, top, bottom: PORTRAIT_HEIGHT - innerHeight - top };
}

const escapeXml = text => text.replace(/[&<>"']/g, v => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[v]);
const motifSvg = (kind, w, h) => {
  if (kind === 'rings') return [0.22, 0.37, 0.52, 0.67, 0.82, 0.97].map(r => `<circle cx="${w / 2}" cy="${h / 2}" r="${r * w / 2}"/>`).join('');
  if (kind === 'rays') return Array.from({ length: 28 }, (_, i) => `<path d="M ${w / 2} ${h / 2} L ${Math.round(w / 2 + w * Math.cos(i * Math.PI / 14))} ${Math.round(h / 2 + w * Math.sin(i * Math.PI / 14))}"/>`).join('');
  if (kind === 'grid') return Array.from({ length: 14 }, (_, i) => `<path d="M ${i * w / 13} 0 V ${h} M 0 ${i * h / 13} H ${w}"/>`).join('');
  if (kind === 'stripes') return Array.from({ length: 25 }, (_, i) => `<path d="M ${i * w / 17 - h} ${h} l ${h} -${h}"/>`).join('');
  return Array.from({ length: 11 }, (_, i) => `<path d="M 0 ${h * i / 10} Q ${w / 4} ${h * i / 10 - h / 4}, ${w / 2} ${h * i / 10} T ${w} ${h * i / 10}"/>`).join('');
};

/** Only our own vector instructions, never model-supplied SVG, scripts, paths, or FFmpeg. */
export function portraitBandSvg(raw, height) {
  const b = band.parse(raw);
  const w = PORTRAIT_WIDTH;
  const titleSize = Math.min(72, Math.floor(910 / Math.max(13, b.title.length * 0.7)), Math.floor(height / 5));
  const subSize = Math.min(34, Math.floor(950 / Math.max(22, b.subtitle.length * 0.66)), Math.floor(height / 10));
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${height}" viewBox="0 0 ${w} ${height}"><rect width="${w}" height="${height}" fill="${b.background}"/><g fill="none" stroke="${b.accent}" stroke-width="2" opacity="0.44">${motifSvg(b.motif, w, height)}</g><rect x="35" y="35" width="${w - 70}" height="${height - 70}" fill="none" stroke="${b.accent}" stroke-width="4"/><rect x="55" y="${Math.floor(height * 0.34)}" width="${w - 110}" height="${Math.floor(height * 0.35)}" fill="${b.background}" opacity="0.92"/><g fill="${b.foreground}" text-anchor="middle" font-family="sans-serif"><text font-weight="bold" x="${w / 2}" y="${Math.floor(height * 0.50)}" font-size="${titleSize}">${escapeXml(b.title)}</text><text x="${w / 2}" y="${Math.floor(height * 0.61)}" font-size="${subSize}">${escapeXml(b.subtitle)}</text></g></svg>`);
}
