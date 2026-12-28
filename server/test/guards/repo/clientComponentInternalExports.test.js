/**
 * Rule: modules under `client/src/components/` must not export symbols that are
 *   only referenced within their defining file (`internal only` in
 *   `scripts/audit/exports.js`). Unused exports blur component boundaries, add
 *   dead public surface, and complicate Vite Fast Refresh.
 * Fix: remove the `export` keyword (or standalone `export { ... }` statement)
 *   from the reported symbol. Only add an entry to ALLOWED_INTERNAL_ONLY_EXPORTS
 *   when an external consumer (such as a namespace import or documentation
 *   contract) requires the symbol to stay exported.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectUnusedExports } from '../../../../scripts/audit/exports.js';
import { REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const COMPONENTS_PREFIX = 'client/src/components/';
const SELF_FILE = 'server/test/guards/repo/clientComponentInternalExports.test.js';

const ALLOWED_INTERNAL_ONLY_EXPORTS = new Map([
  // Referenced via namespace import in server/lib/privacyValidation.mirror.test.js.
  ['client/src/components/privacy/constants.js:CASE_REASONS', 'namespace import in privacyValidation.mirror.test.js'],
  // Documented SRI hash export referenced in docs/DEPS.md.
  ['client/src/components/music/strudelFrame.js:STRUDEL_BUNDLE_INTEGRITY', 'documented SRI hash export in docs/DEPS.md'],
  // Documented SRI hash export referenced in docs/DEPS.md.
  ['client/src/components/music/strudelFrame.js:TONE_BUNDLE_INTEGRITY', 'documented SRI hash export in docs/DEPS.md'],
]);

const findingKey = ({ file, name }) => `${file}:${name}`;

function collectComponentInternalOnlyExports({ root = REPO_ROOT, files = null } = {}) {
  // Exclude this guard file itself so naming allowlisted symbols here does not
  // count as an external identifier reference in `collectUnusedExports`.
  const targetFiles = files ?? trackedFiles(root).filter((file) => file !== SELF_FILE);
  const report = collectUnusedExports({
    root,
    files: targetFiles,
    pathPrefix: COMPONENTS_PREFIX,
    skipDays: 0,
  });
  return report.findings.filter((finding) => finding.reason === 'internal only');
}

function findUnexpectedInternalOnlyExports({
  root = REPO_ROOT,
  files = null,
  allowlist = ALLOWED_INTERNAL_ONLY_EXPORTS,
} = {}) {
  return collectComponentInternalOnlyExports({ root, files })
    .filter((finding) => !allowlist.has(findingKey(finding)))
    .map((finding) => `${finding.file}:${finding.line} ${finding.name}`);
}

function withFixtureTree(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'component-internal-exports-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return fn(root, Object.keys(files));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('client/src/components/ internal-only exports guard', () => {
  // Scan the tracked repository once and share the result across both assertions.
  let cachedRepoFindings = null;
  const repoFindings = () => {
    cachedRepoFindings ??= collectComponentInternalOnlyExports();
    return cachedRepoFindings;
  };

  it('flags unlisted or unallowed internal-only exports in a fixture tree', () =>
    withFixtureTree({
      'client/src/components/sample/Widget.jsx': [
        'export const PRIVATE_HELPER = 42;',
        'export const ALLOWED_CONST = 7;',
        'export default function Widget() { return PRIVATE_HELPER + ALLOWED_CONST; }',
      ].join('\n'),
    }, (root, files) => {
      const allowlist = new Map([
        ['client/src/components/sample/Widget.jsx:ALLOWED_CONST', 'test allowlist entry'],
      ]);
      expect(findUnexpectedInternalOnlyExports({ root, files, allowlist })).toEqual([
        'client/src/components/sample/Widget.jsx:1 PRIVATE_HELPER',
      ]);
      // Without the allowlist entry, the previously exempted symbol is also flagged.
      expect(findUnexpectedInternalOnlyExports({ root, files, allowlist: new Map() })).toEqual([
        'client/src/components/sample/Widget.jsx:1 PRIVATE_HELPER',
        'client/src/components/sample/Widget.jsx:2 ALLOWED_CONST',
      ]);
    }));

  it('has no unexpected internal-only exports under client/src/components/', () => {
    const unexpected = repoFindings()
      .filter((finding) => !ALLOWED_INTERNAL_ONLY_EXPORTS.has(findingKey(finding)))
      .map((finding) => `${finding.file}:${finding.line} ${finding.name}`);
    expect(
      unexpected,
      'Remove `export` from internal-only symbols under client/src/components/ (or document an explicit exception in ALLOWED_INTERNAL_ONLY_EXPORTS)',
    ).toEqual([]);
  });

  it('keeps ALLOWED_INTERNAL_ONLY_EXPORTS free of stale entries', () => {
    const actualKeys = new Set(repoFindings().map(findingKey));
    const stale = [...ALLOWED_INTERNAL_ONLY_EXPORTS.keys()].filter((key) => !actualKeys.has(key));
    expect(stale, 'Remove stale entries from ALLOWED_INTERNAL_ONLY_EXPORTS').toEqual([]);
  });
});
