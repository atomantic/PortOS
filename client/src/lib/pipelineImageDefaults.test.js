import { describe, it, expect } from 'vitest';
import SEED_SETTINGS from '../../../data.reference/settings.json';
import { resolveQueueImageMode } from '../../../server/lib/renderModeLadder.js';
import {
  PIPELINE_IMAGE_DEFAULTS, readPipelineImageSettings, pipelineImageCfgToRenderOpts, resolveRenderCfg,
} from './pipelineImageDefaults';
import {
  IMAGE_GEN_MODE, RENDER_TARGET, imageModeCandidates, pickUsableMode, resolveDefaultImageMode, resolveRenderTargetPins,
} from './imageGenModes';

describe('readPipelineImageSettings', () => {
  it('prefers an enabled cloud backend over local, codex first', () => {
    expect(readPipelineImageSettings({ imageGen: { codex: { enabled: true }, agy: { enabled: true } } }).mode)
      .toBe(IMAGE_GEN_MODE.CODEX);
    expect(readPipelineImageSettings({ imageGen: { agy: { enabled: true } } }).mode)
      .toBe(IMAGE_GEN_MODE.AGY);
    expect(readPipelineImageSettings({}).mode).toBe(PIPELINE_IMAGE_DEFAULTS.mode);
  });

  it("lets a stored settings.pipeline.imageGen mode win over the cloud preference", () => {
    expect(readPipelineImageSettings({
      imageGen: { codex: { enabled: true } },
      pipeline: { imageGen: { mode: 'local' } },
    }).mode).toBe(IMAGE_GEN_MODE.LOCAL);
  });

  it('uses the install-wide local image model when the pipeline has no saved model choice', () => {
    expect(readPipelineImageSettings({
      imageGen: { local: { modelId: 'qwen-image-2.1' } },
      pipeline: { imageGen: { mode: 'local' } },
    }).modelId).toBe('qwen-image-2.1');
    expect(readPipelineImageSettings({ pipeline: { imageGen: { mode: 'local' } } }).modelId)
      .toBe('qwen-image-2.1');
  });

  it('keeps Qwen-Image 2.1 as the unresolved local form default', () => {
    expect(PIPELINE_IMAGE_DEFAULTS.modelId).toBe('qwen-image-2.1');
    expect(readPipelineImageSettings(null).modelId).toBe('qwen-image-2.1');
  });
});

describe('pipelineImageCfgToRenderOpts', () => {
  it('sends modelId only for local', () => {
    const local = pipelineImageCfgToRenderOpts({ mode: 'local', modelId: 'flux-1', width: 512 });
    expect(local.modelId).toBe('flux-1');
    const cloud = pipelineImageCfgToRenderOpts({ mode: 'agy', modelId: 'flux-1', width: 512 });
    expect(cloud.modelId).toBeUndefined();
  });

  // `Number('')` is 0 — an unset seed used to ride out as a HARD `seed: 0`,
  // which the local runner honors as a fixed seed, so every render of the same
  // prompt came back identical. Unset must mean absent.
  it('omits unset numeric knobs instead of coercing the blank to zero', () => {
    const opts = pipelineImageCfgToRenderOpts({
      ...PIPELINE_IMAGE_DEFAULTS, mode: 'local', modelId: 'flux-1', width: 512, height: 512,
    });
    expect(opts).toEqual({ mode: 'local', modelId: 'flux-1', width: 512, height: 512 });
    expect(pipelineImageCfgToRenderOpts({ mode: 'local', seed: '  ' }).seed).toBeUndefined();
    expect(pipelineImageCfgToRenderOpts({ mode: 'local' }).guidance).toBeUndefined();
  });

  it('still sends an explicit zero the user actually typed', () => {
    const opts = pipelineImageCfgToRenderOpts({ mode: 'local', seed: '0', guidance: '0' });
    expect(opts.seed).toBe(0);
    expect(opts.guidance).toBe(0);
  });

  it('forwards a cloud-CLI model as cloudModel, which is the knob the dispatcher reads', () => {
    expect(pipelineImageCfgToRenderOpts({ mode: 'agy', cloudModel: 'gemini-3.5-pro' }).cloudModel)
      .toBe('gemini-3.5-pro');
    // Local reads modelId instead — a cloudModel here would be dead weight.
    expect(pipelineImageCfgToRenderOpts({ mode: 'local', cloudModel: 'gemini-3.5-pro' }).cloudModel)
      .toBeUndefined();
  });
});

