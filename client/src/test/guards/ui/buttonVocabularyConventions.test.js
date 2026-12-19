/**
 * Rule: No new className literal pairing a bare `bg-port-accent` token with `text-white` or `text-port-bg` (adjacent or not, any order) under `client/src/` outside the ratcheted baseline (`client/src/test/buttonVocabularyBaseline.json`).
 *   `text-port-bg` on the accent fill measures 3.47:1 on classic-midnight (below WCAG AA), so it has no baseline entries.
 * Fix: Use `.port-btn .port-btn-primary` (or `.port-btn-secondary`, `.port-btn-tint`, `.port-btn-danger`) so button ink reads `--port-on-accent` and honours every theme.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test sources under `client/src` (comments masked).
 *   - Tokens are matched exactly within one string literal: `bg-port-accent` split from the ink class across
 *     separate literals, or only reachable through a variant prefix (`hover:bg-port-accent`), is not flagged.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { lineOf, maskComments, stringLiterals } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';
import { readBundledCss } from '../../readBundledCss.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');
const BASELINE_PATH = join(CLIENT_ROOT, 'src/test/buttonVocabularyBaseline.json');
const BASELINE = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
const BASELINE_SET = new Set(BASELINE);
// Lower this as files migrate; it only ever goes down.
const BASELINE_CEILING = 485;

const INK_TOKENS = ['text-white', 'text-port-bg'];

function isHardcodedPrimary(value) {
  const tokens = new Set(value.split(/[\s'"`{}]+/));
  return tokens.has('bg-port-accent') && INK_TOKENS.some((ink) => tokens.has(ink));
}

function violationsIn(rawSource, file) {
  const source = maskComments(rawSource);
  return stringLiterals(source)
    .filter(({ value }) => isHardcodedPrimary(value))
    .map(({ value, index }) => `${file}:${lineOf(source, index)} — "${value.trim()}"`);
}

const findViolations = (file) =>
  violationsIn(readText(join(CLIENT_ROOT, file)), file);

describe('button vocabulary conventions', () => {
  const files = trackedSourceFiles(CLIENT_ROOT);

  it('scans a populated client tree', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('flags a new bg-port-accent text-white literal and clears .port-btn-primary', () => {
    const flagged = (markup) => violationsIn(markup, 'probe.jsx').length;
    expect(flagged('<button className="bg-port-accent hover:bg-port-accent/90 text-white">Save</button>')).toBe(1);
    expect(flagged('<button className="text-white px-3 hover:bg-blue-600 bg-port-accent">Save</button>')).toBe(1);
    expect(flagged('<button className="rounded bg-port-accent px-3 text-port-bg">Save</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/10 text-white">Save</button>')).toBe(0);
    expect(flagged('<button className="hover:bg-port-accent text-white">Save</button>')).toBe(0);
    expect(flagged('<button className="bg-port-accent text-port-on-accent">Save</button>')).toBe(0);
    expect(flagged('<button className="px-4 py-2 bg-port-accent text-white rounded-lg">Save</button>')).toBe(1);
    expect(flagged('<Link className={`inline-flex ${active ? "bg-port-accent text-white" : ""}`} />')).toBe(1);
    expect(flagged('<button className="port-btn port-btn-primary">Save</button>')).toBe(0);
    expect(violationsIn('// e.g. "bg-port-accent text-white"', 'probe.jsx')).toEqual([]);
  });

  it('rejects any new file pairing bg-port-accent with text-white or text-port-bg outside the baseline', () => {
    const violations = files
      .filter((file) => !BASELINE_SET.has(file))
      .flatMap((file) => findViolations(file));
    expect(
      violations,
      'Use `.port-btn .port-btn-primary` instead of hand-coding `bg-port-accent` with `text-white`/`text-port-bg` '
      + 'so button text honours `--port-on-accent` in every theme (see docs/UX_DESIGN_GUIDE.md).',
    ).toEqual([]);
  });

  it('ratchets the baseline downward — every baselined file still carries a hardcoded accent primary', () => {
    const stale = BASELINE.filter((file) => !files.includes(file) || findViolations(file).length === 0);
    expect(
      stale,
      'Remove migrated files from client/src/test/buttonVocabularyBaseline.json so the count only goes down.',
    ).toEqual([]);
    expect(BASELINE.length).toBeLessThan(BASELINE_CEILING);
  });

  it('keeps .port-btn-primary and .port-studio-btn-primary on the theme elevation and Wizardry sheen of bg-port-accent', () => {
    const css = readBundledCss(join(CLIENT_ROOT, 'src/index.css'));
    expect(css).toMatch(/html\[data-port-theme\] :is\(\.bg-port-accent, \.port-btn-primary, \.port-studio-btn-primary\) \{\s*box-shadow: var\(--port-shadow-interactive\)/);
    const wizardry = readText(join(CLIENT_ROOT, 'src/styles/themes/wizardry.css'));
    expect(wizardry).toMatch(/html\[data-port-theme-family="wizardry"\] :is\(\.bg-port-accent, \.port-btn-primary, \.port-studio-btn-primary\) \{\s*background-image: linear-gradient/);
  });

  it('keeps .port-studio-btn intact across studio views as an alias of .port-btn', () => {
    const studioFiles = files.filter((file) => readText(join(CLIENT_ROOT, file)).includes('port-studio-btn'));
    expect(studioFiles.length).toBeGreaterThanOrEqual(12);
    const css = readBundledCss(join(CLIENT_ROOT, 'src/index.css'));
    expect(css).toMatch(/\.port-btn,\s*\.port-studio-btn\s*\{/);
    expect(css).toMatch(/\.port-btn-primary,\s*\.port-studio-btn-primary\s*\{/);
  });
});
