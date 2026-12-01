import { describe, expect, it } from 'vitest';
import { buildVoiceSourceCards, voiceSourceCardsSchema } from './sourceCards.js';

describe('buildVoiceSourceCards', () => {
  it('uses stored goal IDs, bounded display text and the first three distinct routes', () => {
    const goals = [
      { id: '..', title: 'Invalid goal' },
      { id: 'goal-bad\n', title: 'Invalid goal' },
      { id: 'goal-1', title: 'A'.repeat(300), horizon: '5-year', progress: 40, href: 'https://example.com' },
      { id: 'goal-2', title: 'Two' }, { id: 'goal-2', title: 'Two' },
      { id: 'goal-3', title: 'Three' }, { id: 'goal-4', title: 'Four' },
    ];
    const cards = buildVoiceSourceCards('goal_list', { ok: true, goals });
    expect(cards.map(card => card.href)).toEqual(['/goals/list/goal-1', '/goals/list/goal-2', '/goals/list/goal-3']);
    expect(cards[0]).toEqual({
      id: 'goal-1', kind: 'goal', title: `${'A'.repeat(119)}…`, subtitle: '5-year goal · 40% complete', href: '/goals/list/goal-1',
    });
    expect(voiceSourceCardsSchema.safeParse(cards).success).toBe(true);
    expect(voiceSourceCardsSchema.safeParse([...cards, cards[0]]).success).toBe(false);
    expect(voiceSourceCardsSchema.safeParse([{ ...cards[0], snippet: 'extra data' }]).success).toBe(false);
  });

  it('uses inbox IDs and excludes unannotated tools and failed or empty results', () => {
    const hit = { id: 'capture-1', text: 'Example capture', date: '2026-10-12' };
    const card = { id: hit.id, kind: 'brain_inbox', title: hit.text, subtitle: hit.date, href: '/brain/inbox?item=capture-1' };
    expect(buildVoiceSourceCards('brain_search', { ok: true, hits: [hit] })).toEqual([card]);
    expect(buildVoiceSourceCards('brain_list_recent', { ok: true, items: [hit] })).toEqual([card]);
    expect(buildVoiceSourceCards('brain_capture', { ok: true, ...hit })).toEqual([card]);
    expect(buildVoiceSourceCards('brain_search', { ok: true, hits: [] })).toEqual([]);
    expect(buildVoiceSourceCards('brain_search', { ok: false, hits: [hit] })).toEqual([]);
    expect(buildVoiceSourceCards('ui_read_page', { ok: true, sourceCards: [card] })).toEqual([]);
  });

  it.each([
    'https://example.com', 'javascript:alert(1)', '//example.com', '/\\example.com',
    '/goals/list/%2e%2e', '/goals/list/other', '/goals/list/g1#other', '/goals/list/g1\n',
  ])('rejects forged Ask href %j and ignores URLs in answer prose', (href) => {
    const source = { kind: 'goal', id: 'goal:g1', title: 'Goal', href };
    expect(buildVoiceSourceCards('ui_ask', {
      ok: true, sources: [source], content: 'Here is /goals/list/g1 and https://example.com',
    })).toEqual([]);
  });

  it.each([
    { kind: 'catalog', id: 'catalog:project-2:cat-project-1', title: 'Example', href: '/catalog/project-2/cat-project-1' },
    { kind: 'memory', id: 'memory:memory-1', title: 'Example', href: '/cos/memory/memory-1' },
  ])('accepts an exact Ask $kind record', (source) => {
    expect(buildVoiceSourceCards('ui_ask', { ok: true, sources: [source] })).toEqual([
      { ...source, kind: 'ask_source' },
    ]);
  });

  it('retains Ask sources with supported, exact destinations and skips section links', () => {
    const sources = [
      { kind: 'memory', id: 'memory:m1', title: 'Memory', href: '/brain/memory' },
      { kind: 'brain-note', id: 'brain-note:inbox:i1', title: 'Capture',
        href: '/brain/inbox?item=i1' },
      { kind: 'brain-note', id: 'brain-note:idea:i2', title: 'Idea',
        href: '/brain/memory/ideas/i2' },
      { kind: 'goal', id: 'goal:g1', title: 'Goal', href: '/goals/list/g1' },
    ];
    expect(buildVoiceSourceCards('ui_ask', { ok: true, sources }).map(card => card.href))
      .toEqual(sources.slice(1).map(source => source.href));
  });
});
