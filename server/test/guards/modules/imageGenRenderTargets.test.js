import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

// Guard for the render-target resolver contract (#3231 Phase 2): every
// creative surface resolves its image backend through
// `resolveRenderTargetConfig` (which layers the per-surface
// `settings.renderDefaults` pin and threads its imageModel into the provider
// params) — NOT by calling `resolveCloudProviderConfig` directly, which
// silently drops both. This test fails when a new call site reaches for the
// low-level resolver, forcing the author to either register a render target
// or consciously add the file to the allowlist below.
//
// Scoped to git-tracked files so editor backups / untracked scratch never
// flake it.

const SERVER_ROOT = join(REPO_ROOT, 'server');

// Files allowed to call resolveCloudProviderConfig directly:
// - cloudProviderConfig.js — defines it (and resolveRenderTargetConfig wraps it).
// - services/imageGen/submitJob.js + services/imageGen/index.js — the
//   dispatcher pair (extracted from routes/imageGen.js): the request carries an
//   explicit mode + cloudModel, so there is no render target to consult (the
//   Image Gen page IS the manual surface).
// - services/imageGen/prepareParams.js — the extracted pre-dispatch half of
//   routes/imageGen.js, on the same request. It does NOT resolve a backend
//   (`mode` is already resolved above it, through resolveRenderTargetConfig on
//   the music-video path); it only reads `enabled` so a disabled provider is
//   rejected BEFORE uploads are staged to PATHS.imageRefs. Rejecting later, in
//   the route, strands those staged copies — the route's res.on('close') sweep
//   covers only multer temps.
// - services/imageGen/fableLoomParams.js — shared canon preparation extracted
//   from that dispatcher. prepareGenerateParams already resolved the record
//   pin; this reads the resolved backend/model capability for canon allocation.
// - services/imageGen/promptPreview.js — the compose preview of routes/imageGen.js's
//   POST /generate (#11317). It reads the mode prepareGenerateParams already
//   resolved and resolves the same provider knobs the route dispatches with.
// - services/imageGen/renderPrice.js — the price of that same request, for the mode
//   prepareGenerateParams already resolved.
const ALLOWED = new Set([
  'services/imageGen/cloudProviderConfig.js',
  'services/imageGen/submitJob.js',
  'services/imageGen/index.js',
  'services/imageGen/prepareParams.js',
  'services/imageGen/fableLoomParams.js',
  'services/imageGen/promptPreview.js',
  'services/imageGen/renderPrice.js',
]);

describe('render-target resolver guard (#3231)', () => {
  it('no surface calls resolveCloudProviderConfig outside the dispatcher allowlist', () => {
    const tracked = trackedFiles(SERVER_ROOT, ['*.js'])
      .filter((f) => f && !f.endsWith('.test.js'));
    const offenders = tracked.filter((rel) => {
      if (ALLOWED.has(rel)) return false;
      const src = readText(join(SERVER_ROOT, rel));
      return src.includes('resolveCloudProviderConfig(');
    });
    expect(offenders, `These files call resolveCloudProviderConfig directly — route them through resolveRenderTargetConfig (register a RENDER_TARGET in lib/renderTargets.js) or consciously extend the allowlist: ${offenders.join(', ')}`).toEqual([]);
  });
});
