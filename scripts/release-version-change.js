#!/usr/bin/env node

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

if (isDirectlyInvoked(import.meta.url)) {
  writeStepOutput('version', changedReleaseVersion('HEAD^1') ?? '');
}
