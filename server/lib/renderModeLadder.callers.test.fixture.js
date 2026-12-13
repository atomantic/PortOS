/**
 * Caller table for the image-backend install default (#23018): every surface that resolves an
 * unpinned image backend, declared as the exact resolver call it makes plus the refusal it
 * applies afterwards, and every settings shape the review asked for. Not a test file itself:
 * `renderModeLadder.callers.test.js` runs it against the current resolvers, and the same
 * module, handed the pre-#23018 resolvers, produced that test's expected (main) values.
 *
 * `lib` is `{ resolveDefaultImageMode, resolveRenderTargetPins, imageModeCandidates,
 * pickUsableMode, resolveQueueImageMode }`. Options a pre-#23018 resolver does not know
 * (`needsInputImages`) are ignored by it, which is exactly how main behaved.
 */
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES, CLOUD_IMAGE_GEN_MODES, configuredSdUrl } from './generationModes.js';
import { RENDER_TARGET } from './renderTargets.js';

const { LOCAL, EXTERNAL, CODEX, FAL } = IMAGE_GEN_MODE;
const SD_URL = 'http://192.0.2.10:7860';
const PYTHON = '/opt/example/bin/python3';
// A self-managed local model (torch venv): a configured local runtime with no python path.
const SELF_MANAGED_MODEL = 'flux2-klein-9b';

const enabled = (...modes) => Object.fromEntries(modes.map((mode) => [mode, { enabled: true }]));

export const SHAPES = {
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

export const FAMILIES = {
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
export function callerTable(lib) {
  return Object.fromEntries(Object.entries(FAMILIES).map(([family, run]) => [family,
    Object.fromEntries(Object.entries(SHAPES).map(([shape, imageGen]) => [shape, run(lib, { imageGen })]))]));
}
