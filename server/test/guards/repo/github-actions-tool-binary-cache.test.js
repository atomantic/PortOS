import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  getDocumentSteps,
  getKeyLine,
  isPlainObject,
  listYamlFiles,
  parseGitHubActionsYaml,
} from '../../../../scripts/lib/githubActionsYaml.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions');

const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR);
const ACTION_FILES = listYamlFiles(ACTIONS_DIR);

const CACHE_ACTION_RE = /^actions\/cache(?:\/(?:restore|save))?(?:@|$)/;
const TOOL_BIN_PATH_RE = /(?:^|[/\\])[^/\\\s]+-bin(?:[/\\]|$)/i;

/**
 * Scan a workflow or composite action YAML document for any `actions/cache*`
 * step that caches an extracted `*-bin` directory instead of a compressed
 * archive that is SHA-256 verified before extraction.
 */
function findToolBinaryCacheViolations(yaml) {
  const { doc, locations, violations: parseViolations } = parseGitHubActionsYaml(yaml);
  if (parseViolations.length > 0) return parseViolations;

  const { steps, violations } = getDocumentSteps(doc, locations);
  for (const { step, line } of steps) {
    const uses = typeof step.uses === 'string' ? step.uses : null;
    if (!uses || !CACHE_ACTION_RE.test(uses)) continue;

    const usesLine = getKeyLine(locations, step, 'uses', line);
    if (Object.hasOwn(step, 'with') && step.with !== null && step.with !== undefined && !isPlainObject(step.with)) {
      violations.push({
        line: getKeyLine(locations, step, 'with', usesLine),
        uses,
        reason: 'actions/cache with: must be a mapping',
      });
      continue;
    }

    const withProps = isPlainObject(step.with) ? step.with : {};
    const rawPath = withProps.path;
    if (typeof rawPath !== 'string') continue;

    const pathLine = getKeyLine(locations, withProps, 'path', usesLine);
    for (const rawEntry of rawPath.split(/\r?\n/)) {
      const entry = rawEntry.trim();
      if (!entry || entry.startsWith('!')) continue;
      if (TOOL_BIN_PATH_RE.test(entry)) {
        violations.push({
          line: pathLine,
          uses,
          path: entry,
          reason: 'cache compressed tool archives and verify SHA-256 before extraction instead of caching *-bin directories',
        });
      }
    }
  }
  return violations;
}

describe('GitHub Actions third-party tool binary cache guard', () => {
  it('never caches extracted *-bin directories in workflows or composite actions', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    expect(ACTION_FILES.length).toBeGreaterThan(0);
    for (const filename of [...WORKFLOW_FILES, ...ACTION_FILES]) {
      const yaml = readText(filename);
      expect(findToolBinaryCacheViolations(yaml), relative(REPO_ROOT, filename)).toEqual([]);
    }
  });

  it('rejects actions/cache, restore, and save steps targeting *-bin paths', () => {
    const actionlintBin = [
      'jobs:',
      '  lint:',
      '    steps:',
      '      - name: Cache actionlint binary',
      '        uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '        with:',
      '          path: ${{ runner.temp }}/actionlint-bin',
      '          key: actionlint-linux',
    ].join('\n');
    expect(findToolBinaryCacheViolations(actionlintBin)).toEqual([
      expect.objectContaining({
        line: 7,
        path: '${{ runner.temp }}/actionlint-bin',
        reason: expect.stringMatching(/instead of caching \*-bin directories/),
      }),
    ]);

    const scannerRestoreAndSave = [
      'jobs:',
      '  scan:',
      '    steps:',
      '      - name: Restore scanners',
      '        uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '        with:',
      '          path: ${{ runner.temp }}/scanner-bin/',
      '          key: scanners-amd64',
      '      - name: Save scanners',
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '        with:',
      '          path: |',
      '            ${{ runner.temp }}/scanner-cache',
      '            ${{ runner.temp }}/scanner-bin/syft',
      '          key: scanners-amd64',
    ].join('\n');
    expect(findToolBinaryCacheViolations(scannerRestoreAndSave)).toHaveLength(2);
  });

  it('catches flow steps, detached items, invalid with mappings, and malformed YAML', () => {
    const flowStep = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Flow cache, uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9, with: { path: /tmp/tool-bin, key: k } }',
    ].join('\n');
    expect(findToolBinaryCacheViolations(flowStep)).toHaveLength(1);

    const detachedItem = [
      'runs:',
      '  using: composite',
      '  steps:',
      '    -',
      '      uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
      '      with:',
      '        path: ${{ runner.temp }}/ruff-bin',
      '        key: ruff',
    ].join('\n');
    expect(findToolBinaryCacheViolations(detachedItem)).toEqual([
      expect.objectContaining({ line: 7, path: '${{ runner.temp }}/ruff-bin' }),
    ]);

    const malformed = 'jobs:\n  test:\n    steps: [unclosed';
    expect(findToolBinaryCacheViolations(malformed)).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/YAML parse error:/) }),
    ]);
  });

  it('allows archive caches, node_modules, and non-cache steps', () => {
    const valid = [
      'jobs:',
      '  lint:',
      '    steps:',
      '      - name: Cache actionlint archive',
      '        uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '        with:',
      '          path: ${{ runner.temp }}/actionlint-cache',
      '          key: actionlint-archive-linux',
      '      - name: Cache scanner archives',
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '        with:',
      '          path: |',
      '            ${{ runner.temp }}/scanner-cache',
      '            server/node_modules',
      '          key: scanners-archive-amd64',
      '      - name: Install into bin dir',
      '        run: echo "$RUNNER_TEMP/actionlint-bin" >> "$GITHUB_PATH"',
    ].join('\n');
    expect(findToolBinaryCacheViolations(valid)).toEqual([]);
  });
});
