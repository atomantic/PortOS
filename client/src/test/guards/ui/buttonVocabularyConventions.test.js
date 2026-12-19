/**
 * Rule: No new `bg-port-accent text-white` literal under `client/src/` outside the ratcheted baseline (`client/src/test/buttonVocabularyBaseline.json`).
 * Fix: Use `.port-btn .port-btn-primary` (or `.port-btn-secondary`, `.port-btn-tint`, `.port-btn-danger`) so button ink reads `--port-on-accent` and honours every theme.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test sources under `client/src` (comments masked).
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

const HARDCODED_PRIMARY_RE = /(?:^|[\s'"`{])bg-port-accent\s+text-white(?=[\s'"`}]|$)/;

function violationsIn(rawSource, file) {
  const source = maskComments(rawSource);
  return stringLiterals(source)
    .filter(({ value }) => HARDCODED_PRIMARY_RE.test(value))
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
    expect(flagged('<button className="px-4 py-2 bg-port-accent text-white rounded-lg">Save</button>')).toBe(1);
    expect(flagged('<Link className={`inline-flex ${active ? "bg-port-accent text-white" : ""}`} />')).toBe(1);
    expect(flagged('<button className="port-btn port-btn-primary">Save</button>')).toBe(0);
    expect(violationsIn('// e.g. "bg-port-accent text-white"', 'probe.jsx')).toEqual([]);
  });

  it('rejects any new file introducing bg-port-accent text-white outside the baseline', () => {
    const violations = files
      .filter((file) => !BASELINE_SET.has(file))
      .flatMap((file) => findViolations(file));
    expect(
      violations,
      'Use `.port-btn .port-btn-primary` instead of hand-coding `bg-port-accent text-white` '
      + 'so button text honours `--port-on-accent` in every theme (see docs/UX_DESIGN_GUIDE.md).',
    ).toEqual([]);
  });

  it('ratchets the baseline downward — every baselined file still carries bg-port-accent text-white', () => {
    const stale = BASELINE.filter((file) => !files.includes(file) || findViolations(file).length === 0);
    expect(
      stale,
      'Remove migrated files from client/src/test/buttonVocabularyBaseline.json so the count only goes down.',
    ).toEqual([]);
    expect(BASELINE.length).toBeLessThan(289);
  });

  it('keeps .port-studio-btn intact across studio views as an alias of .port-btn', () => {
    const studioFiles = files.filter((file) => readText(join(CLIENT_ROOT, file)).includes('port-studio-btn'));
    expect(studioFiles.length).toBeGreaterThanOrEqual(12);
    const css = readBundledCss(join(CLIENT_ROOT, 'src/index.css'));
    expect(css).toMatch(/\.port-btn,\s*\.port-studio-btn\s*\{/);
    expect(css).toMatch(/\.port-btn-primary,\s*\.port-studio-btn-primary\s*\{/);
  });
});
