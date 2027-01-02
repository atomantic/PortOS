import { describe, expect, it } from 'vitest';
import { CREDITS_OUTRO_LIMITS } from './musicVideoCreditsOutro.js';
import { applyFestivalVariant, festivalVariantBlocker, normalizeFestivalVariants } from './musicVideoFestivalVariants.js';

const variant = { id: 'fv-example-1', festival: 'Example Festival', titleCardLine: 'Official Selection', creditsRole: '', creditsLine: '' };
const project = {
  renderHistoryId: 'master-1',
  titleCard: { enabled: true, title: 'Song', artist: 'Artist', extra: 'Live take' },
  creditsOutro: { enabled: true, title: 'Song', lines: Array.from({ length: CREDITS_OUTRO_LIMITS.linesMax }, (_, i) => ({ role: `Role ${i}`, name: 'Name' })) },
};

describe('festival variants', () => {
  it('replaces the title card extra line and keeps the festival credit when the credits are already full', () => {
    const applied = applyFestivalVariant(project, variant);
    expect(applied.titleCard).toMatchObject({ title: 'Song', artist: 'Artist', extra: 'Official Selection' });
    expect(applied.creditsOutro.lines).toHaveLength(CREDITS_OUTRO_LIMITS.linesMax);
    expect(applied.creditsOutro.lines.at(-1)).toEqual({ role: 'Official submission', name: 'Example Festival' });
    expect(project.titleCard.extra).toBe('Live take');
  });

  it('names what is missing before a variant can render', () => {
    expect(festivalVariantBlocker(project)).toBeNull();
    expect(festivalVariantBlocker({ ...project, titleCard: { ...project.titleCard, enabled: false } })).toMatch(/title card/);
    expect(festivalVariantBlocker({ ...project, creditsOutro: null })).toMatch(/credits ending/);
  });

  it('preserves only valid known-destination partial publication markers', () => {
    const marker = { historyId: 'variant-render', startedAt: '2026-11-29T00:00:00.000Z' };
    const [stored] = normalizeFestivalVariants([{ ...variant, pendingPublication: { 'youtube-unlisted': marker, vimeo: marker } }]);
    expect(stored.pendingPublication).toEqual({ 'youtube-unlisted': marker });
    expect(normalizeFestivalVariants([{ ...variant, pendingPublication: { 'youtube-unlisted': { historyId: 'variant-render' } } }])[0]).not.toHaveProperty('pendingPublication');
  });

  it('drops malformed entries, duplicate ids and publications at unknown destinations', () => {
    const stored = normalizeFestivalVariants([
      { ...variant, published: { 'youtube-unlisted': { url: 'https://youtu.be/example01' }, vimeo: { url: 'https://vimeo.com/1' } } },
      { ...variant, festival: 'Duplicate' },
      { id: 'bad', festival: 'Nope' },
    ]);
    expect(stored).toHaveLength(1);
    expect(Object.keys(stored[0].published)).toEqual(['youtube-unlisted']);
  });
});
