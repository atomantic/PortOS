/**
 * Memorized-text rules: which lines can be drilled and whether a recalled word or line is right.
 *
 * A pure leaf shared by the drill generator, the server scorer, the launcher and
 * the practice page, so a drill is only offered when it can be built and the
 * verdict on screen is the one stored.
 */

const MIN_FILL_BLANK_WORDS = 3;

// Versioned protocol marker distinguishing the sequential typed Speed Run flow
// from legacy reveal-and-self-mark Speed Run clients (which remain exposure).
export const SPEED_RUN_TYPED_PROTOCOL = 'typed-v1';

export const memoryLineText = (line) => (typeof line === 'string' ? line : line?.text) || '';

/**
 * Canonical recallable lines for sequential typed Speed Run, preserving each
 * line's 0-based index into `item.content.lines` so chunk attribution stays
 * aligned with `chunk.lineRange`.
 */
export function speedRunRecallableLines(lines = []) {
  const recallable = [];
  for (let lineIndex = 0; lineIndex < (Array.isArray(lines) ? lines.length : 0); lineIndex++) {
    const line = lines[lineIndex];
    const text = memoryLineText(line);
    if (!normalizeRecall(text)) continue;
    recallable.push({
      lineIndex,
      text,
      elements: Array.isArray(line?.elements) ? line.elements : [],
    });
  }
  return recallable;
}

/**
 * Comparable form of recalled text. Only the words count: case, punctuation, the
 * curly quotes phone keyboards insert and the accents many keyboards lack do not.
 * Accents are dropped from Latin letters only, because in other scripts a mark can
 * be a vowel or make another letter.
 */
export function normalizeRecall(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/(?<=\p{Script=Latin})\p{M}+/gu, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/['’‘ʼ`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/** Right answers for a text: all its words or, as an ad-lib in brackets is optional, the words outside them. */
export function recallForms(expected) {
  const text = String(expected ?? '');
  return [...new Set([text, text.replace(/\([^)]*\)/g, ' ')].map(normalizeRecall))].filter(Boolean);
}

// "heart-beat", "heart beat" and "heartbeat" are the same recalled word.
const unspaced = (text) => text.replaceAll(' ', '');

export function isRecallMatch(answered, expected) {
  const given = unspaced(normalizeRecall(answered));
  return given !== '' && recallForms(expected).some(form => unspaced(form) === given);
}

// Cap credit on hinted sequence-recall questions so unassisted recall always
// outscores hinted attempts and leads to mastery.
export const SEQUENCE_HINT_CREDIT_CAP = 0.5;

// Upper bound for exact DP word alignment in sequence-recall scoring.
// Keeps exact LCS within ~80 KB / 40k steps; longer lines (including valid
// persisted memory passages) fall back to O((m + n) log m) greedy subsequence
// alignment instead of allocating a quadratic matrix.
export const SEQUENCE_MAX_ALIGNMENT_WORDS = 200;

const splitNormalizedWords = (text) => (text ? text.split(' ').filter(Boolean) : []);

function alignRecallWordsGreedy(givenWords, expectedWords) {
  const positionsByWord = new Map();
  for (let i = 0; i < givenWords.length; i++) {
    const word = givenWords[i];
    const list = positionsByWord.get(word);
    if (list) list.push(i);
    else positionsByWord.set(word, [i]);
  }

  const matchedExpectedIndices = new Set();
  let cursor = -1;
  let matched = 0;
  for (let j = 0; j < expectedWords.length; j++) {
    const list = positionsByWord.get(expectedWords[j]);
    if (!list) continue;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid] > cursor) hi = mid;
      else lo = mid + 1;
    }
    if (lo < list.length) {
      cursor = list[lo];
      matched++;
      matchedExpectedIndices.add(j);
    }
  }

  return { matched, matchedExpectedIndices };
}

/**
 * Longest Common Subsequence word alignment between expected and given
 * normalized word lists. Returns matched count and the indices in `expectedWords`
 * that were matched in order. Falls back to O((m + n) log m) greedy subsequence
 * alignment when either side exceeds SEQUENCE_MAX_ALIGNMENT_WORDS.
 */