// One table for every unpinned image-backend fallback (#23018): the same stored settings name
// the same backend whether the server dispatch ladders or this browser preview resolve them.
describe('unpinned image backend: one answer per settings row (#23018)', () => {
  const SD_URL = 'http://192.0.2.10:7860';
  const TARGET = RENDER_TARGET.MUSIC_VIDEO;
  const RESOLVERS = {
    resolveDefaultImageMode: (settings) => resolveDefaultImageMode(settings),
    pickUsableMode: (settings, record) => pickUsableMode(settings, imageModeCandidates(settings, TARGET, record)),
    resolveRenderTargetPins: (settings, record) => resolveRenderTargetPins(settings, TARGET, {
      recordMode: record?.imageMode, recordModel: record?.imageModelId, usableInstallFallback: true,
    }).mode,
    resolveQueueImageMode: (settings, record) => resolveQueueImageMode(record?.imageMode ?? null, settings),
    resolveRenderCfg: (settings, record) => resolveRenderCfg(settings, { record, target: TARGET }).mode,
  };
  const LADDERS = Object.keys(RESOLVERS).filter((name) => name !== 'resolveDefaultImageMode');
  const answers = (names, settings, record) => Object.fromEntries(names.map((name) => [name, RESOLVERS[name](settings, record)]));
  const every = (names, mode) => Object.fromEntries(names.map((name) => [name, mode]));
  const ROWS = [
    ['no saved mode, local python path and codex enabled', {
      imageGen: { local: { pythonPath: '/opt/example/bin/python3' }, codex: { enabled: true } },
    }, IMAGE_GEN_MODE.LOCAL],
    ['no saved mode, only an external SD URL', {
      imageGen: { external: { sdapiUrl: SD_URL } },
    }, IMAGE_GEN_MODE.EXTERNAL],
    ['saved external mode with a URL and codex enabled', {
      imageGen: { mode: IMAGE_GEN_MODE.EXTERNAL, external: { sdapiUrl: SD_URL }, codex: { enabled: true } },
    }, IMAGE_GEN_MODE.EXTERNAL],
    ['no saved mode, a stored self-managed local model and codex enabled', {
      imageGen: { local: { modelId: 'flux2-klein-9b' }, codex: { enabled: true } },
    }, IMAGE_GEN_MODE.LOCAL],
    ['shipped seed settings', SEED_SETTINGS, IMAGE_GEN_MODE.CODEX],
  ];

  it.each(ROWS)('%s', (_label, settings, expected) => {
    expect(answers(Object.keys(RESOLVERS), settings, null)).toEqual(every(Object.keys(RESOLVERS), expected));
  });

  // Nothing configured: #21639 keeps External as the install default, and the render-target
  // resolvers (deck, tabletop, universe bible, CD first pass, tagged generate, and this preview)
  // keep it, so each refuses at once with "No SD API URL configured" instead of queueing a local
  // job the runtime may not run. Kept as before this change: the candidate ladder (pipeline
  // visuals, sprites) and the queue resolver (FableLoom auto) end on local.
  it('nothing configured: render targets keep the External refusal, the candidate and queue ladders end on local', () => {
    const settings = { imageGen: {} };
    const external = ['resolveDefaultImageMode', 'resolveRenderTargetPins', 'resolveRenderCfg'];
    expect(answers(external, settings, null)).toEqual(every(external, IMAGE_GEN_MODE.EXTERNAL));
    const local = ['pickUsableMode', 'resolveQueueImageMode'];
    expect(answers(local, settings, null)).toEqual(every(local, IMAGE_GEN_MODE.LOCAL));
  });

  // Targets whose renders carry input images or a multi-zone layout never derive External
  // (it takes no input image): an SD URL alone leaves them on the ladder they used before.
  it.each([
    ['only an SD URL', { imageGen: { external: { sdapiUrl: SD_URL } } }, IMAGE_GEN_MODE.LOCAL],
    ['an SD URL and codex enabled', { imageGen: { external: { sdapiUrl: SD_URL }, codex: { enabled: true } } }, IMAGE_GEN_MODE.CODEX],
    ['nothing configured', { imageGen: {} }, IMAGE_GEN_MODE.LOCAL],
  ])('character sheets and sprite derives with %s', (_label, settings, expected) => {
    expect(resolveRenderTargetPins(settings, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET).mode).toBe(expected);
    expect(pickUsableMode(settings, imageModeCandidates(settings, RENDER_TARGET.SPRITE_REFERENCE))).toBe(expected);
    expect(resolveRenderCfg(settings, { target: RENDER_TARGET.UNIVERSE_CHARACTER_SHEET }).mode).toBe(expected);
    // A SAVED External stays exact, so those surfaces keep their existing refusal.
    const saved = { imageGen: { ...settings.imageGen, mode: IMAGE_GEN_MODE.EXTERNAL } };
    expect(resolveRenderTargetPins(saved, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET).mode).toBe(IMAGE_GEN_MODE.EXTERNAL);
  });

  // Kept on purpose: comic pages (the pipeline-visual target) prefer a hosted backend when no
  // install mode is SAVED, because cloud models render multi-panel pages far better.
  it('pipeline visuals with no saved mode prefer a hosted backend over the derived default', () => {
    const [, settings] = ROWS[0];
    expect(resolveDefaultImageMode(settings)).toBe(IMAGE_GEN_MODE.LOCAL);
    expect(pickUsableMode(settings, imageModeCandidates(settings, RENDER_TARGET.PIPELINE_VISUAL))).toBe(IMAGE_GEN_MODE.CODEX);
    const saved = { imageGen: { ...settings.imageGen, mode: IMAGE_GEN_MODE.LOCAL } };
    expect(pickUsableMode(saved, imageModeCandidates(saved, RENDER_TARGET.PIPELINE_VISUAL))).toBe(IMAGE_GEN_MODE.LOCAL);
  });

  it.each(ROWS)('an explicit record pin wins over the install default: %s', (_label, settings) => {
    const pinned = { ...settings, imageGen: { ...settings.imageGen, grok: { enabled: true } } };
    expect(answers(LADDERS, pinned, { imageMode: IMAGE_GEN_MODE.GROK })).toEqual(every(LADDERS, IMAGE_GEN_MODE.GROK));
  });
});
// @vitest-environment node
