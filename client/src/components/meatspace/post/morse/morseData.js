import { safeReadJsonStorage, safeWriteStorage } from '../../../../lib/safeStorage';

export const MORSE_TABLE = {
  A: '.-',     B: '-...',   C: '-.-.',   D: '-..',    E: '.',      F: '..-.',
  G: '--.',    H: '....',   I: '..',     J: '.---',   K: '-.-',    L: '.-..',
  M: '--',     N: '-.',     O: '---',    P: '.--.',   Q: '--.-',   R: '.-.',
  S: '...',    T: '-',      U: '..-',    V: '...-',   W: '.--',    X: '-..-',
  Y: '-.--',   Z: '--..',
  0: '-----',  1: '.----',  2: '..---',  3: '...--',  4: '....-',
  5: '.....',  6: '-....',  7: '--...',  8: '---..',  9: '----.',
  '.': '.-.-.-', ',': '--..--', '?': '..--..', '/': '-..-.', '=': '-...-',
};

export const MORSE_LOOKUP = Object.fromEntries(Object.entries(MORSE_TABLE).map(([k, v]) => [v, k]));
export const MORSE_ENTRIES = Object.entries(MORSE_TABLE);

// Group entries by code length for the "Length" reference view.
export const MORSE_BY_LENGTH = MORSE_ENTRIES.reduce((acc, [ch, code]) => {
  (acc[code.length] ||= []).push([ch, code]);
  return acc;
}, {});

// Binary tree: walk left for `-` (DAH), right for `.` (DIT). Each node's path
// from the root spells its morse code; missing paths are nulls (e.g. `----`).
// Morse is timing-decoded rather than prefix-free, so a node can carry both a
// letter (e.g. E, T, A) AND have children for longer codes that extend it.
const MORSE_TREE = (() => {
  const root = { char: '·', code: '', dah: null, dit: null };
  for (const [ch, code] of MORSE_ENTRIES) {
    let node = root;
    for (const sym of code) {
      const k = sym === '-' ? 'dah' : 'dit';
      if (!node[k]) node[k] = { char: '', code: node.code + sym, dah: null, dit: null };
      node = node[k];
    }
    node.char = ch;
  }
  return root;
})();

// Tidy tree layout: true leaves (nodes with no dah/dit children) get
// sequential x-slots in left-to-right (dah-then-dit) order; every internal
// node's x is the midpoint of its children. This replaces nested equal-split
// `flex-1` divs — which gave a missing branch the same width as a populated
// one at every depth, so a lightly-populated subtree several levels down
// could visually squeeze/shift everything above it, including the root —
// with positions derived from each subtree's real size. The root always
// lands at the midpoint of its two top branches and every node keeps a
// stable, non-overlapping slot regardless of how deep/sparse its subtree is.
function layoutMorseTree(root) {
  const nodes = [];
  const edges = [];
  let nextLeafX = 0;

  function visit(node, depth) {
    if (!node) return null;
    let x;
    const dahPos = visit(node.dah, depth + 1);
    const ditPos = visit(node.dit, depth + 1);
    const childXs = [dahPos, ditPos].filter(Boolean).map((p) => p.x);
    if (childXs.length === 0) {
      x = nextLeafX;
      nextLeafX += 1;
    } else {
      x = childXs.reduce((a, b) => a + b, 0) / childXs.length;
    }
    if (dahPos) edges.push({ x1: x, y1: depth, x2: dahPos.x, y2: depth + 1, childCode: node.dah.code });
    if (ditPos) edges.push({ x1: x, y1: depth, x2: ditPos.x, y2: depth + 1, childCode: node.dit.code });
    const pos = { x, depth, node };
    nodes.push(pos);
    return pos;
  }

  visit(root, 0);
  const maxDepth = nodes.reduce((max, n) => Math.max(max, n.depth), 0);
  return { nodes, edges, width: Math.max(1, nextLeafX), maxDepth };
}

export const MORSE_TREE_LAYOUT = layoutMorseTree(MORSE_TREE);
export const TREE_SLOT_W = 26;
export const TREE_ROW_H = 34;

export const KOCH_ORDER = ['K', 'M', 'U', 'R', 'E', 'S', 'N', 'A', 'P', 'T', 'L', 'W', 'I', '.', 'J', 'Z', '=', 'F', 'O', 'Y', ',', 'V', 'G', '5', '/', 'Q', '9', '2', 'H', '3', '8', 'B', '?', '4', '7', 'C', '1', 'D', '6', '0', 'X'];