function alignRecallWords(givenWords, expectedWords) {
  const m = givenWords.length;
  const n = expectedWords.length;
  if (!m || !n) return { matched: 0, matchedExpectedIndices: new Set() };
  if (m > SEQUENCE_MAX_ALIGNMENT_WORDS || n > SEQUENCE_MAX_ALIGNMENT_WORDS) {
    return alignRecallWordsGreedy(givenWords, expectedWords);
  }

  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (givenWords[i - 1] === expectedWords[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = dp[i - 1][j] >= dp[i][j - 1] ? dp[i - 1][j] : dp[i][j - 1];
      }
    }
  }

  const matchedExpectedIndices = new Set();
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (givenWords[i - 1] === expectedWords[j - 1]) {
      matchedExpectedIndices.add(j - 1);
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }

  return { matched: dp[m][n], matchedExpectedIndices };
}

/**
 * Score a sequence-recall answer by matched normalized word ratio.
 * Shared by client (usePostSession / PostDrillRunner) and server rescoring so
 * both paths produce identical credit, pass/fail, and missed-word feedback.
 */
export function scoreSequenceRecall(answered, expected, { hintUsed = false } = {}) {
  const forms = recallForms(expected);
  const primaryWords = splitNormalizedWords(forms[0] || '');
  const totalWords = primaryWords.length;
  const isHinted = hintUsed === true;

  if (totalWords === 0) {
    return {
      matchedWords: 0,
      totalWords: 0,
      wordRatio: 0,
      credit: 0,
      correct: false,
      missedWords: [],
      hintUsed: isHinted,
    };
  }

  const givenNorm = normalizeRecall(answered);
  if (!givenNorm) {
    return {
      matchedWords: 0,
      totalWords,
      wordRatio: 0,
      credit: 0,
      correct: false,
      missedWords: [...primaryWords],
      hintUsed: isHinted,
    };
  }

  if (isRecallMatch(answered, expected)) {
    const credit = isHinted ? Math.min(1, SEQUENCE_HINT_CREDIT_CAP) : 1;
    return {
      matchedWords: totalWords,
      totalWords,
      wordRatio: 1,
      credit,
      correct: !isHinted,
      missedWords: [],
      hintUsed: isHinted,
    };
  }

  const givenWords = splitNormalizedWords(givenNorm);
  let best = {
    matchedWords: 0,
    totalWords,
    wordRatio: 0,
    missedWords: [...primaryWords],
  };

  for (const form of forms) {
    const expectedWords = splitNormalizedWords(form);
    if (!expectedWords.length) continue;
    const { matched, matchedExpectedIndices } = alignRecallWords(givenWords, expectedWords);
    const denom = Math.max(expectedWords.length, givenWords.length);
    const wordRatio = denom > 0 ? matched / denom : 0;
    if (wordRatio > best.wordRatio || (wordRatio === best.wordRatio && matched > best.matchedWords)) {
      best = {
        matchedWords: matched,
        totalWords: expectedWords.length,
        wordRatio,
        missedWords: expectedWords.filter((_, idx) => !matchedExpectedIndices.has(idx)),
      };
    }
  }

  const credit = isHinted ? Math.min(best.wordRatio, SEQUENCE_HINT_CREDIT_CAP) : best.wordRatio;
  return {
    ...best,
    credit,
    correct: !isHinted && best.wordRatio >= 1,
    hintUsed: isHinted,
  };
}

/**
 * Resolve whether a supported memory drill, task, or training attempt uses
 * self-paced (untimed) mode. Explicit boolean markers on the object or its
 * `config`/`difficulty` always win. Missing markers default to `true` for
 * `memory-element-flash` (untimed pure accuracy) and `false` for
 * `memory-sequence` / `memory-fill-blank` (preserving legacy timed behavior).
 */
