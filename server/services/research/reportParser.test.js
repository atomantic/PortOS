import { describe, expect, it } from 'vitest';
import { parseResearchReport } from './reportParser.js';

const SOURCES = `## Sources

[1] Example guide
Address: https://example.com/guide
Quote: Otters hold hands while they sleep.

[2] Example [annotated] study
Address: http://example.org/study?a=1
Quote: They do so to stay together.`;
const answer = (body, sources = SOURCES) => `${body}\n\n${sources}\n`;

describe('parseResearchReport', () => {
  it('separates the text from its numbered sources', () => {
    expect(parseResearchReport(answer('# Otters\r\n\r\nThey hold hands [1, 2].'))).toEqual({
      ok: true,
      body: '# Otters\n\nThey hold hands [1, 2].',
      sources: [
        { number: 1, title: 'Example guide', url: 'https://example.com/guide', quote: 'Otters hold hands while they sleep.' },
        { number: 2, title: 'Example [annotated] study', url: 'http://example.org/study?a=1', quote: 'They do so to stay together.' },
      ],
    });
  });

  it('keeps a report with a citation that points to no source, for the page to mark', () => {
    expect(parseResearchReport(answer('Text [1] and more [3].'))).toMatchObject({ ok: true, body: 'Text [1] and more [3].' });
  });

  it.each([
    ['no source list', 'Otters hold hands [1].', /no source list/],
    ['only a source list', SOURCES, /no text/],
    ['an empty source list', answer('Text [1].', '## Sources'), /list is empty/],
    ['no citation', answer('Otters hold hands.'), /cites none/],
    ['a citation only in code', answer('Use `list[1]`.\n\n```\nlist[2]\n```'), /cites none/],
    ['only citations outside the list', answer('Text [3].'), /cites none/],
    ['a gap in the numbers', answer('Text [1].', SOURCES.replace('[2]', '[3]')), /Source 2 does not start/],
    ['a missing quote', answer('Text [1].', SOURCES.replace(/\nQuote: They.*/, '')), /Source 2 has no quote/],
    ['a script address', answer('Text [1].', SOURCES.replace('https://example.com/guide', 'javascript:alert(1)')), /Source 1 has no web address/],
    ['text after the list', answer('Text [1].', `${SOURCES}\n\nI hope this helps.`), /Source 3 does not start/],
  ])('refuses an answer with %s', (_name, text, problem) => {
    expect(parseResearchReport(text)).toEqual({ ok: false, problem: expect.stringMatching(problem) });
  });
});
