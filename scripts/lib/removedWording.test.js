import { describe, expect, it } from 'vitest';
import { COMMON_WORDING_LIMIT, testsStatingRemovedWording } from './removedWording.js';

const scan = (suites) => async (visit) => { Object.entries(suites).forEach(([path, source]) => { visit(path, source); }); };
const named = (before, after, suites) => testsStatingRemovedWording([{ before, after }], scan(suites));

describe('testsStatingRemovedWording', () => {
  it.each([
    ['a sentence', "throw new Error('Can\\'t reach the printer.');", "toThrow('Can\\'t reach the printer.')"],
    ['part of a sentence, as a pattern', "throw new Error('Could not reach the printer. Check its cable.');", 'toThrow(/reach the printer/i)'],
    ['a sentence with more around it', "const hint = 'check its cable';", 'toContain("Offline: check its cable.")'],
    ['text on a page', '<p className="hint">\n  No prints\n  are waiting\n</p>', "getByText('No prints are waiting')"],
    ['the fixed part of a template', 'const label = `Waiting for ${count} more prints today`;', "getByText('3 more prints today')"],
    ['a reason code', "return { reason: 'no-printer' };", "toEqual({ reason: 'no-printer' })"],
  ])('names a suite that states %s, once no changed module holds it', async (_, before, suite) => {
    const suites = { 'stating.test.js': suite, 'other.test.js': "toEqual({ reason: 'printer', hint: 'Load paper first' })" };
    expect(await named(before, '', suites)).toEqual(['stating.test.js']);
    // Still there, beside other edits.
    expect(await named(before, `${before}\nconst added = 'Load more paper';`, suites)).toEqual([]);
    // Moved to another module of the same change.
    expect(await testsStatingRemovedWording([{ before, after: null }, { before: null, after: before }], scan(suites))).toEqual([]);
    // A comment that quotes the old wording neither keeps it nor states it.
    expect(await named(before, `// ${before.replaceAll('\n', ' ')}`, suites)).toEqual(['stating.test.js']);
    expect(await named(before, '', { 'comment.test.js': `  // ${suite}` })).toEqual([]);
  });

  it('puts a whole removed text before a part of one, rare wording before common wording, and drops common speech', async () => {
    const before = "const texts = ['The printer is offline', 'No paper is left', 'Print queue is empty', 'Try again later'];";
    const stating = (text, count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`${text.toLowerCase().replaceAll(' ', '-')}-${i}.test.js`, `getByText('${text}')`]));
    const suites = { ...stating('printer is offline', 1), ...stating('No paper is left', 2), ...stating('Print queue is empty', 1), ...stating('Try again later', COMMON_WORDING_LIMIT + 1) };
    expect(await named(before, '', suites))
      .toEqual(['print-queue-is-empty-0.test.js', 'no-paper-is-left-0.test.js', 'no-paper-is-left-1.test.js', 'printer-is-offline-0.test.js']);
  });
});