export function isMemoryDrillSelfPaced(drillType, source) {
  const defaultSelfPaced = drillType === 'memory-element-flash';
  if (!source || typeof source !== 'object') return defaultSelfPaced;
  if (typeof source.selfPaced === 'boolean') return source.selfPaced;
  if (typeof source.config?.selfPaced === 'boolean') return source.config.selfPaced;
  if (typeof source.difficulty?.selfPaced === 'boolean') return source.difficulty.selfPaced;
  return defaultSelfPaced;
}

/**
 * Resolve whether a memory-sequence drill, task, or training attempt uses
 * self-paced (untimed) mode. Explicit boolean markers on the object or its
 * `config`/`difficulty` win; missing markers default to `false` (legacy timed)
 * so pre-upgrade active and completed-unsaved runs stay consistent across
 * runner UI, client scoring, and server rescoring.
 */
export function isMemorySequenceSelfPaced(source) {
  return isMemoryDrillSelfPaced('memory-sequence', source);
}

function hasMemoryAnsweredValue(value) {
  if (Array.isArray(value)) {
    return value.some((entry) => entry?.value != null && String(entry.value).trim() !== '');
  }
  if (typeof value === 'string') return value.trim() !== '';
  return value !== null && value !== undefined;
}

function computeMemoryDrillScore(accuracy, answered, limitMs, selfPaced) {
  const totalResponseMs = answered.reduce((sum, q) => sum + (Number.isFinite(q?.responseMs) ? q.responseMs : 0), 0);
  const avgResponseMs = answered.length > 0 ? Math.round(totalResponseMs / answered.length) : null;
  const effectiveAvgMs = answered.length > 0 ? totalResponseMs / answered.length : limitMs;
  const speedBonus = Math.max(0, 1 - effectiveAvgMs / limitMs);
  const score = accuracy <= 0
    ? 0
    : selfPaced
      ? Math.min(100, Math.max(0, Math.round(accuracy * 100)))
      : Math.min(100, Math.max(0, Math.round(accuracy * (0.8 + speedBonus * 0.2) * 100)));
  return { score, avgResponseMs };
}

/**
 * Score a completed memory-sequence drill deterministically from its questions.
 * Shared by client buildDrillResult and server rescoring so both produce
 * identical per-question wordCredit, accuracy, completion, and score.
 * Passing `{ selfPaced: true }` scores on pure word-credit accuracy with no
 * speed bonus; omitted or `{ selfPaced: false }` preserves legacy timed scoring.
 */
export function scoreMemorySequenceDrill(questions = [], timeLimitMs = 120000, { selfPaced = false } = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const limitMs = Number.isFinite(timeLimitMs) && timeLimitMs > 0 ? timeLimitMs : 120000;

  const rescoredQuestions = list.map((q) => {
    const hintUsed = q?.hintUsed === true;
    if (typeof q?.expected !== 'string' || !q.expected.trim()) {
      const legacyCredit = q?.correct ? (hintUsed ? SEQUENCE_HINT_CREDIT_CAP : 1) : 0;
      return {
        ...q,
        correct: !hintUsed && Boolean(q?.correct),
        wordCredit: Math.round(legacyCredit * 10000) / 10000,
      };
    }
    const result = scoreSequenceRecall(q.answered, q.expected, { hintUsed });
    return {
      ...q,
      correct: result.correct,
      wordCredit: Math.round(result.credit * 10000) / 10000,
    };
  });

  const total = rescoredQuestions.length;
  const creditSum = rescoredQuestions.reduce((sum, q) => sum + (q.wordCredit || 0), 0);
  const accuracy = total > 0 ? creditSum / total : 0;
  const answered = rescoredQuestions.filter(q => typeof q?.answered === 'string' && q.answered.trim() !== '');
  const completion = total > 0 ? answered.length / total : 0;
  // Self-paced sequence recall is untimed, so score is pure word-credit accuracy.
  // Legacy timed runs scale the 20% speed bonus by accuracy so 0% accuracy yields 0.
  const { score, avgResponseMs } = computeMemoryDrillScore(accuracy, answered, limitMs, selfPaced);

  return {
    questions: rescoredQuestions,
    score,
    accuracy: total > 0 ? Math.round(accuracy * 10000) / 10000 : null,
    completion: total > 0 ? Math.round(completion * 10000) / 10000 : null,
    avgResponseMs,
    answeredCount: answered.length,
    totalCount: total,
  };
}

