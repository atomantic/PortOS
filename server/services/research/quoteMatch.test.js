import { describe, expect, it } from 'vitest';
import { findQuote, preparePage } from './quoteMatch.js';

const PAGE = 'Study notes. The “sea otters’” rafts held 15 animals\u00a0on average,\n and unable to drift apart. Costs rose -5% to 1,500 in 10² cases.';
const find = (page, quote) => findQuote(preparePage(page), quote);
const found = (quote, page = PAGE) => find(page, quote)?.found;

describe('findQuote', () => {
  it.each([
    ['other spacing', 'rafts  held\n15 animals on average'],
    ['straight quotation marks', 'The "sea otters\'" rafts'],
    ['marks around the whole quote', '"rafts held 15 animals"'],
    ['other capitals', 'STUDY NOTES. the “Sea Otters’” RAFTS'],
    ['a zero-width space', 'raf\u200bts held'],
  ])('finds a quote that differs only in %s', (_name, quote) => {
    expect(found(quote)).toBe(true);
  });

  it.each([
    ['a changed number', 'rafts held 16 animals'],
    ['the tail of a number', '5 animals on average'],
    ['the head of a number', 'rafts held 1'],
    ['part of a grouped number', '500 in'],
    ['a dropped sign', '5% to 1,500'],
    ['a superscript read as a digit', 'in 102 cases'],
    ['the tail of a word', 'able to drift apart'],
    ['a changed word', 'rafts held 15 otters'],
    ['an ellipsis', 'rafts held ... on average'],
  ])('does not find %s', (_name, quote) => {
    expect(found(quote)).toBe(false);
  });

  it('finds text in a script written without spaces', () => {
    expect(found('ラッコは手を', '説明ではラッコは手をつなぐ。')).toBe(true);
  });

  it.each(['', '   ', '""', '“ ”', '…', '-'])('has nothing to look for in %j, which is never found', (quote) => {
    expect(find(PAGE, quote)).toBeNull();
  });

  it('keeps a short excerpt in the page\'s own words', () => {
    const page = `${'Before. '.repeat(100)}Otters HOLD hands.${' After.'.repeat(100)}`;
    const { excerpt } = find(page, 'otters hold hands');
    expect(excerpt).toContain('Otters HOLD hands');
    expect(excerpt.length).toBeLessThanOrEqual(242);
    expect(find(page, page).excerpt.length).toBeLessThanOrEqual(242);
  });
});
