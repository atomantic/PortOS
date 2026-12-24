import { describe, it, expect } from 'vitest';
import SEED_SETTINGS from '../../../data.reference/settings.json';
import { resolveQueueImageMode } from '../../../server/lib/renderModeLadder.js';
import {
  PIPELINE_IMAGE_DEFAULTS, readPipelineImageSettings, pipelineImageCfgToRenderOpts, resolveRenderCfg,
} from './pipelineImageDefaults';
import {
  CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE, RENDER_TARGET, imageModeCandidates, pickUsableMode, resolveDefaultImageMode, resolveRenderTargetPins,
} from './imageGenModes';
import { deriveAvailableBackends } from './imageGenBackends';
import { readWrImageSettings } from './wrImageDefaults';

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

  it('falls through a stored mode whose backend was disabled', () => {
    expect(readPipelineImageSettings({
      imageGen: { codex: { enabled: false }, grok: { enabled: true } },
      pipeline: { imageGen: { mode: 'codex' } },
    }).mode).toBe(IMAGE_GEN_MODE.GROK);
    expect(readPipelineImageSettings({ pipeline: { imageGen: { mode: 'codex' } } }).mode)
      .toBe(IMAGE_GEN_MODE.LOCAL);
  });

  it.each(CLOUD_IMAGE_GEN_MODES)('defaults to an enabled %s backend', (mode) => {
    expect(readPipelineImageSettings({ imageGen: { [mode]: { enabled: true } } }).mode).toBe(mode);
    expect(readPipelineImageSettings({ imageGen: { mode, [mode]: { enabled: true } } }).mode).toBe(mode);
  });

  it('honours the saved install mode before the hosted tail', () => {
    expect(readPipelineImageSettings({
      imageGen: { mode: 'local', codex: { enabled: true } },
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

// A form submits the backend it shows, so a paid preselection bills the user (#26233).
describe('the Pipeline and Writers Room forms show the backend the server picks (#26233)', () => {
  const python = { local: { pythonPath: '/opt/example/bin/python3' } };
  const fal = { fal: { enabled: true } };
  it.each([
    ['saved external without a URL, python path plus fal', { mode: 'external', ...python, ...fal }, {}, IMAGE_GEN_MODE.LOCAL],
    ['saved codex switched off, python path plus fal', { mode: 'codex', codex: { enabled: false }, ...python, ...fal }, {}, IMAGE_GEN_MODE.LOCAL],
    ['saved external without a URL, codex plus fal', { mode: 'external', codex: { enabled: true }, ...fal }, {}, IMAGE_GEN_MODE.CODEX],
    ['the form stored codex, now switched off, python path plus fal', { mode: 'local', codex: { enabled: false }, ...python, ...fal }, { mode: 'codex' }, IMAGE_GEN_MODE.LOCAL],
    ['the form stored fal, chosen by the user', { mode: 'local', ...python, ...fal }, { mode: 'fal' }, IMAGE_GEN_MODE.FAL],
  ])('%s', (_label, imageGen, stored, expected) => {
    const settings = { imageGen, pipeline: { imageGen: stored }, writersRoom: { imageGen: stored } };
    expect({
      server: resolveQueueImageMode(stored.mode, settings, { needsInputImages: false }),
      pipeline: readPipelineImageSettings(settings).mode,
      writersRoom: readWrImageSettings(settings, deriveAvailableBackends(settings)).mode,
    }).toEqual({ server: expected, pipeline: expected, writersRoom: expected });
  });

  it('with no saved install mode, the comic-page form alone still prefers a hosted backend over local', () => {
    const settings = { imageGen: { ...python, codex: { enabled: true } } };
    expect(readPipelineImageSettings(settings).mode).toBe(IMAGE_GEN_MODE.CODEX);
    expect(readWrImageSettings(settings, deriveAvailableBackends(settings)).mode).toBe(IMAGE_GEN_MODE.LOCAL);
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
  // These rows are text-only renders; image-input requests are tabled in
  // server/services/imageGen/queueableParams.safety.test.js.
  const text = { needsInputImages: false };
  const RESOLVERS = {
    resolveDefaultImageMode: (settings) => resolveDefaultImageMode(settings),
    pickUsableMode: (settings, record) => pickUsableMode(settings, imageModeCandidates(settings, TARGET, record, text)),
    // The tagged generate route's call (prepareParams.resolveRecordRenderPin).
    resolveRenderTargetPins: (settings, record) => resolveRenderTargetPins(settings, TARGET, {
      recordMode: record?.imageMode, recordModel: record?.imageModelId, usableInstallFallback: true,
      fallbackMode: resolveDefaultImageMode(settings), ...text,
    }).mode,
    resolveQueueImageMode: (settings, record) => resolveQueueImageMode(record?.imageMode ?? null, settings, text),
    resolveRenderCfg: (settings, record) => resolveRenderCfg(settings, { record, target: TARGET, ...text }).mode,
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

  // The install default itself still names the saved provider, so batch surfaces can refuse it.
  it('saved codex switched off, with a python path and fal on: the preview and every dispatch take the free backend (#26101)', () => {
    const settings = { imageGen: {
      mode: IMAGE_GEN_MODE.CODEX, codex: { enabled: false }, local: { pythonPath: '/opt/example/bin/python3' }, fal: { enabled: true },
    } };
    expect(answers(LADDERS, settings, null)).toEqual(every(LADDERS, IMAGE_GEN_MODE.LOCAL));
  });

  // With nothing configured each resolver keeps its own answer (the job builder's is in
  // server/services/imageGen/queueableParams.safety.test.js): the install default and the
  // tagged route say External (an immediate "No SD API URL configured" refusal), while this
  // preview, the candidate ladder and the queue resolver end on local as before.
  it('nothing configured: each resolver keeps its pre-#23018 answer', () => {
    expect(answers(Object.keys(RESOLVERS), { imageGen: {} }, null)).toEqual({
      resolveDefaultImageMode: IMAGE_GEN_MODE.EXTERNAL,
      resolveRenderTargetPins: IMAGE_GEN_MODE.EXTERNAL,
      resolveRenderCfg: IMAGE_GEN_MODE.LOCAL,
      pickUsableMode: IMAGE_GEN_MODE.LOCAL,
      resolveQueueImageMode: IMAGE_GEN_MODE.LOCAL,
    });
  });

  // Kept on purpose: comic pages (the pipeline-visual target) prefer a hosted backend when no
  // install mode is SAVED, because cloud models render multi-panel pages far better.
  it('pipeline visuals with no saved mode prefer a hosted backend over the derived default', () => {
    const [, settings] = ROWS[0];
    expect(resolveDefaultImageMode(settings)).toBe(IMAGE_GEN_MODE.LOCAL);
    expect(pickUsableMode(settings, imageModeCandidates(settings, RENDER_TARGET.PIPELINE_VISUAL, null, text))).toBe(IMAGE_GEN_MODE.CODEX);
    const saved = { imageGen: { ...settings.imageGen, mode: IMAGE_GEN_MODE.LOCAL } };
    expect(pickUsableMode(saved, imageModeCandidates(saved, RENDER_TARGET.PIPELINE_VISUAL, null, text))).toBe(IMAGE_GEN_MODE.LOCAL);
  });

  it.each(ROWS)('an explicit record pin wins over the install default: %s', (_label, settings) => {
    const pinned = { ...settings, imageGen: { ...settings.imageGen, grok: { enabled: true } } };
    expect(answers(LADDERS, pinned, { imageMode: IMAGE_GEN_MODE.GROK })).toEqual(every(LADDERS, IMAGE_GEN_MODE.GROK));
  });
});
// @vitest-environment node
