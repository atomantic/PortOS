/**
 * Rule:
 *   1. Migrated shared primitives (`src/components/ui/FormField.jsx`), the app shell (`src/components/Layout.jsx`), and migrated product surfaces (`src/components/feature-agents/`, `src/pages/FeatureAgents.jsx`, `src/pages/FeatureAgentDetail.jsx`) must contain zero raw neutral Tailwind utilities (`gray`, `slate`, `zinc`, `neutral`, `stone`), except fixed-light ink (shades 50–500 and hover/focus/group-hover variants) inside `.always-dark` or `.bg-black` / `bg-black/*` overlays (outside `.port-themed-surface`).
 *   2. Every directory under `client/src/` must stay at or below its committed ratchet baseline in `neutralPaletteRatchet.json` (unlisted/clean directories have a ceiling of 0).
 *   3. While legacy neutral utilities remain in the codebase, `legacyThemeAliases.css` keeps temporary alias rules for previously unaliased hover/opacity/border neutral utilities and `themes/day.css` preserves fixed-light hover/focus exceptions inside `.always-dark` and `.bg-black` overlays.
 * Fix: Replace raw neutral palette utilities with semantic `port-*` tokens (`text-port-text`, `text-port-text-muted`, `text-port-text-subtle`, `bg-port-bg`, `bg-port-card`, `border-port-border`) or run `node scripts/migrate-semantic-tokens.js --write <path>` and lower the ratchet manifest.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test `.js`/`.jsx` sources under `client/src` (comments masked).
 *   - Dynamically assembled class names built from runtime variables.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { lineOf, maskComments } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';
import { readBundledCss } from '../../readBundledCss.js';
import {
  findFixedDarkRanges,
  isFixedLightInkToken,
  isOffsetInRanges,
} from '../../../../../scripts/migrate-semantic-tokens.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');
const MANIFEST_PATH = join(import.meta.dirname, 'neutralPaletteRatchet.json');

const RAW_NEUTRAL_RE = /(?<![\w:-])(?:(?:hover|focus|active|group-hover|focus-within|focus-visible|disabled|placeholder):)*(?:text|bg|border|ring|divide|outline|from|via|to|placeholder|decoration|accent|caret|fill|stroke)-(?:gray|slate|zinc|neutral|stone)-\d+(?:\/\d+)?(?![\w/-])/g;

const CLEAN_FILES = [
  'src/components/ui/FormField.jsx',
  'src/components/Layout.jsx',
  'src/pages/FeatureAgents.jsx',
  'src/pages/FeatureAgentDetail.jsx',
];

const CLEAN_DIR_PREFIXES = [
  'src/components/feature-agents/',
];

function dirBucketOf(file) {
  const rel = file.replace(/^src\//, '');
  const parts = rel.split('/');
  if (parts.length >= 3) return parts.slice(0, 2).join('/');
  if (parts.length === 2) return parts[0];
  return '.';
}

function rawNeutralsIn(rawSource, file) {
  const source = maskComments(rawSource);
  const fixedDarkRanges = findFixedDarkRanges(source);
  const hits = [];
  let match;
  RAW_NEUTRAL_RE.lastIndex = 0;
  while ((match = RAW_NEUTRAL_RE.exec(source))) {
    if (isFixedLightInkToken(match[0]) && isOffsetInRanges(match.index, fixedDarkRanges)) {
      continue;
    }
    hits.push(`${file}:${lineOf(source, match.index)} — "${match[0]}"`);
  }
  return hits;
}

function evaluateRatchet(actualCounts, manifestDirectories) {
  const regressions = [];
  for (const [dir, count] of [...actualCounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = manifestDirectories[dir] ?? 0;
    if (count > ceiling) {
      regressions.push(`${dir}: ${count} > ceiling ${ceiling} (+${count - ceiling})`);
    }
  }
  return regressions;
}

describe('neutral palette ratchet conventions', () => {
  const files = trackedSourceFiles(CLIENT_ROOT);
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

  it('detects raw neutral utilities across all neutral families and variants while ignoring comments and semantic tokens', () => {
    expect(rawNeutralsIn('<p className="text-gray-400 hover:text-gray-200 bg-slate-800/50 border-zinc-700" />', 'probe.jsx')).toHaveLength(4);
    expect(rawNeutralsIn('<input className="placeholder-neutral-600 focus:border-stone-500" />', 'probe.jsx')).toHaveLength(2);
    expect(rawNeutralsIn('<p className="text-port-text text-port-text-muted bg-port-card border-port-border" />', 'probe.jsx')).toEqual([]);
    expect(rawNeutralsIn('<span className="text-red-400 bg-green-500/10 border-amber-500 text-blue-400" />', 'probe.jsx')).toEqual([]);
    expect(rawNeutralsIn('// text-gray-400\n/* bg-slate-900 */\nconst ok = "text-port-text";', 'probe.jsx')).toEqual([]);
  });

  it('exempts fixed-light ink including hover inside multiline and nested .always-dark / .bg-black overlays while still catching .port-themed-surface opt-outs', () => {
    const overlayProbe = [
      '<div',
      '  id="scrim"',
      '  className="always-dark bg-black/80"',
      '>',
      '  <button',
      '    type="button"',
      '    className="text-gray-200 hover:text-gray-300 focus:text-gray-300"',
      '  >',
      '    Close',
      '  </button>',
      '  <span className="text-gray-400 hover:text-gray-200 group-hover:text-gray-300">Caption</span>',
      '  <aside className="port-themed-surface bg-port-card">',
      '    <p className="text-gray-400 hover:text-gray-200">Themed child</p>',
      '  </aside>',
      '</div>',
      '<button',
      '  className="bg-black/70 text-gray-200 hover:text-gray-400"',
      '>Play</button>',
    ].join('\n');

    expect(rawNeutralsIn(overlayProbe, 'overlay.jsx')).toEqual([
      'overlay.jsx:13 — "text-gray-400"',
      'overlay.jsx:13 — "hover:text-gray-200"',
    ]);
  });

  it('rejects regressions in clean directories and legacy directories above baseline', () => {
    const baseline = { 'components/settings': 10 };
    expect(evaluateRatchet(new Map([['components/settings', 10]]), baseline)).toEqual([]);
    expect(evaluateRatchet(new Map([['components/settings', 8]]), baseline)).toEqual([]);
    expect(evaluateRatchet(new Map([['components/settings', 11]]), baseline)).toEqual([
      'components/settings: 11 > ceiling 10 (+1)',
    ]);
    expect(evaluateRatchet(new Map([['components/feature-agents', 1]]), baseline)).toEqual([
      'components/feature-agents: 1 > ceiling 0 (+1)',
    ]);
  });

  it('enforces zero raw neutral utilities in FormField, Layout, and migrated feature-agents files', () => {
    const targetFiles = files.filter(
      (file) => CLEAN_FILES.includes(file) || CLEAN_DIR_PREFIXES.some((prefix) => file.startsWith(prefix)),
    );
    expect(targetFiles.length).toBeGreaterThanOrEqual(CLEAN_FILES.length + 5);

    const violations = targetFiles.flatMap((file) => rawNeutralsIn(readText(join(CLIENT_ROOT, file)), file));
    expect(
      violations,
      'Replace raw neutral Tailwind utilities with semantic `port-*` tokens (see client/src/AGENTS.md and scripts/migrate-semantic-tokens.js).',
    ).toEqual([]);
  });

  it('enforces the per-directory neutral utility ratchet across client/src', () => {
    const actualCounts = new Map();
    for (const file of files) {
      const hits = rawNeutralsIn(readText(join(CLIENT_ROOT, file)), file);
      if (hits.length === 0) continue;
      const bucket = dirBucketOf(file);
      actualCounts.set(bucket, (actualCounts.get(bucket) || 0) + hits.length);
    }

    const regressions = evaluateRatchet(actualCounts, manifest.directories);
    expect(
      regressions,
      'Raw neutral Tailwind utility count increased above the committed ratchet ceiling in client/src/test/guards/ui/neutralPaletteRatchet.json. Replace new raw neutral utilities with semantic `port-*` tokens.',
    ).toEqual([]);

    const invalidEntries = Object.entries(manifest.directories)
      .filter(([, value]) => !Number.isInteger(value) || value <= 0)
      .map(([dir, value]) => `${dir}: ${value}`);
    expect(
      invalidEntries,
      'Remove zero-count directories from neutralPaletteRatchet.json so they stay locked at 0.',
    ).toEqual([]);
  });

  it('keeps temporary alias rules in legacyThemeAliases.css and matching fixed-dark hover exceptions in themes/day.css', () => {
    const css = readBundledCss(join(CLIENT_ROOT, 'src/index.css'));
    for (const selector of [
      'hover:text-gray-300',
      'hover:text-gray-200',
      'hover:border-gray-500',
      'hover:border-gray-600',
      'bg-gray-400/10',
    ]) {
      expect(css, `Expected temporary alias for ${selector} in legacyThemeAliases.css`).toContain(`[class~="${selector}"]`);
    }

    const dayCss = readFileSync(join(CLIENT_ROOT, 'src/styles/themes/day.css'), 'utf8');
    for (const selector of [
      'hover:text-gray-200',
      'hover:text-gray-300',
      'hover:text-gray-400',
      'focus:text-gray-300',
      'group-hover:text-gray-200',
      'group-hover:text-gray-400',
    ]) {
      expect(dayCss, `Expected fixed-dark day-mode exception for ${selector} in themes/day.css`).toContain(`[class~="${selector}"]`);
    }
  });
});
