import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';
import { workflowJobs } from '../../../../scripts/lib/workflowJobs.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
// Composite actions run external actions too; their `uses:` lines get the same pin contract.
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions');
function listWorkflowFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listWorkflowFiles(path);
    return entry.isFile() && /\.ya?ml$/i.test(entry.name) ? [path] : [];
  }).sort();
}

const WORKFLOW_FILES = listWorkflowFiles(WORKFLOWS_DIR);
const ACTION_FILES = listWorkflowFiles(ACTIONS_DIR);
const FULL_COMMIT_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[a-f0-9]{40}$/i;
const RELEASE_VERSION_COMMENT = /^v\d+\.\d+\.\d+$/;

function parseUsesLine(line) {
  const match = line.match(/^\s*(?:-\s*)?uses:\s*(["']?)([^"'#\s]+)\1(?:\s+#\s*(.*))?\s*$/);
  if (match) {
    return { reference: match[2], comment: match[3]?.trim() ?? '' };
  }

  if (/^\s*(?:-\s*)?uses:/.test(line)) {
    return { error: 'malformed uses reference' };
  }
  return null;
}

function findUnpinnedUses(yaml) {
  const violations = [];
  for (const [index, line] of yaml.split('\n').entries()) {
    const parsed = parseUsesLine(line);
    if (!parsed) continue;

    if (parsed.error) {
      violations.push({ line: index + 1, reason: parsed.error });
      continue;
    }
    if (parsed.reference.startsWith('./') && !parsed.reference.includes('@')) continue;
    if (!FULL_COMMIT_REF.test(parsed.reference)) {
      violations.push({ line: index + 1, reference: parsed.reference, reason: 'external uses must name a full commit SHA' });
      continue;
    }
    if (!RELEASE_VERSION_COMMENT.test(parsed.comment)) {
      violations.push({ line: index + 1, reference: parsed.reference, reason: 'pinned actions need an exact upstream version comment' });
    }
  }
  return violations;
}

describe('GitHub Actions immutable pin contract', () => {
  it('pins every external action and keeps its exact version beside the SHA', () => {
    expect(ACTION_FILES.length).toBeGreaterThan(0);
    for (const filename of [...WORKFLOW_FILES, ...ACTION_FILES]) {
      const yaml = readText(filename);
      expect(findUnpinnedUses(yaml), relative(REPO_ROOT, filename)).toEqual([]);
    }
  });

  it('rejects branch and tag refs while allowing local reusable workflows', () => {
    expect(findUnpinnedUses('      - uses: actions/checkout@main')).toHaveLength(1);
    expect(findUnpinnedUses('      - uses: actions/checkout@v7')).toHaveLength(1);
    expect(findUnpinnedUses('      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1')).toEqual([]);
    expect(findUnpinnedUses('    uses: ./.github/workflows/ci.yml')).toEqual([]);
    expect(findUnpinnedUses('      - uses: ./.github/actions/setup-server')).toEqual([]);
  });

  it('grants release write scopes only to the release publishing job', () => {
    const releasePath = join(WORKFLOWS_DIR, 'release.yml');
    const release = readText(releasePath);
    const releaseWriteScopes = ['contents: write', 'id-token: write', 'attestations: write'];
    const scopePattern = (scope) => new RegExp(`^\\s+${scope}\\s*$`, 'gm');

    for (const filename of WORKFLOW_FILES.filter((path) => path !== releasePath)) {
      const yaml = readText(filename);
      for (const scope of releaseWriteScopes) {
        expect(yaml, `${relative(REPO_ROOT, filename)} must not grant ${scope}`).not.toMatch(scopePattern(scope));
      }
    }

    expect(release).toMatch(/^permissions:\n {2}contents: read\n/m);
    for (const scope of releaseWriteScopes) {
      expect(release.match(scopePattern(scope)), `release.yml ${scope} count`).toHaveLength(1);
    }

    const jobs = workflowJobs(release);
    for (const [jobId, body] of Object.entries(jobs)) {
      if (jobId === 'release') continue;
      for (const scope of releaseWriteScopes) {
        expect(body, `release.yml job ${jobId} must not grant ${scope}`).not.toMatch(scopePattern(scope));
      }
    }

    const permBlock = jobs.release.match(/^ {4}permissions:\n((?: {6}[a-z-]+: (?:read|write)\n)+)/m);
    expect(permBlock).not.toBeNull();
    const declared = permBlock[1].trim().split('\n').map((line) => line.trim());
    expect(declared).toEqual(releaseWriteScopes);
  });
});
