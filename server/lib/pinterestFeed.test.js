/** Pure tests for the Pinterest board URL normalization rules. No network. */

import { describe, it, expect } from 'vitest';
import { normalizePinterestFeedUrl } from './pinterestFeed.js';

describe('normalizePinterestFeedUrl', () => {
  it('appends .rss to a board URL and keeps the human board URL', () => {
    expect(normalizePinterestFeedUrl('https://www.pinterest.com/jane/cyberpunk/')).toEqual({
      feedUrl: 'https://www.pinterest.com/jane/cyberpunk.rss',
      boardUrl: 'https://www.pinterest.com/jane/cyberpunk/',
      isSection: false,
    });
  });

  it('passes a .rss feed URL through (derives the board URL back)', () => {
    expect(normalizePinterestFeedUrl('https://www.pinterest.com/jane/cyberpunk.rss')).toEqual({
      feedUrl: 'https://www.pinterest.com/jane/cyberpunk.rss',
      boardUrl: 'https://www.pinterest.com/jane/cyberpunk/',
      isSection: false,
    });
  });

  it('collapses a board-section URL to the parent board feed (Pinterest has no section RSS)', () => {
    // A section path (3+ segments) has no RSS; appending .rss returns HTML → 0 pins.
    expect(normalizePinterestFeedUrl('https://www.pinterest.com/jane/cyberpunk/neon-alleys/')).toEqual({
      feedUrl: 'https://www.pinterest.com/jane/cyberpunk.rss',
      boardUrl: 'https://www.pinterest.com/jane/cyberpunk/neon-alleys/',
      isSection: true,
    });
  });

  it('collapses a section .rss URL to the parent board feed too', () => {
    expect(normalizePinterestFeedUrl('https://www.pinterest.com/jane/cyberpunk/neon-alleys.rss')).toEqual({
      feedUrl: 'https://www.pinterest.com/jane/cyberpunk.rss',
      boardUrl: 'https://www.pinterest.com/jane/cyberpunk/neon-alleys/',
      isSection: true,
    });
  });

  it('forces https and tolerates a trailing slash', () => {
    expect(normalizePinterestFeedUrl('http://pinterest.com/jane/board').feedUrl)
      .toBe('https://pinterest.com/jane/board.rss');
  });

  it('accepts a country subdomain of pinterest.com', () => {
    expect(normalizePinterestFeedUrl('https://br.pinterest.com/jane/board/').feedUrl)
      .toBe('https://br.pinterest.com/jane/board.rss');
  });

  it('accepts a two-part-TLD Pinterest domain (pinterest.co.uk)', () => {
    expect(normalizePinterestFeedUrl('https://pinterest.co.uk/jane/board/').feedUrl)
      .toBe('https://pinterest.co.uk/jane/board.rss');
  });

  it.each([
    ['empty', ''],
    ['not a url', 'not a url'],
    ['non-pinterest host', 'https://example.com/jane/board'],
    ['pinterest look-alike (suffix)', 'https://pinterest.com.evil.com/jane/board'],
    ['pinterest as attacker subdomain label', 'https://pinterest.evil.com/jane/board'],
    ['pinterest as attacker subdomain under ccTLD', 'https://pinterest.evil.co.uk/jane/board'],
    ['attacker-registered pinterest.<tld> (not a real Pinterest domain)', 'https://pinterest.zip/jane/board'],
    ['embedded brand name', 'https://evilpinterest.com/jane/board'],
    ['ftp scheme', 'ftp://pinterest.com/jane/board'],
    ['root path only', 'https://www.pinterest.com/'],
    ['profile link', 'https://www.pinterest.com/jane/'],
    ['single pin', 'https://www.pinterest.com/pin/123/'],
    ['API shortener instead of board', 'https://api.pinterest.com/url_shortener/code/redirect/'],
  ])('rejects %s with a 400', (_label, input) => {
    expect(() => normalizePinterestFeedUrl(input)).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_PINTEREST_URL' }));
  });
});