/**
 * Score a completed memory-fill-blank drill deterministically from its questions.
 * Normalizes multi-blank structured answers using `isRecallMatch`, recomputes
 * per-blank and question-level `correct` flags (never trusting client `correct`),
 * and preserves legacy scalar fallback behavior.
 */
export function scoreMemoryFillBlankDrill(questions = [], timeLimitMs = 120000, { selfPaced = false } = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const limitMs = Number.isFinite(timeLimitMs) && timeLimitMs > 0 ? timeLimitMs : 120000;

  let correctUnits = 0;
  let totalUnits = 0;

  const rescoredQuestions = list.map((q) => {
    const { correct: _qCorrect, ...qRest } = q || {};
    if (Array.isArray(q?.answered)) {
      const entries = q.answered.map((answer) => {
        const { correct: _aCorrect, ...answerRest } = answer || {};
        const raw = answer?.value;
        const value = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
        const expected = answer?.expected ?? (
          q.answered.length === 1 && typeof q.expected === 'string'
            ? q.expected
            : undefined
        );
        const correct = typeof expected === 'string' ? isRecallMatch(value, expected) : false;
        totalUnits += 1;
        if (correct) correctUnits += 1;
        return {
          ...answerRest,
          value,
          ...(expected !== undefined ? { expected } : {}),
          correct,
          ...(answer?.element !== undefined ? { element: answer.element } : {}),
        };
      });
      return {
        ...qRest,
        answered: entries,
        correct: entries.length > 0 && entries.every((entry) => entry.correct),
      };
    }

    const correct = typeof q?.expected === 'string' ? isRecallMatch(q.answered, q.expected) : false;
    totalUnits += 1;
    if (correct) correctUnits += 1;
    return {
      ...qRest,
      correct,
    };
  });

  const total = rescoredQuestions.length;
  const accuracy = totalUnits > 0 ? correctUnits / totalUnits : 0;
  const answered = rescoredQuestions.filter((q) => hasMemoryAnsweredValue(q?.answered));
  const completion = total > 0 ? answered.length / total : 0;
  const { score, avgResponseMs } = computeMemoryDrillScore(accuracy, answered, limitMs, selfPaced);

  return {
    questions: rescoredQuestions,
    score,
    accuracy: totalUnits > 0 ? Math.round(accuracy * 10000) / 10000 : null,
    completion: total > 0 ? Math.round(completion * 10000) / 10000 : null,
    avgResponseMs,
    answeredCount: answered.length,
    totalCount: total,
  };
}

/**
 * Score a completed memory-element-flash drill deterministically from its questions.
 * Evaluates each answer against `expected` using normalized text matching
 * (`isRecallMatch`) and computes pure-accuracy self-paced scores by default.
 */
export function scoreMemoryElementFlashDrill(questions = [], timeLimitMs = 120000, { selfPaced = true } = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const limitMs = Number.isFinite(timeLimitMs) && timeLimitMs > 0 ? timeLimitMs : 120000;

  let correctCount = 0;
  const rescoredQuestions = list.map((q) => {
    const { correct: _qCorrect, ...qRest } = q || {};
    const correct = typeof q?.expected === 'string' ? isRecallMatch(q.answered, q.expected) : false;
    if (correct) correctCount += 1;
    return {
      ...qRest,
      correct,
    };
  });

  const total = rescoredQuestions.length;
  const accuracy = total > 0 ? correctCount / total : 0;
  const answered = rescoredQuestions.filter((q) => hasMemoryAnsweredValue(q?.answered));
  const completion = total > 0 ? answered.length / total : 0;
  const { score, avgResponseMs } = computeMemoryDrillScore(accuracy, answered, limitMs, selfPaced);

  return {
    questions: rescoredQuestions,
    score,
    accuracy: total > 0 ? Math.round(accuracy * 10000) / 10000 : null,
    completion: total > 0 ? Math.round(completion * 10000) / 10000 : null,
    avgResponseMs,
    answeredCount: answered.length,
    totalCount: total,
  };
}

