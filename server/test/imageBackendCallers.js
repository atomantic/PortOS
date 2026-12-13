/**
 * Every unpinned image-backend caller × every settings shape (#23018), as data the equivalence
 * test (`imageBackendCallers.test.js`) runs against the current code and that ran against the
 * merge base to record main's answers (`imageBackendCallers.main.json`).
 *
 * `callerTable(c)` takes the callers as data so the same declarations run on both trees:
 *   lib: resolveDefaultImageMode, resolveRenderTargetPins, imageModeCandidates, pickUsableMode,
 *        resolveQueueImageMode;
 *   callers (the real functions those surfaces call, exported for this table):
 *        fableLoomImageBackend      fableLoom/production.js resolveImageBackend
 *        commissionImageMode        creative/tools/media.js resolveCommissionImageRoute (mode)
 *        autoReviewFrameOptions     musicVideo/autoReviewDispatch.js frameRouteOptions
 *        castAndSetsRoute           musicVideo/cast/castAndSetsDispatch.js chooseCastAndSetsRoute
 *        defaultImageRoute          musicVideo/coverArtShared.js defaultImageRoute
 *        resolveRenderTargetConfig  imageGen/cloudProviderConfig.js
 * Options a pre-#23018 function does not know (`needsInputImages`) were ignored by it, which is
 * exactly how main behaved.
 *
 * A cell is what the user sees: the backend that renders, `external: refuse …` when the request
 * reaches External and fails there, or `refuse: …` for an up-front refusal.
 */
import { CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES, configuredSdUrl } from '../lib/generationModes.js';
import { RENDER_TARGET } from '../lib/renderTargets.js';

const { LOCAL, EXTERNAL, CODEX, FAL, GROK } = IMAGE_GEN_MODE;
const SD_URL = 'http://192.0.2.10:7860';
const PYTHON = '/opt/example/bin/python3';
// A self-managed local model (torch venv): a configured local runtime with no python path.
const SELF_MANAGED_MODEL = 'flux2-klein-9b';
const REFERENCE = '/example/reference.png';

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
  'python path plus fal': { local: { pythonPath: PYTHON }, ...enabled(FAL) },
  'fal plus codex, no SD URL': enabled(FAL, CODEX),
  'saved local': { mode: LOCAL, local: { pythonPath: PYTHON } },
  'saved external with a URL': { mode: EXTERNAL, external: { sdapiUrl: SD_URL } },
  ...Object.fromEntries(CLOUD_IMAGE_GEN_MODES.map((mode) => [`saved ${mode}`, { mode, ...enabled(mode) }])),
  'saved codex, codex disabled': { mode: CODEX, codex: { enabled: false } },
  'saved external, URL removed': { mode: EXTERNAL },
};

const cloudOff = (settings, mode) => CLOUD_IMAGE_GEN_MODES.includes(mode) && settings.imageGen?.[mode]?.enabled !== true;

// What the caller does with a resolved mode. `inputs`: the request carries input images;
// `refusesExternal`: the surface refuses External outright (it always needs input images).
function outcome(settings, mode, { inputs = false, refusesExternal = false } = {}) {
  if (!mode) return 'refuse: no backend';
  if (!QUEUEABLE_IMAGE_MODES.includes(mode)) return 'refuse: not queueable';
  if (cloudOff(settings, mode)) return 'refuse: provider disabled';
  if (mode !== EXTERNAL) return mode;
  if (refusesExternal) return 'external: refuse (the surface needs input images)';
  if (inputs) return 'external: refuse EXTERNAL_IMAGE_INPUT_UNSUPPORTED';
  return configuredSdUrl(settings) ? EXTERNAL : 'external: refuse IMAGE_GEN_NOT_CONFIGURED';
}

const pins = (c, settings, target, opts) => c.resolveRenderTargetPins(settings, target, opts).mode;

