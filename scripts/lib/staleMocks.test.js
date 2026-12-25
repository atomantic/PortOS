import { describe, expect, it } from 'vitest';
import { factoryMockKeys, suitesWithStaleMocks } from './staleMocks.js';

describe('factoryMockKeys', () => {
  it('does not let a later vi.importActual call suppress an earlier wholesale mock', () => {
    // Mirrors server/lib/safeUrlFetch.test.js:L18-L20 + L208.
    const source = [
      "vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));",
      "vi.mock('./pinnedHttpRequest.js', () => ({",
      '  pinnedHttpRequest: (...a) => fetchMock(...a),',
      '}));',
      "it('tests real transport', async () => {",
      "  const { pinnedHttpRequest } = await vi.importActual('./pinnedHttpRequest.js');",
      '  expect(pinnedHttpRequest).toBeTypeOf("function");',
      '});',
    ].join('\n');
    expect(factoryMockKeys(source)).toEqual(new Set(['node:dns/promises', 'pinnedHttpRequest']));
  });

  it('ignores comments mentioning importActual or importOriginal between and inside mocks', () => {
    // Mirrors server/routes/catalogDesign.test.js:L24-L28.
    const source = [
      "vi.mock('../services/promptRunner.js', () => ({",
      '  // Not using importOriginal here.',
      '  resolveProviderAndModel: state.resolve,',
      '}));',
      '// The real resolver (loaded with vi.importActual) reads this registry.',
      "vi.mock('../services/provider/providers.js', () => ({ getProviderById: state.providerById }));",
    ].join('\n');
    expect(factoryMockKeys(source)).toEqual(new Set(['promptRunner', 'providers']));
  });

  it('excludes real passthrough factories in arrow, block, and template expression bodies', () => {
    const source = [
      "vi.mock('./arrow.js', async (importOriginal) => ({ ...(await importOriginal()), a: 1 }));",
      "vi.mock('./block.js', async () => { const actual = await vi.importActual('./block.js'); return { ...actual }; });",
      "vi.doMock('./tpl.js', async () => ({ label: `${(await vi.importActual('./tpl.js')).name}` }));",
      "vi.doMock('./wholesale.js', () => ({ only: 'importActual', tpl: `importOriginal` }));",
    ].join('\n');
    expect(factoryMockKeys(source)).toEqual(new Set(['wholesale']));
  });

  it('keeps parentheses balanced across strings, template literals, and regexes', () => {
    const source = [
      "vi.mock('./regexAndStrings.js', () => ({ close: ')', re: /\\)/, tpl: `)` }));",
      "const real = await vi.importActual('./regexAndStrings.js');",
      "vi.mock('./openInRegex.js', async () => { const r = /\\(/; return await vi.importActual('./openInRegex.js'); });",
    ].join('\n');
    expect(factoryMockKeys(source)).toEqual(new Set(['regexAndStrings']));
  });

  it('accepts static template specifiers and ignores dynamic template specifiers, automocks, and member calls', () => {
    const source = [
      'vi.mock(`./staticTemplate.js`, () => ({ a: 1 }));',
      'vi.mock(`./${dynamic}.js`, () => ({ a: 1 }));',
      "vi.mock('./automockOnly.js');",
      "other.vi.mock('./memberCall.js', () => ({ a: 1 }));",
    ].join('\n');
    expect(factoryMockKeys(source)).toEqual(new Set(['staticTemplate']));
  });

  it('retries with jsx disabled on non-JSX TypeScript syntax', () => {
    const source = [
      'const identity = <T>(value: T) => value;',
      'const asserted = <Thing>value;',
      "vi.mock('./typed.js', () => ({ fn: identity }));",
      "const real = await vi.importActual('./typed.js');",
    ].join('\n');
    expect(factoryMockKeys(source)).toEqual(new Set(['typed']));
  });

  it('falls back to a parenthesis-bounded scan without throwing on malformed syntax', () => {
    const source = [
      "vi.mock('./survives.js', () => ({ ok: true }));",
      "vi.mock('./skipped.js', async (importOriginal) => ({ ...(await importOriginal()) }));",
      'vi.mock(`./${dynamic}.js`, () => ({ ok: true }));',
      'const broken = `${unterminated;',
      "await vi.importActual('./survives.js');",
    ].join('\n');
    expect(factoryMockKeys(source)).toEqual(new Set(['survives']));
  });
});

describe('suitesWithStaleMocks', () => {
  it('flags a suite whose wholesale mock is followed by an unrelated vi.importActual call', async () => {
    const suiteText = [
      "vi.mock('./pinnedHttpRequest.js', () => ({ pinnedHttpRequest: vi.fn() }));",
      "it('uses real module', async () => { await vi.importActual('./pinnedHttpRequest.js'); });",
    ].join('\n');
    const stale = await suitesWithStaleMocks([{
      source: 'server/lib/safeUrlFetch.js',
      before: "import { pinnedHttpRequest } from './pinnedHttpRequest.js';",
      after: "import { pinnedHttpRequest, newHelper } from './pinnedHttpRequest.js';",
      suites: ['server/lib/safeUrlFetch.test.js'],
    }], async () => ({ text: suiteText, mocks: factoryMockKeys(suiteText) }));
    expect(stale).toEqual(['server/lib/safeUrlFetch.test.js']);
  });
});
