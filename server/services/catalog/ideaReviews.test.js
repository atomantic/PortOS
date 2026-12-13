import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ query: vi.fn(), provider: vi.fn(), access: vi.fn() }));
vi.mock('../../lib/db.js', () => ({ query: f.query }));
vi.mock('../../lib/splashProbe.js', () => ({ probeSplashEndpoint: vi.fn() }));
vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));
vi.mock('../provider/providers.js', () => ({ getProviderById: f.provider }));
vi.mock('../promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('../catalogDB/identityAccess.js', () => ({
  assertCatalogIdentityWritable: vi.fn(), getCatalogIdentityAccessForIds: f.access,
}));

import { queueIdeaReview, queueSelectedIdeaReviews } from './ideaReviews.js';
import { SPLASH_ORIGIN, SPLASH_MODEL } from '../../lib/splashRuntime.js';

const hugeText = 'A tide that keeps its own calendar. '.repeat(3000);
const ideas = {
  short: { id: 'idea-short', name: 'Moon pier', payload: { summary: 'A carpenter builds a pier that appears at low tide.' } },
  huge: { id: 'idea-huge', name: 'Tide ledger', payload: { notes: hugeText } },
  blank: { id: 'idea-blank', name: 'Empty page', payload: {} },
  fenced: { id: 'idea-fenced', name: 'Held idea', payload: { summary: 'Waiting on an identity merge.' } },
};

beforeEach(() => {
  vi.resetAllMocks();
  f.provider.mockResolvedValue({ id: 'splash', type: 'api', enabled: true, endpoint: `${SPLASH_ORIGIN}/v1`, models: [SPLASH_MODEL] });
  f.access.mockImplementation(async ids => new Map(ids.map(id => [id, { writable: id !== 'idea-fenced' }])));
  f.query.mockImplementation(async (sql, params) => {
    if (/FROM catalog_ingredients WHERE id = ANY/.test(sql)) return { rows: Object.values(ideas).filter(row => params[0].includes(row.id)) };
    if (/FROM catalog_ingredients WHERE id = \$1/.test(sql)) return { rows: Object.values(ideas).filter(row => row.id === params[0]) };
    if (/INSERT INTO catalog_idea_reviews/.test(sql)) return { rows: params[0].map(id => ({ ingredient_id: id })) };
    return { rows: [] };
  });
});

describe('idea review limits', () => {
  it('lists every skipped idea with its reason and the measured size', async () => {
    const result = await queueSelectedIdeaReviews(['idea-short', 'idea-huge', 'idea-blank', 'idea-fenced', 'idea-absent']);
    expect(result).toMatchObject({ queued: 1, alreadyCurrent: 0, skipped: 4 });
    expect(result.skippedIdeas).toHaveLength(4);
    expect(result.skippedIdeas).toEqual(expect.arrayContaining([
      { id: 'idea-absent', title: null, reason: 'not-found' },
      { id: 'idea-fenced', title: 'Held idea', reason: 'not-editable' },
      { id: 'idea-blank', title: 'Empty page', reason: 'no-text' },
      { id: 'idea-huge', title: 'Tide ledger', reason: 'over-limit', tokens: expect.any(Number), characters: expect.any(Number), limit: 16000 },
    ]));
    expect(result.skippedIdeas.find(item => item.reason === 'over-limit').tokens).toBeGreaterThan(16000);
  });

  it('names the size and the limit when a single over-size idea is refused', async () => {
    await expect(queueIdeaReview('idea-huge')).rejects.toMatchObject({
      status: 400, code: 'IDEA_REVIEW_OVER_LIMIT',
      message: expect.stringMatching(/about \d+ tokens \(\d+ characters\).*over the 16000-token limit/),
    });
  });

  it('asks for text, not a shorter idea, when there is none', async () => {
    await expect(queueIdeaReview('idea-blank')).rejects.toMatchObject({ status: 400, code: 'IDEA_REVIEW_NO_TEXT' });
  });
});