// Cover art and the YouTube thumbnail: artworkImageRequest.request asks defaultImageRoute once
// the request (and so its reference image) is built and the project's style references are
// counted; null refuses with "not set up". Style references are dropped on a backend that takes
// none, so a style-referenced cover is routed for images but never refused for them (`inputs`).
async function artwork(c, settings, inputs, { styleReferences = false } = {}) {
  const route = await c.defaultImageRoute(settings, { needsInputImages: inputs || styleReferences });
  return route ? outcome(settings, route.mode, { inputs }) : 'refuse: not set up';
}

const sprite = (c, settings, inputs) => outcome(settings, c.resolveQueueImageMode(
  c.pickUsableMode(settings, c.imageModeCandidates(settings, RENDER_TARGET.SPRITE_REFERENCE, null, { needsInputImages: inputs })),
  settings,
  { needsInputImages: inputs },
), { inputs });

const queueable = (c, settings, inputs) => outcome(settings,
  pins(c, settings, null, { usableInstallFallback: true, needsInputImages: inputs }), { inputs });

// A creative commission whose project pins a backend this install has not enabled.
const DISABLED_PIN_PROJECT = { renderBackend: { image: { mode: GROK } } };
const commission = (c, settings, inputs) => outcome(settings, c.commissionImageMode(settings, {
  prompt: 'example', ...(inputs ? { referenceImagePaths: [REFERENCE] } : {}),
}, DISABLED_PIN_PROJECT), { inputs });

// A music-video scene frame in an auto-review run (frameRoute). Every frame route is resolved for
// input images (dispatchFrame may add panel cast and project style references); `inputs` labels
// whether this frame carries scene conditioning, which fails on a backend that takes none.
const autoReviewFrame = (c, settings, inputs) => outcome(settings, c.resolveRenderTargetConfig(settings,
  RENDER_TARGET.MUSIC_VIDEO, c.autoReviewFrameOptions({}, { needsInputImages: true })).mode, { inputs });

// Cast & Sets: every image carries references; an External route starts the stage and each
// image then fails at dispatch.
async function castAndSets(c, settings) {
  const route = await c.castAndSetsRoute({}, { settings });
  return route ? outcome(settings, route.mode, { inputs: true }) : 'refuse: no backend';
}

