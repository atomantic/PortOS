/**
 * Tests that state wording a change removes: a message, a label or a reason code that no changed module holds any more.
 *
 * Import distance misses them. Such a test can sit several imports away, and it turns `main` red after the merge.
 * Builtins only: the CI planner runs before `npm ci`.
 */

/** Wording that more suites than this state is common speech, not a trace of the removed text. */
export const COMMON_WORDING_LIMIT = 5;

// Patterns rather than the tokenizer, which skips JSX text. A misread quote only adds or loses a candidate,
// and `main` still runs every test.
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/?\*).*$/gm;
const QUOTED_RE = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
const JSX_TEXT_RE = /(?<!=)>([^<>{}=;]+)(?=[<{])/g;
const REGEX_RE = /(?<=[(,=:[\s!&|])\/((?:[^/\\\n]|\\.)+)\/[a-z]*/g;
const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

const withoutComments = (source) => source.replace(COMMENT_LINE_RE, '');
const plain = (text) => text.replace(/\\[nrt]/g, ' ').replace(/\\(.)/g, '$1').replace(/\s+/g, ' ').trim().toLowerCase();

function wordPairs(text) {
  const words = text.match(WORD_RE) ?? [];
  return words.slice(1).map((word, i) => `${words[i]} ${word}`);
}

const isPhrase = (text) => text.length >= 8 && text.includes(' ') && wordPairs(text).length > 0;
const isCode = (text) => /^[\w-]{6,}$/.test(text);

/** What `source` can show or compare, in lower case: strings, the fixed parts of templates, JSX text and regex runs. */
function textsOf(source) {
  const code = withoutComments(source);
  const texts = [];
  for (const [, single, double, template] of code.matchAll(QUOTED_RE)) texts.push(...template?.split(/\$\{[^}]*\}/) ?? [single ?? double]);
  for (const [, text] of code.matchAll(JSX_TEXT_RE)) texts.push(text);
  for (const [, body] of code.matchAll(REGEX_RE)) texts.push(...body.split(/\\[sSdDwWbB][+*?]?|\.[+*]\??|[()|^$[\]]/));
  return new Set(texts.map(plain));
}

/**
 * @param {{ before?: string|null, after?: string|null }[]} changes each changed module's source before and after
 * @param {(visit: (suite: string, source: string) => void) => Promise<void>} scanSuites visits every candidate suite
 * @returns {Promise<string[]>} the suites that state removed wording, the strongest evidence first
 */
export async function testsStatingRemovedWording(changes, scanSuites) {
  const modules = changes.map(({ before, after }) => ({
    before: textsOf(before ?? ''), after: textsOf(after ?? ''), code: plain(withoutComments(after ?? '')),
  }));
  // Wording that moved to another place in the change is not gone.
  const added = modules.flatMap(({ before, after }) => [...after].filter((text) => !before.has(text))).join('\n');
  const removed = new Set(modules.flatMap(({ before, code }) => [...before]
    .filter((text) => (isPhrase(text) || isCode(text)) && !code.includes(text) && !added.includes(text))));
  if (removed.size === 0) return [];

  const phrasesByPair = new Map();
  for (const phrase of removed) {
    for (const pair of wordPairs(phrase)) phrasesByPair.set(pair, (phrasesByPair.get(pair) ?? new Set()).add(phrase));
  }
  // A suite may state part of a removed sentence, or more than it: the shorter text is the wording they share.
  const sharedWording = (text) => {
    if (removed.has(text)) return [text];
    if (!isPhrase(text)) return [];
    const phrases = new Set(wordPairs(text).flatMap((pair) => [...phrasesByPair.get(pair) ?? []]));
    return [...phrases].flatMap((phrase) => {
      if (text.includes(phrase)) return [phrase];
      return phrase.includes(text) && !added.includes(text) ? [text] : [];
    });
  };
  const suitesByWording = new Map();
  await scanSuites((suite, source) => {
    for (const text of textsOf(source)) {
      for (const wording of sharedWording(text)) suitesByWording.set(wording, (suitesByWording.get(wording) ?? new Set()).add(suite));
    }
  });

  // A whole removed text says more than a part of one, and rare wording says more than common wording.
  const rank = new Map();
  for (const [wording, suites] of suitesByWording) {
    if (suites.size > COMMON_WORDING_LIMIT) continue;
    const place = suites.size + (removed.has(wording) ? 0 : COMMON_WORDING_LIMIT);
    suites.forEach((suite) => { rank.set(suite, Math.min(rank.get(suite) ?? place, place)); });
  }
  return [...rank].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1)).map(([suite]) => suite);
}
