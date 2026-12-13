/**
 * Every unpinned image-backend caller against every settings shape (#23018), checked cell by
 * cell against what `main` did before this change (`renderModeLadder.callers.main.json`,
 * produced by running `callerTable` below on main's resolvers). A cell
 * may differ from main only when it is listed in INTENTIONAL below, with its reason; anything
 * else that moves fails here. No metered provider may appear in a changed cell.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE, METERED_IMAGE_GEN_MODES, QUEUEABLE_IMAGE_MODES, configuredSdUrl,
} from './generationModes.js';
import { resolveDefaultImageMode } from './imageGenCapabilities.js';
import { imageModeCandidates, pickUsableMode, resolveQueueImageMode, resolveRenderTargetPins } from './renderModeLadder.js';
import { RENDER_TARGET } from './renderTargets.js';

// Each caller family is declared as the exact resolver call it makes plus the refusal it applies
// afterwards. `callerTable(lib)` takes the resolvers as data
// ({ resolveDefaultImageMode, resolveRenderTargetPins, imageModeCandidates, pickUsableMode,
// resolveQueueImageMode }), so the same declarations ran against main's resolvers to produce the
// expected JSON. Options a pre-#23018 resolver does not know (`needsInputImages`) were ignored
// by it, which is exactly how main behaved.

const { LOCAL, EXTERNAL, CODEX, FAL } = IMAGE_GEN_MODE;
const SD_URL = 'http://192.0.2.10:7860';
const PYTHON = '/opt/example/bin/python3';
// A self-managed local model (torch venv): a configured local runtime with no python path.
const SELF_MANAGED_MODEL = 'flux2-klein-9b';

const enabled = (...modes) => Object.fromEntries(modes.map((mode) => [mode, { enabled: true }]));

const SHAPES = {
  'nothing configured': {},
  'only an SD URL': { external: { sdapiUrl: SD_URL } },
  'only a python path': { local: { pythonPath: PYTHON } },
  'only a self-managed local model': { local: { modelId: SELF_MANAGED_MODEL } },
  'only codex enabled': enabled(CODEX),
  'only fal enabled (metered)': enabled(FAL),
  'SD URL plus codex': { external: { sdapiUrl: SD_URL }, ...enabled(CODEX) },
  'SD URL plus fal': { external: { sdapiUrl: SD_URL }, ...enabled(FAL) },
  'saved local': { mode: LOCAL, local: { pythonPath: PYTHON } },
  'saved external with a URL': { mode: EXTERNAL, external: { sdapiUrl: SD_URL } },
  ...Object.fromEntries(CLOUD_IMAGE_GEN_MODES.map((mode) => [`saved ${mode}`, { mode, ...enabled(mode) }])),
  'saved codex, codex disabled': { mode: CODEX, codex: { enabled: false } },
  'saved external, URL removed': { mode: EXTERNAL },
};

// What the caller does with a resolved mode: the backend that renders, or the refusal it raises.
function outcome(settings, mode, { inputs = false, refusesExternal = false } = {}) {
  if (!mode) return 'refuse: no backend';
  if (!QUEUEABLE_IMAGE_MODES.includes(mode)) return 'refuse: not queueable';
  if (CLOUD_IMAGE_GEN_MODES.includes(mode) && settings.imageGen?.[mode]?.enabled !== true) return 'refuse: provider disabled';
  if (mode !== EXTERNAL) return mode;
  if (refusesExternal) return 'refuse: external unsupported';
  if (inputs) return 'refuse: EXTERNAL_IMAGE_INPUT_UNSUPPORTED';
  return configuredSdUrl(settings) ? EXTERNAL : 'refuse: IMAGE_GEN_NOT_CONFIGURED';
}

const pins = (lib, settings, target, opts) => lib.resolveRenderTargetPins(settings, target, opts).mode;

// Cast and Sets (castAndSetsDispatch.js): codex when usable, else the Music Video default.
function castAndSets(lib, settings) {
  const usable = (mode) => QUEUEABLE_IMAGE_MODES.includes(mode)
    && pins(lib, settings, RENDER_TARGET.MUSIC_VIDEO, { mode }) === mode
    && (!CLOUD_IMAGE_GEN_MODES.includes(mode) || settings.imageGen?.[mode]?.enabled === true);
  if (usable(CODEX)) return CODEX;
  const resolved = pins(lib, settings, RENDER_TARGET.MUSIC_VIDEO, {});
  if (!usable(resolved)) return 'refuse: no backend';
  // An External route with no endpoint is persisted and each image then fails.
  return resolved === EXTERNAL && !configuredSdUrl(settings) ? 'queues, then fails: no SD URL' : resolved;
}

// Cover art and the YouTube thumbnail (coverArtShared.js defaultImageRoute + artworkImageRequest.js).
function artwork(lib, settings, inputs) {
  const route = (needsInputImages) => {
    const mode = pins(lib, settings, RENDER_TARGET.MUSIC_VIDEO, { usableInstallFallback: true, needsInputImages });
    const ok = QUEUEABLE_IMAGE_MODES.includes(mode)
      && (!CLOUD_IMAGE_GEN_MODES.includes(mode) || settings.imageGen?.[mode]?.enabled === true);
    return ok ? mode : null;
  };
  let mode = route(false);
  if (mode && inputs) mode = route(true);
  if (!mode) return 'refuse: not set up';
  return outcome(settings, mode, { inputs });
}

const sprite = (lib, settings, inputs) => outcome(settings, lib.resolveQueueImageMode(
  lib.pickUsableMode(settings, lib.imageModeCandidates(settings, RENDER_TARGET.SPRITE_REFERENCE, null, { needsInputImages: inputs })),
  settings,
), { inputs });

const queueable = (lib, settings, inputs) => outcome(settings,
  pins(lib, settings, null, { usableInstallFallback: true, needsInputImages: inputs }), { inputs });

const FAMILIES = {
  'Image Gen page, untagged generate': (lib, s) => outcome(s, lib.resolveDefaultImageMode(s)),
  'Image Gen page, untagged generate with an input image': (lib, s) => outcome(s, lib.resolveDefaultImageMode(s), { inputs: true }),
  'tagged generate': (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.MUSIC_VIDEO, {
    fallbackMode: lib.resolveDefaultImageMode(s), usableInstallFallback: true,
  })),
  'tagged generate with an input image': (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.MUSIC_VIDEO, {
    fallbackMode: lib.resolveDefaultImageMode(s), usableInstallFallback: true, needsInputImages: true,
  }), { inputs: true }),
  deck: (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.DECK, { fallbackMode: EXTERNAL })),
  tabletop: (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.TABLETOP, { fallbackMode: EXTERNAL })),
  'universe builder': (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.UNIVERSE_BIBLE, { fallbackMode: EXTERNAL })),
  'universe character sheet': (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, {
    fallbackMode: LOCAL, needsInputImages: true,
  }), { refusesExternal: true }),
  // catalogMediaRefinement.resolveImageTargetLimits; the code-animation sheet tool resolves the same call.
  'catalog reference refinement and the code-animation sheet tool': (lib, s) => outcome(s, pins(lib, s,
    RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, { fallbackMode: LOCAL, needsInputImages: true }), { refusesExternal: true }),
  'sprite reference without an init image': (lib, s) => sprite(lib, s, false),
  'sprite reference derived from an init image': (lib, s) => sprite(lib, s, true),
  'Creative Director first pass': (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.SERIES_FIRST_PASS, { fallbackMode: EXTERNAL })),
  'music-video cast and sets': (lib, s) => castAndSets(lib, s),
  'cover art': (lib, s) => artwork(lib, s, false),
  'cover art or thumbnail with a reference image': (lib, s) => artwork(lib, s, true),
  'music-video auto-review': (lib, s) => outcome(s, pins(lib, s, RENDER_TARGET.MUSIC_VIDEO, {
    fallbackMode: EXTERNAL, usableInstallFallback: true,
  })),
  'comic / pipeline visual stage': (lib, s) => outcome(s, lib.pickUsableMode(s,
    lib.imageModeCandidates(s, RENDER_TARGET.PIPELINE_VISUAL, null))),
  'storyboard panel and mood board note': (lib, s) => queueable(lib, s, false),
  'storyboard panel with references': (lib, s) => queueable(lib, s, true),
  'concept explorer': (lib, s) => outcome(s, pins(lib, s, null, { usableInstallFallback: true, needsInputImages: true }),
    { refusesExternal: true }),
};

/** `{ [family]: { [shape]: outcome } }` for one set of resolvers. */
function callerTable(lib) {
  return Object.fromEntries(Object.entries(FAMILIES).map(([family, run]) => [family,
    Object.fromEntries(Object.entries(SHAPES).map(([shape, imageGen]) => [shape, run(lib, { imageGen })]))]));
}

