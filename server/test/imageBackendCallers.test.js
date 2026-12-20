/**
 * Every unpinned image-backend caller × every settings shape (#23018), checked cell by cell
 * against what `main` did before this change. `imageBackendCallers.main.json` is
 * `callerTable` (imageBackendCallers.js) run on the merge base's callers; this file runs the same
 * table on the current ones. A cell may differ from main only when INTENTIONAL lists it with its
 * new value and a reason, and each reason is checked against its row. Two invariants hold over the
 * WHOLE table: no cell renders on a metered provider unless main rendered that cell on it, and no
 * image-input cell reaches a backend that takes no input images unless main did.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { IMAGE_GEN_MODE, METERED_IMAGE_GEN_MODES } from '../lib/generationModes.js';
import { resolveDefaultImageMode } from '../lib/image/imageGenCapabilities.js';
import { FAMILIES, SHAPES, callerTable, callersFrom } from './imageBackendCallers.js';

const MAIN = JSON.parse(readFileSync(new URL('./imageBackendCallers.main.json', import.meta.url), 'utf8'));

const REASON = {
  'self-managed': 'Accepted in review: a stored self-managed local model is a configured local runtime, so the install default is local where main refused.',
  'install-default-local': 'Issue decision: the install default is the unpinned rung. A python path makes it local, replacing main\'s refusal or its first hosted '
    + 'provider (with fal enabled, main billed fal; the default no longer does).',
  'install-default-cli': 'Issue decision (#21639 order codex/grok/agy): with Codex enabled and no SD URL or local runtime, the install default is Codex '
    + '(on the user\'s plan, not metered), replacing main\'s refusal or the local fallback.',
  'sd-url-text': 'Issue decision ("only an external SD URL" row): with an SD URL stored the install default is External, for a TEXT-ONLY request. '
    + 'Image-input requests keep main\'s ladder. With fal enabled the default stops billing fal.',
  'saved-external-text': 'Accepted in round 1: a saved External with an endpoint is honoured by the queue resolver for a text-only request.',
};

// [family, settings shape, now, reason]
const INTENTIONAL = [
  ['Image Gen page, untagged generate', 'only a self-managed local model', 'local', 'self-managed'],
  ['Image Gen page, untagged generate with an input image', 'only a self-managed local model', 'local', 'self-managed'],
  ['tagged generate', 'only a self-managed local model', 'local', 'self-managed'],
  ['tagged generate', 'SD URL plus codex', 'external', 'sd-url-text'],
  ['tagged generate', 'SD URL plus fal', 'external', 'sd-url-text'],
  ['tagged generate', 'python path plus fal', 'local', 'install-default-local'],
  ['tagged generate with an input image', 'only a self-managed local model', 'local', 'self-managed'],
  ['tagged generate with an input image', 'python path plus fal', 'local', 'install-default-local'],
  ['deck', 'only a python path', 'local', 'install-default-local'],
  ['deck', 'only a self-managed local model', 'local', 'self-managed'],
  ['deck', 'only codex enabled', 'codex', 'install-default-cli'],
  ['deck', 'python path plus fal', 'local', 'install-default-local'],
  ['deck', 'fal plus codex, no SD URL', 'codex', 'install-default-cli'],
  ['tabletop', 'only a python path', 'local', 'install-default-local'],
  ['tabletop', 'only a self-managed local model', 'local', 'self-managed'],
  ['tabletop', 'only codex enabled', 'codex', 'install-default-cli'],
  ['tabletop', 'python path plus fal', 'local', 'install-default-local'],
  ['tabletop', 'fal plus codex, no SD URL', 'codex', 'install-default-cli'],
  ['universe builder', 'only a python path', 'local', 'install-default-local'],
  ['universe builder', 'only a self-managed local model', 'local', 'self-managed'],
  ['universe builder', 'only codex enabled', 'codex', 'install-default-cli'],
  ['universe builder', 'python path plus fal', 'local', 'install-default-local'],
  ['universe builder', 'fal plus codex, no SD URL', 'codex', 'install-default-cli'],
  ['universe character sheet, catalog refinement, code-animation sheet tool', 'only codex enabled', 'codex', 'install-default-cli'],
  ['universe character sheet, catalog refinement, code-animation sheet tool', 'fal plus codex, no SD URL', 'codex', 'install-default-cli'],
  ['sprite reference without an init image', 'only an SD URL', 'external', 'sd-url-text'],
  ['sprite reference without an init image', 'SD URL plus codex', 'external', 'sd-url-text'],
  ['sprite reference without an init image', 'SD URL plus fal', 'external', 'sd-url-text'],
  ['sprite reference without an init image', 'python path plus fal', 'local', 'install-default-local'],
  ['sprite reference derived from an init image', 'python path plus fal', 'local', 'install-default-local'],
  ['Creative Director first pass', 'only a python path', 'local', 'install-default-local'],
  ['Creative Director first pass', 'only a self-managed local model', 'local', 'self-managed'],
  ['Creative Director first pass', 'only codex enabled', 'codex', 'install-default-cli'],
  ['Creative Director first pass', 'python path plus fal', 'local', 'install-default-local'],
  ['Creative Director first pass', 'fal plus codex, no SD URL', 'codex', 'install-default-cli'],
  ['creative agent, disabled pin, text only', 'only an SD URL', 'external', 'sd-url-text'],
  ['creative agent, disabled pin, text only', 'SD URL plus codex', 'external', 'sd-url-text'],
  ['creative agent, disabled pin, text only', 'SD URL plus fal', 'external', 'sd-url-text'],
  ['creative agent, disabled pin, text only', 'python path plus fal', 'local', 'install-default-local'],
  ['creative agent, disabled pin, text only', 'saved external with a URL', 'external', 'saved-external-text'],
  ['creative agent, disabled pin, with references', 'python path plus fal', 'local', 'install-default-local'],
  ['FableLoom production, unpinned and canon-conditioned', 'python path plus fal', 'local', 'install-default-local'],
  ['music-video cast and sets', 'only a python path', 'local', 'install-default-local'],
  ['music-video cast and sets', 'only a self-managed local model', 'local', 'self-managed'],
  ['music-video cast and sets', 'python path plus fal', 'local', 'install-default-local'],
  ['cover art', 'only an SD URL', 'external', 'sd-url-text'],
  ['cover art', 'only a python path', 'local', 'install-default-local'],
  ['cover art', 'only a self-managed local model', 'local', 'self-managed'],
  ['cover art', 'SD URL plus codex', 'external', 'sd-url-text'],
  ['cover art', 'SD URL plus fal', 'external', 'sd-url-text'],
  ['cover art', 'python path plus fal', 'local', 'install-default-local'],
  ['cover art with project style references', 'only a python path', 'local', 'install-default-local'],
  ['cover art with project style references', 'only a self-managed local model', 'local', 'self-managed'],
  ['cover art with project style references', 'python path plus fal', 'local', 'install-default-local'],
  ['cover art or thumbnail with a reference image', 'only a python path', 'local', 'install-default-local'],
  ['cover art or thumbnail with a reference image', 'only a self-managed local model', 'local', 'self-managed'],
  ['cover art or thumbnail with a reference image', 'python path plus fal', 'local', 'install-default-local'],
  ['music-video auto-review frame, no cast references', 'only a python path', 'local', 'install-default-local'],
  ['music-video auto-review frame, no cast references', 'only a self-managed local model', 'local', 'self-managed'],
  ['music-video auto-review frame, no cast references', 'python path plus fal', 'local', 'install-default-local'],
  ['music-video auto-review frame with cast references', 'only a python path', 'local', 'install-default-local'],
  ['music-video auto-review frame with cast references', 'only a self-managed local model', 'local', 'self-managed'],
  ['music-video auto-review frame with cast references', 'python path plus fal', 'local', 'install-default-local'],
  ['storyboard panel and mood board note', 'only an SD URL', 'external', 'sd-url-text'],
  ['storyboard panel and mood board note', 'only a python path', 'local', 'install-default-local'],
  ['storyboard panel and mood board note', 'only a self-managed local model', 'local', 'self-managed'],
  ['storyboard panel and mood board note', 'SD URL plus codex', 'external', 'sd-url-text'],
  ['storyboard panel and mood board note', 'SD URL plus fal', 'external', 'sd-url-text'],
  ['storyboard panel and mood board note', 'python path plus fal', 'local', 'install-default-local'],
  ['storyboard panel with references', 'only a python path', 'local', 'install-default-local'],
  ['storyboard panel with references', 'only a self-managed local model', 'local', 'self-managed'],
  ['storyboard panel with references', 'python path plus fal', 'local', 'install-default-local'],
  ['concept explorer', 'only a python path', 'local', 'install-default-local'],
  ['concept explorer', 'only a self-managed local model', 'local', 'self-managed'],
  ['concept explorer', 'python path plus fal', 'local', 'install-default-local'],
];

// What must be true of a row for its reason to apply.
const REASON_HOLDS = {
  'self-managed': ({ settings, now }) => now === IMAGE_GEN_MODE.LOCAL && !settings.imageGen.pythonPath
    && Boolean(settings.imageGen.local?.modelId) && resolveDefaultImageMode(settings) === IMAGE_GEN_MODE.LOCAL,
  'install-default-local': ({ settings, now }) => now === IMAGE_GEN_MODE.LOCAL && Boolean(settings.imageGen.local?.pythonPath)
    && !settings.imageGen.mode && resolveDefaultImageMode(settings) === IMAGE_GEN_MODE.LOCAL,
  'install-default-cli': ({ settings, now }) => [IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.GROK, IMAGE_GEN_MODE.AGY].includes(now)
    && !settings.imageGen.mode && resolveDefaultImageMode(settings) === now,
  'sd-url-text': ({ settings, now, inputs }) => !inputs && now === IMAGE_GEN_MODE.EXTERNAL && !settings.imageGen.mode
    && resolveDefaultImageMode(settings) === IMAGE_GEN_MODE.EXTERNAL,
  'saved-external-text': ({ settings, now, inputs }) => !inputs && now === IMAGE_GEN_MODE.EXTERNAL
    && settings.imageGen.mode === IMAGE_GEN_MODE.EXTERNAL,
};

const changed = new Map(INTENTIONAL.map(([family, shape, now, reason]) => [`${family} | ${shape}`, { now, reason }]));
const cells = () => Object.keys(FAMILIES).flatMap((family) => Object.keys(SHAPES).map((shape) => ({ family, shape })));

describe('unpinned image backend: every caller matches main except the listed cells (#23018)', () => {
  let NOW;
  beforeAll(async () => {
    // The real caller modules, loaded lazily so this suite adds no static import closure.
    const [ladder, capabilities, modes, cloudProviderConfig, fableLoomProduction, creativeMediaTools, autoReviewDispatch,
      castAndSetsDispatch, coverArtShared] = await Promise.all([
      import('../lib/renderModeLadder.js'),
      import('../lib/image/imageGenCapabilities.js'),
      import('../services/imageGen/modes.js'),
      import('../services/imageGen/cloudProviderConfig.js'),
      import('../services/fableLoom/production.js'),
      import('../services/creative/tools/media.js'),
      import('../services/musicVideo/production/autoReviewDispatch.js'),
      import('../services/musicVideo/cast/castAndSetsDispatch.js'),
      import('../services/musicVideo/coverArtShared.js'),
    ]);
    NOW = await callerTable(callersFrom({
      ladder, capabilities, modes, cloudProviderConfig, fableLoomProduction, creativeMediaTools, autoReviewDispatch,
      castAndSetsDispatch, coverArtShared,
    }));
  });

  it('covers every family and settings shape main was measured on', () => {
    expect(Object.keys(MAIN).sort()).toEqual(Object.keys(FAMILIES).sort());
    for (const family of Object.keys(FAMILIES)) expect(Object.keys(MAIN[family]).sort()).toEqual(Object.keys(SHAPES).sort());
  });

  it.each(Object.keys(FAMILIES))('%s', (family) => {
    const expected = Object.fromEntries(Object.keys(SHAPES).map((shape) => [shape, changed.get(`${family} | ${shape}`)?.now ?? MAIN[family][shape]]));
    expect(NOW[family]).toEqual(expected);
  });

  it('lists only real differences, each with a reason that is true of its row', () => {
    for (const [key, { now, reason }] of changed) {
      const [family, shape] = key.split(' | ');
      const row = { settings: { imageGen: SHAPES[shape] }, now, inputs: FAMILIES[family].inputs };
      expect({ key, main: MAIN[family][shape] !== now, reasonHolds: Boolean(REASON[reason]) && REASON_HOLDS[reason](row) })
        .toEqual({ key, main: true, reasonHolds: true });
    }
  });

  it('never moves a cell onto a metered provider main did not already use there (whole table)', () => {
    const moved = cells().filter(({ family, shape }) => METERED_IMAGE_GEN_MODES.includes(NOW[family][shape])
      && NOW[family][shape] !== MAIN[family][shape]);
    expect(moved).toEqual([]);
  });

  it('never sends an image-input request to a backend that takes no input images unless main did (whole table)', () => {
    const dropped = cells().filter(({ family, shape }) => FAMILIES[family].inputs
      && NOW[family][shape].startsWith(IMAGE_GEN_MODE.EXTERNAL) && NOW[family][shape] !== MAIN[family][shape]);
    expect(dropped).toEqual([]);
  });
});
