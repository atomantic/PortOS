import { describe, it, expect, afterAll, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { conversationChunks, findMatch, queryTerms, CHUNK_CHARS } from '../../lib/brain/conversationTextIndex.js';
import { findConversationMatches, searchMemoryPage } from './conversationText.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-conversation-words-') }));

afterAll(cleanupTempDataRoots);

describe('conversation text words', () => {
  it('takes only words from a query, the last one as a prefix', () => {
    expect(queryTerms(`"Old' & Harbor!"  ligh`)).toEqual({ words: ['old', 'harbor'], prefix: 'ligh' });
    expect(queryTerms('!?… 🎉')).toBeNull();
  });

  it('keeps each word once and no row over the limit', () => {
    const texts = Array.from({ length: 30_000 }, (_, i) => `word${i} word0`);
    const chunks = conversationChunks({ title: 'T\u0000itle', messages: texts.map((text) => ({ text })) });

    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(CHUNK_CHARS);
    const words = chunks.join(' ').split(' ');
    expect(words).toHaveLength(new Set(words).size);
    expect(words.slice(0, 3)).toEqual(['t', 'itle', 'word0']);
  });

  it('opens at the first message with every word, else with one of them', () => {
    const messages = [
      { id: 'a', text: 'A harbor at night.' },
      { id: 'b', text: 'The old lighthouse above the HARBOR.' },
    ];

    expect(findMatch(messages, queryTerms('harbor light'))).toMatchObject({ messageId: 'b', snippet: expect.stringContaining('HARBOR') });
    expect(findMatch(messages, queryTerms('night light'))).toMatchObject({ messageId: 'a' });
    expect(findMatch(messages, queryTerms('volcano'))).toBeNull();
  });
});

describe('under the file backend', () => {
  it('offers no full-text search and still answers the list, without an error', async () => {
    await expect(findConversationMatches('harbor')).resolves.toBeNull();
    const page = await searchMemoryPage({ search: `no-such-text-${Date.now()}`, limit: 1 });
    expect(page).toMatchObject({ items: [], total: 0 });
    expect(page.fullTextUnavailable).toBeUndefined();
  });
});