/**
 * Dispatch deterministic scoring for any supported POST memory drill type.
 * Returns `null` for unsupported drill types.
 */
export function scoreMemoryDrill(drillType, questions = [], timeLimitMs = 120000, options = {}) {
  switch (drillType) {
    case 'memory-sequence':
      return scoreMemorySequenceDrill(questions, timeLimitMs, options);
    case 'memory-fill-blank':
      return scoreMemoryFillBlankDrill(questions, timeLimitMs, options);
    case 'memory-element-flash':
      return scoreMemoryElementFlashDrill(questions, timeLimitMs, options);
    default:
      return null;
  }
}

/**
 * Format an on-demand initial-letter hint for a target lyric line.
 * Reveals the first letter/number of each token and masks all remaining
 * letters/numbers with underscores while preserving punctuation (including
 * internal apostrophes/hyphens), standalone punctuation, and one-letter tokens.
 */
export function formatSequenceFirstLetterHint(expected) {
  const text = String(expected ?? '').trim();
  if (!text) return '';
  return text.split(/\s+/).map((token) => {
    let revealedFirst = false;
    return token.replace(/[\p{L}\p{N}]/gu, (char) => {
      if (!revealedFirst) {
        revealedFirst = true;
        return char;
      }
      return '_';
    });
  }).join(' ');
}

/**
 * Format a graduated recall hint based on chunk mastery level:
 * - 0 (or missing/invalid): full first-letter hint for every word
 * - 1: partial hint showing the first letter of every other word
 * - 2: minimal hint showing only the word count
 * - 3+: null (no hint for mastered chunks or due spot checks)
 */
export function formatSequenceGraduatedHint(expected, hintLevel = 0) {
  const level = Number.isFinite(hintLevel) ? Math.max(0, Math.floor(hintLevel)) : 0;
  if (level >= 3) return null;

  const text = String(expected ?? '').trim();
  if (!text) return null;

  if (level === 0) {
    return formatSequenceFirstLetterHint(text);
  }

  const words = text.split(/\s+/);
  if (level === 1) {
    return words.map((token, index) => {
      if (index % 2 !== 0) return '____';
      const wordChars = token.match(/[\p{L}\p{N}]/gu);
      if (!wordChars || wordChars.length <= 1) return token;
      const firstWordIndex = token.search(/[\p{L}\p{N}]/u);
      return `${token.slice(0, firstWordIndex)}${wordChars[0]}___`;
    }).join(' ');
  }

  return words.length === 1 ? '(1 word)' : `(${words.length} words)`;
}

/** Indexes of the words that can be hidden. A lone dash or symbol cannot be recalled. */
export const recallableWords = (words) => words.flatMap((word, index) => (normalizeRecall(word) ? [index] : []));

/** Lines long enough to hide words from, each repeated line once. */
export function fillBlankLines(lines) {
  const seen = new Set();
  return (lines || []).filter((line) => {
    const text = memoryLineText(line);
    const key = normalizeRecall(text);
    if (seen.has(key) || recallableWords(text.split(/\s+/)).length < MIN_FILL_BLANK_WORDS) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Indexes of the lines that can be asked "what comes next?". A repeated line, such
 * as a chorus hook, is left out when different lines follow it, because one right
 * answer would be marked wrong, and when it is followed by itself. A line without
 * words, such as `***`, is neither asked nor expected.
 */
export function sequenceStarts(lines) {
  const starts = new Map();
  const keys = (lines || []).map(line => normalizeRecall(memoryLineText(line)));
  keys.slice(0, -1).forEach((key, index) => {
    const known = starts.get(key);
    if (known) known.next.add(keys[index + 1]);
    else starts.set(key, { index, next: new Set([keys[index + 1]]) });
  });
  return [...starts].filter(([key, { next }]) => key && next.size === 1 && !next.has(key) && !next.has('')).map(([, { index }]) => index);
}