const MAIN = JSON.parse(readFileSync(new URL('./renderModeLadder.callers.main.json', import.meta.url), 'utf8'));

const REASON = {
  'install-default': 'Issue decision: the install default (resolveDefaultImageMode) is the unpinned rung on every surface. '
    + 'Here it is local (a python path) or codex (#21639 order codex/grok/agy, on the user plan, not metered).',
  'self-managed': 'Accepted in review: a stored self-managed local model is a configured local runtime, so the install default is local.',
  'sd-url': 'Issue decision (row "only an external SD URL"): with an SD URL stored the install default is External for a '
    + 'text-only render. Image-input requests keep main\'s ladder. No metered provider is reached; SD URL plus fal stops billing fal.',
};

// [family, settings shape, main, now, reason]
const INTENTIONAL = [
  ["Image Gen page, untagged generate", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["Image Gen page, untagged generate with an input image", "only a self-managed local model", "refuse: EXTERNAL_IMAGE_INPUT_UNSUPPORTED", "local", REASON["self-managed"]],
  ["tagged generate", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["tagged generate", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["tagged generate", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["tagged generate with an input image", "only a self-managed local model", "refuse: EXTERNAL_IMAGE_INPUT_UNSUPPORTED", "local", REASON["self-managed"]],
  ["deck", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["deck", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["deck", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["tabletop", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["tabletop", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["tabletop", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["universe builder", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["universe builder", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["universe builder", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["universe character sheet", "only codex enabled", "local", "codex", REASON["install-default"]],
  ["catalog reference refinement and the code-animation sheet tool", "only codex enabled", "local", "codex", REASON["install-default"]],
  ["sprite reference without an init image", "only an SD URL", "local", "external", REASON["sd-url"]],
  ["sprite reference without an init image", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["sprite reference without an init image", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["Creative Director first pass", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["Creative Director first pass", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["Creative Director first pass", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["music-video cast and sets", "only an SD URL", "refuse: no backend", "external", REASON["sd-url"]],
  ["music-video cast and sets", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["music-video cast and sets", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
  ["music-video cast and sets", "SD URL plus fal", "refuse: no backend", "external", REASON["sd-url"]],
  ["cover art", "only an SD URL", "refuse: not set up", "external", REASON["sd-url"]],
  ["cover art", "only a python path", "refuse: not set up", "local", REASON["install-default"]],
  ["cover art", "only a self-managed local model", "refuse: not set up", "local", REASON["self-managed"]],
  ["cover art", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["cover art", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["cover art or thumbnail with a reference image", "only a python path", "refuse: not set up", "local", REASON["install-default"]],
  ["cover art or thumbnail with a reference image", "only a self-managed local model", "refuse: not set up", "local", REASON["self-managed"]],
  ["music-video auto-review", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["music-video auto-review", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["music-video auto-review", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["music-video auto-review", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["storyboard panel and mood board note", "only an SD URL", "refuse: no backend", "external", REASON["sd-url"]],
  ["storyboard panel and mood board note", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["storyboard panel and mood board note", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
  ["storyboard panel and mood board note", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["storyboard panel and mood board note", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["storyboard panel with references", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["storyboard panel with references", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
  ["concept explorer", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["concept explorer", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
];

const LIB = { resolveDefaultImageMode, resolveRenderTargetPins, imageModeCandidates, pickUsableMode, resolveQueueImageMode };
const NOW = callerTable(LIB);
const changed = new Map(INTENTIONAL.map(([family, shape, was, now, reason]) => [`${family} | ${shape}`, { was, now, reason }]));

describe('unpinned image backend: every caller matches main except the listed cells (#23018)', () => {
  it('covers every family and settings shape main was measured on', () => {
    expect(Object.keys(MAIN).sort()).toEqual(Object.keys(FAMILIES).sort());
    for (const family of Object.keys(FAMILIES)) expect(Object.keys(MAIN[family]).sort()).toEqual(Object.keys(SHAPES).sort());
  });

  it.each(Object.keys(FAMILIES))('%s', (family) => {
    const expected = Object.fromEntries(Object.keys(SHAPES).map((shape) => {
      const intent = changed.get(`${family} | ${shape}`);
      if (intent) expect({ shape, main: MAIN[family][shape] }).toEqual({ shape, main: intent.was });
      return [shape, intent ? intent.now : MAIN[family][shape]];
    }));
    expect(NOW[family]).toEqual(expected);
  });

  it('lists only real differences, each with a reason, and none moves onto a metered provider', () => {
    for (const [key, { was, now, reason }] of changed) {
      expect({ key, differs: was !== now, reason: typeof reason }).toEqual({ key, differs: true, reason: 'string' });
      expect({ key, metered: METERED_IMAGE_GEN_MODES.includes(now) }).toEqual({ key, metered: false });
    }
  });
});