const PREFS_KEY = 'portos-post-morse-prefs';
// Base Koch level (K, M — the two-character start of the pool). localStorage is
// now a write-through cache; the server holds the authoritative level. A fresh
// install with no server level and no cache stays at this base (no regression).
export const DEFAULT_KOCH_LEVEL = 2;
const DEFAULT_PREFS = { wpm: 18, effectiveWpm: 18, hz: 700, kochLevel: DEFAULT_KOCH_LEVEL, bestAccuracy: 0, adaptivePractice: true, materialMode: 'groups' };

// Tone envelope ramp — fast enough to avoid clicks, slow enough to feel like a key
export const RAMP_SEC = 0.005;
export const TONE_GAIN = 0.25;

// Training log module name — passed as `module` on every submitTrainingEntry
// call from this trainer so POST's training stats can group Morse practice
// under one key regardless of which mode logged it.
export const TRAINING_MODULE = 'morse';

export const ROUND_SIZE = 10;

export function loadPrefs() {
  const parsed = safeReadJsonStorage(PREFS_KEY);
  return { ...DEFAULT_PREFS, ...parsed };
}

export function savePrefs(prefs) {
  safeWriteStorage(PREFS_KEY, JSON.stringify(prefs));
}

function scheduleTone(gain, startSec, durationSec) {
  gain.gain.setValueAtTime(0, startSec);
  gain.gain.linearRampToValueAtTime(TONE_GAIN, startSec + RAMP_SEC);
  gain.gain.setValueAtTime(TONE_GAIN, startSec + durationSec - RAMP_SEC);
  gain.gain.linearRampToValueAtTime(0, startSec + durationSec);
}

export function playMorse(ctx, text, { wpm, effectiveWpm, hz }) {
  const unit = 1.2 / wpm;
  const charSpaceUnits = 3 * (wpm / Math.max(1, effectiveWpm));
  const wordSpaceUnits = 7 * (wpm / Math.max(1, effectiveWpm));

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = hz;
  gain.gain.value = 0;
  osc.connect(gain).connect(ctx.destination);

  let t = ctx.currentTime + 0.05;
  const chars = text.toUpperCase().split('');
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ') {
      t += wordSpaceUnits * unit;
      continue;
    }
    const pattern = MORSE_TABLE[ch];
    if (!pattern) continue;
    for (let j = 0; j < pattern.length; j++) {
      const sym = pattern[j];
      const dur = (sym === '.' ? 1 : 3) * unit;
      scheduleTone(gain, t, dur);
      t += dur;
      if (j < pattern.length - 1) t += unit;
    }
    if (i < chars.length - 1 && chars[i + 1] !== ' ') {
      t += charSpaceUnits * unit;
    }
  }

  const endTime = t + 0.05;
  osc.start();
  osc.stop(endTime);

  return new Promise((resolve) => {
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
      resolve();
    };
  });
}

export function isNodeOnPath(node, currentPath) {
  // Root's placeholder char ('·') is truthy but isn't a real decoded
  // character — gate on `currentPath.length > 0` too so an idle/empty path
  // (reference-only view, or before the first key press) never lights up
  // the root as if it were the live-keyed match.
  const matched = !!node.char && currentPath.length > 0 && currentPath === node.code;
  const onPath = currentPath.length > 0 && currentPath.startsWith(node.code) && node.code !== currentPath;
  return { matched, onPath };
}

// Render a prompt or a guess as its Morse pattern. A guess can hold anything the
// user typed, so an unknown character reads as `?` rather than vanishing.
export function toMorse(text) {
  return text
    .split('')
    .map((char) => (char === ' ' ? '/' : MORSE_TABLE[char] || '?'))
    .join('   ');
}

// Flatten per-question copy results ({ prompt, guess, correct, responseMs }) into
// per-character sent→guessed items for the server's confusion matrix. Aligned
// positionally over the LONGER of prompt/guess so nothing is silently dropped:
//   - a missing/short guess char yields guessed '' (a miss, scored wrong);
//   - an EXTRA typed char beyond the prompt yields sent '' (an insertion). An
//     insertion has no transmitted character, so the server excludes empty-sent
//     items from the confusion matrix / per-character mastery, but still counts
//     them in the round's accuracy — so a `K`→`KM` round reads as an error, not a
//     perfect copy. The question's responseMs is attributed to each character.
export function resultsToItems(results) {
  const items = [];
  for (const r of results) {
    const promptChars = (r.prompt || '').toUpperCase().replace(/\s/g, '').split('');
    const guessChars = (r.guess || '').toUpperCase().replace(/\s/g, '').split('');
    const len = Math.max(promptChars.length, guessChars.length);
    for (let i = 0; i < len; i++) {
      const sent = promptChars[i] ?? '';
      const guessed = guessChars[i] ?? '';
      items.push({ sent, guessed, correct: sent === guessed, responseMs: r.responseMs ?? 0 });
    }
  }
  return items;
}
