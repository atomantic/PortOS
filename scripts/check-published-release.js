#!/usr/bin/env node

// Shared fail-closed release-existence check for .github/workflows/release.yml.
//
// Emits `exists=true` only when the target tag has a published, stable GitHub
// release and `exists=false` only when `gh release view` reports a missing
// release (`release not found` or `HTTP 404`). Drafts, prereleases, missing
// inputs, parse errors, and all other API/network failures exit 1 with an
// `::error::` annotation so transient errors cannot silently fall through.

import { spawnSync } from 'node:child_process';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { writeStepOutput } from './lib/githubOutput.js';

const MISSING_RELEASE_PATTERN = /release not found|HTTP 404/i;

const sanitizeSingleLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();

/** True when parsed `gh release view` JSON represents a stable published release. */
export function isPublishedStableRelease(release) {
  return (
    release !== null
    && typeof release === 'object'
    && !Array.isArray(release)
    && release.isDraft === false
    && release.isPrerelease === false
    && typeof release.publishedAt === 'string'
    && release.publishedAt.trim().length > 0
  );
}

function defaultRunGh(repo, tag) {
  return spawnSync(
    'gh',
    ['release', 'view', tag, '--repo', repo, '--json', 'isDraft,isPrerelease,publishedAt'],
    { encoding: 'utf8' },
  );
}

/**
 * Inspect whether `tag` already has a published, stable release in `repo`.
 *
 * @param {object} args
 * @param {string|undefined} args.repo owner/repo slug
 * @param {string|undefined} args.tag release tag name, e.g. `v1.2.3`
 * @param {(repo: string, tag: string) => {status?: number|null, signal?: string|null, stdout?: string, stderr?: string, error?: Error}} [args.runGh]
 * @returns {{ok: boolean, exists: boolean|null, reason: string}}
 */
export function checkPublishedRelease({ repo, tag, runGh = defaultRunGh }) {
  const normalizedRepo = typeof repo === 'string' ? repo.trim() : '';
  const normalizedTag = typeof tag === 'string' ? tag.trim() : '';
  if (!normalizedRepo || !normalizedTag) {
    return { ok: false, exists: null, reason: 'missing repository or release tag name' };
  }

  const result = runGh(normalizedRepo, normalizedTag);
  if (!result || result.error) {
    const detail = sanitizeSingleLine(result?.error?.message) || 'failed to execute gh';
    return { ok: false, exists: null, reason: `Failed to check release ${normalizedTag}: ${detail}` };
  }

  if (result.status !== 0) {
    const stderr = String(result.stderr ?? '');
    if (MISSING_RELEASE_PATTERN.test(stderr)) {
      return { ok: true, exists: false, reason: `release ${normalizedTag} does not exist yet` };
    }
    const detail = sanitizeSingleLine(stderr) || `gh exited with status ${result.status ?? result.signal ?? 'unknown'}`;
    return { ok: false, exists: null, reason: `Failed to check release ${normalizedTag}: ${detail}` };
  }

  let release;
  try {
    release = JSON.parse(String(result.stdout ?? ''));
  } catch {
    return { ok: false, exists: null, reason: `Failed to parse release ${normalizedTag} metadata from gh output` };
  }

  if (release === null || typeof release !== 'object' || Array.isArray(release)) {
    return { ok: false, exists: null, reason: `Failed to parse release ${normalizedTag} metadata from gh output` };
  }

  if (!isPublishedStableRelease(release)) {
    return {
      ok: false,
      exists: null,
      reason: `${normalizedTag} already has a release that is not stable and published (see docs/VERSIONING.md#recovering-from-a-failed-release-upload)`,
    };
  }

  return { ok: true, exists: true, reason: `release ${normalizedTag} is already published` };
}

/** Execute the release check against env/IO adapters and return the process exit code. */
export function runCheckPublishedRelease({
  env = process.env,
  runGh = defaultRunGh,
  writeOutput = writeStepOutput,
  log = console.log,
  logError = console.error,
} = {}) {
  const result = checkPublishedRelease({
    repo: env.GITHUB_REPOSITORY,
    tag: env.RELEASE_TAG,
    runGh,
  });

  if (!result.ok) {
    const message = sanitizeSingleLine(result.reason);
    logError(`❌ check published release: ${message}`);
    log(`::error::${message}`);
    return { exitCode: 1, result };
  }

  writeOutput('exists', result.exists);
  log(`✅ ${result.reason}`);
  return { exitCode: 0, result };
}

function main() {
  const { exitCode } = runCheckPublishedRelease();
  if (exitCode !== 0) process.exit(exitCode);
}

if (isDirectlyInvoked(import.meta.url)) main();
