import { describe, expect, it } from 'vitest';
import { formatFilmClipRendererLabel } from './filmClipLanes.js';

describe('formatFilmClipRendererLabel', () => {
  it('formats lane IDs and provider-prefixed history model IDs across all clip renderers', () => {
    expect(formatFilmClipRendererLabel('grok')).toBe('Grok');
    expect(formatFilmClipRendererLabel('gemini')).toBe('Gemini Omni 1.2 Flash');
    expect(formatFilmClipRendererLabel('gemini:gemini-omni-1.2-flash')).toBe('Gemini Omni 1.2 Flash');
    expect(formatFilmClipRendererLabel('google')).toBe('Google Veo');
    expect(formatFilmClipRendererLabel('google:veo-3.1-generate-001')).toBe('Google Veo · Veo 3.1');
    expect(formatFilmClipRendererLabel('fal:fal-ai/minimax/hailuo-02/standard/image-to-video')).toBe('fal.ai · MiniMax Hailuo-02 Standard (image)');
    expect(formatFilmClipRendererLabel('runway:gen4.5')).toBe('Runway Gen-4.5');
    expect(formatFilmClipRendererLabel('runway:veo3.1')).toBe('Runway · Veo 3.1');
    expect(formatFilmClipRendererLabel('higgsfield:bytedance/seedance-2.5/image-to-video')).toBe('Higgsfield · Seedance 2.5');
    expect(formatFilmClipRendererLabel('higgsfield:kling-video/v4.0')).toBe('Higgsfield · Kling 4.0');
    expect(formatFilmClipRendererLabel('vivix:vivix-w1.2')).toBe('Vivix W1.2');
    expect(formatFilmClipRendererLabel('vivix:vivix-a1')).toBe('Vivix A1 Avatar');
  });

  it('formats bare catalog model IDs and falls back cleanly for unknown or local IDs', () => {
    expect(formatFilmClipRendererLabel('gemini-omni-1.2-flash')).toBe('Gemini Omni 1.2 Flash');
    expect(formatFilmClipRendererLabel('veo-3.1-fast-generate-001')).toBe('Veo 3.1 Fast');
    expect(formatFilmClipRendererLabel('gen4_turbo')).toBe('Runway Gen-4 Turbo');
    expect(formatFilmClipRendererLabel('vivix-w1.2-fast')).toBe('Vivix W1.2 Fast');
    expect(formatFilmClipRendererLabel('code-animation-film')).toBe('Code Animation');
    expect(formatFilmClipRendererLabel('ltx25_mlx_q8')).toBe('ltx25_mlx_q8');
    expect(formatFilmClipRendererLabel('fal:archived/unknown-model')).toBe('fal:archived/unknown-model');
    expect(formatFilmClipRendererLabel('')).toBe('');
    expect(formatFilmClipRendererLabel(null)).toBe('');
  });
});
