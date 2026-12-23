#!/usr/bin/env node
// Report whether the root package version changed between two commits, to trigger a release.

import { execFileSync } from 'node:child_process';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { writeStepOutput } from './lib/githubOutput.js';

function readVersion(ref) {
  const manifest = execFileSync('git', ['show', `${ref}:package.json`], { encoding: 'utf8' });
  const { version } = JSON.parse(manifest);
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('The root package.json must have a numeric major.minor.patch version.');
  }
  return version;
}

/** The new root version, or null when both commits carry the same version. */
export function changedReleaseVersion(base, head = 'HEAD') {
  if (base === head) return null;
  const changed = execFileSync('git', ['diff', '--name-only', base, head, '--', 'package.json'], { encoding: 'utf8' });
  if (!changed) return null;
  const version = readVersion(head);
  return version === readVersion(base) ? null : version;
}

/**
 * Resolve the release version for the current GitHub Actions event.
 * On `workflow_dispatch`, reads and validates `head:package.json` directly so
 * recovery runs do not require a version diff against `base`.
 */
export function resolveReleaseVersion({ eventName = process.env.GITHUB_EVENT_NAME, base = 'HEAD^1', head = 'HEAD' } = {}) {
  if (eventName === 'workflow_dispatch') return readVersion(head);
  return changedReleaseVersion(base, head);
}

if (isDirectlyInvoked(import.meta.url)) {
  writeStepOutput('version', resolveReleaseVersion() ?? '');
}