/** `{ [family]: { inputs, run(c, settings) } }`: `inputs` marks a request that carries input images. */
export const FAMILIES = {
  'Image Gen page, untagged generate': { inputs: false, run: (c, s) => outcome(s, c.resolveDefaultImageMode(s)) },
  'Image Gen page, untagged generate with an input image': {
    inputs: true, run: (c, s) => outcome(s, c.resolveDefaultImageMode(s), { inputs: true }),
  },
  'tagged generate': {
    inputs: false,
    run: (c, s) => outcome(s, pins(c, s, RENDER_TARGET.MUSIC_VIDEO, {
      fallbackMode: c.resolveDefaultImageMode(s), usableInstallFallback: true, needsInputImages: false,
    })),
  },
  'tagged generate with an input image': {
    inputs: true,
    run: (c, s) => outcome(s, pins(c, s, RENDER_TARGET.MUSIC_VIDEO, {
      fallbackMode: c.resolveDefaultImageMode(s), usableInstallFallback: true, needsInputImages: true,
    }), { inputs: true }),
  },
  deck: { inputs: false, run: (c, s) => outcome(s, pins(c, s, RENDER_TARGET.DECK, { fallbackMode: EXTERNAL, needsInputImages: false })) },
  tabletop: { inputs: false, run: (c, s) => outcome(s, pins(c, s, RENDER_TARGET.TABLETOP, { fallbackMode: EXTERNAL, needsInputImages: false })) },
  'universe builder': {
    inputs: false, run: (c, s) => outcome(s, pins(c, s, RENDER_TARGET.UNIVERSE_BIBLE, { fallbackMode: EXTERNAL, needsInputImages: false })),
  },
  // universeCharacterSheet.js; catalogMediaRefinement.resolveImageTargetLimits and the
  // code-animation sheet tool make the same call.
  'universe character sheet, catalog refinement, code-animation sheet tool': {
    inputs: true,
    run: (c, s) => outcome(s, pins(c, s, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, {
      fallbackMode: LOCAL, needsInputImages: true,
    }), { refusesExternal: true }),
  },
  'sprite reference without an init image': { inputs: false, run: (c, s) => sprite(c, s, false) },
  'sprite reference derived from an init image': { inputs: true, run: (c, s) => sprite(c, s, true) },
  'Creative Director first pass': {
    inputs: false, run: (c, s) => outcome(s, pins(c, s, RENDER_TARGET.SERIES_FIRST_PASS, { fallbackMode: EXTERNAL, needsInputImages: false })),
  },
  'creative agent, disabled pin, text only': { inputs: false, run: (c, s) => commission(c, s, false) },
  'creative agent, disabled pin, with references': { inputs: true, run: (c, s) => commission(c, s, true) },
  'FableLoom production, unpinned and canon-conditioned': {
    inputs: true, run: (c, s) => outcome(s, c.fableLoomImageBackend(s, {}), { inputs: true }),
  },
  'music-video cast and sets': { inputs: true, run: castAndSets },
  'cover art': { inputs: false, run: (c, s) => artwork(c, s, false) },
  'cover art with project style references': { inputs: false, run: (c, s) => artwork(c, s, false, { styleReferences: true }) },
  'cover art or thumbnail with a reference image': { inputs: true, run: (c, s) => artwork(c, s, true) },
  'music-video auto-review frame, no cast references': { inputs: false, run: (c, s) => autoReviewFrame(c, s, false) },
  'music-video auto-review frame with cast references': { inputs: true, run: (c, s) => autoReviewFrame(c, s, true) },
  'comic / pipeline visual stage': {
    inputs: false,
    run: (c, s) => outcome(s, c.pickUsableMode(s, c.imageModeCandidates(s, RENDER_TARGET.PIPELINE_VISUAL, null, { needsInputImages: false }))),
  },
  'storyboard panel and mood board note': { inputs: false, run: (c, s) => queueable(c, s, false) },
  'storyboard panel with references': { inputs: true, run: (c, s) => queueable(c, s, true) },
  'concept explorer': {
    inputs: true,
    run: (c, s) => outcome(s, pins(c, s, null, { usableInstallFallback: true, needsInputImages: true }), { refusesExternal: true }),
  },
};

/** The callers `callerTable` reads, from one tree's modules. */
export function callersFrom(m) {
  return {
    resolveDefaultImageMode: m.capabilities.resolveDefaultImageMode,
    resolveRenderTargetPins: m.ladder.resolveRenderTargetPins,
    imageModeCandidates: m.ladder.imageModeCandidates,
    pickUsableMode: m.ladder.pickUsableMode,
    resolveQueueImageMode: m.modes.resolveQueueImageMode,
    resolveRenderTargetConfig: m.cloudProviderConfig.resolveRenderTargetConfig,
    fableLoomImageBackend: m.fableLoomProduction.resolveImageBackend,
    commissionImageMode: (...args) => m.creativeMediaTools.resolveCommissionImageRoute(...args)?.mode ?? null,
    autoReviewFrameOptions: m.autoReviewDispatch.frameRouteOptions,
    castAndSetsRoute: m.castAndSetsDispatch.chooseCastAndSetsRoute,
    defaultImageRoute: m.coverArtShared.defaultImageRoute,
  };
}

/** `{ [family]: { [shape]: cell } }` for one set of callers. */
export async function callerTable(c) {
  const table = {};
  for (const [family, { run }] of Object.entries(FAMILIES)) {
    table[family] = {};
    for (const [shape, imageGen] of Object.entries(SHAPES)) table[family][shape] = await run(c, { imageGen });
  }
  return table;
}
