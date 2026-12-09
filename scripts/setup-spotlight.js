#!/usr/bin/env node
/**
 * Mark the churny data/ subdirectories (worktrees, archives, profiles) with
 * .metadata_never_index (macOS); user media stays indexed. Current macOS ignores the
 * marker on regular folders, so the reliable fix is the Search Privacy entry the
 * System Resources → Storage Spotlight check points at. Idempotent; also runs from
 * setup-data.js so fresh installs and updates get it. Opt out with
 * PORTOS_SKIP_SPOTLIGHT_EXCLUDE=1 (the marker is then left as-is).
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { excludeFromSpotlight } from './lib/spotlightExclude.js';

const dataDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');

export function setupSpotlight(dir = dataDir, { log = console.log, env = process.env } = {}) {
  if (env.PORTOS_SKIP_SPOTLIGHT_EXCLUDE === '1') return 'skipped';
  const result = excludeFromSpotlight(dir);
  if (result === 'created') log('🔦 Marked agent worktrees/archives under data/ with .metadata_never_index; check System Resources → Storage → Spotlight indexing for what the index still holds');
  return result;
}

if (isDirectlyInvoked(import.meta.url)) setupSpotlight();
