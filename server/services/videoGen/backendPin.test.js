import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveVideoBackendPin, grokVideoJobParams, videoBackendJobParams } from './backendPin.js';
import { CLOUD_VIDEO_GEN_MODES, VIDEO_GEN_MODE, VIDEO_GEN_MODES } from './modes.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { PATHS } from '../../lib/paths.js';

// A real image library on disk: the hosted arms re-anchor a start frame against the approved
// image roots, so a fixture path has to be a file one of those roots actually holds.
let sandbox;
let libraryFrame;
let outsideFile;
let stagedUpload;
const savedPaths = {};
beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'backend-pin-'));
  for (const key of ['images', 'imageRefs', 'uploads']) {
    savedPaths[key] = PATHS[key];
    PATHS[key] = join(sandbox, key);
    mkdirSync(PATHS[key]);
  }
  libraryFrame = join(PATHS.images, 'frame.png');
  // Both exist and are readable, so a refusal is the root check and not a missing file.
  outsideFile = join(sandbox, 'private-notes.png');
  stagedUpload = join(PATHS.uploads, 'staged.png');
  for (const path of [libraryFrame, outsideFile, stagedUpload]) writeFileSync(path, 'x');
});
afterAll(() => {
  Object.assign(PATHS, savedPaths);
  rmSync(sandbox, { recursive: true, force: true });
});

const refusal = (run) => {
  try { run(); } catch (err) { return err; }
  return null;
};

const grokOn = { imageGen: { grok: { enabled: true, grokPath: '/usr/local/bin/grok' } } };
const grokOff = { imageGen: { grok: { enabled: false, grokPath: '/usr/local/bin/grok' } } };
const project = (video) => ({ id: 'proj-1', renderBackend: video ? { video } : undefined });

describe('resolveVideoBackendPin', () => {
  it('reports no pin and resolves local when nothing is pinned', () => {
    // The byte-identical-when-auto contract: `pinned:false` is what lets the
    // planner's enqueue tool return the caller's params untouched.
    expect(resolveVideoBackendPin(project(null), grokOn)).toEqual({
      pinned: false, requested: null, mode: VIDEO_GEN_MODE.LOCAL, modelId: null,
    });
  });

  it('honors the project pin over the install default', () => {
    const pin = resolveVideoBackendPin(project({ mode: 'grok', modelId: null }), grokOn);
    expect(pin).toEqual({ pinned: true, requested: 'grok', mode: VIDEO_GEN_MODE.GROK, modelId: null });
  });

  it('reports requested vs resolved so a caller can spot a degraded pin', () => {
    // requested !== mode is the ONLY signal that the ladder overrode the user.
    const degraded = resolveVideoBackendPin(project({ mode: 'grok' }), grokOff);
    expect(degraded.requested).toBe('grok');
    expect(degraded.mode).toBe(VIDEO_GEN_MODE.LOCAL);

    const honored = resolveVideoBackendPin(project({ mode: 'grok' }), grokOn);
    expect(honored.requested).toBe(honored.mode);
  });

  it("reports no request for the 'auto' sentinel, so it never reads as degraded", () => {
    expect(resolveVideoBackendPin(project({ mode: 'auto' }), grokOff).requested).toBe(null);
  });

  it('counts a model-only pin as pinned so the planner path cannot drop it', () => {
    // Both surfaces must agree: the scene path reads modelId unconditionally,
    // so if `pinned` were false here the planner path's byte-identical early
    // return would silently discard a model the user explicitly chose.
    const pin = resolveVideoBackendPin(project({ modelId: 'ltx-13b' }), grokOn);
    expect(pin.pinned).toBe(true);
    expect(pin.mode).toBe(VIDEO_GEN_MODE.LOCAL);
    expect(pin.modelId).toBe('ltx-13b');
  });

  it('counts a model-only render-target default as pinned', () => {
    const settings = {
      ...grokOn,
      renderDefaults: { [RENDER_TARGET.CREATIVE_AGENT]: { videoModel: 'target-model' } },
    };
    expect(resolveVideoBackendPin(project(null), settings)).toEqual({
      pinned: true, requested: null, mode: VIDEO_GEN_MODE.LOCAL, modelId: 'target-model',
    });
  });

  it('degrades a grok pin to local when grok is not enabled', () => {
    // A nightly commission must still produce something rather than failing
    // every fire because the user flipped the toggle off after pinning.
    const pin = resolveVideoBackendPin(project({ mode: 'grok', modelId: null }), grokOff);
    expect(pin.mode).toBe(VIDEO_GEN_MODE.LOCAL);
    // Still `pinned` — a caller must NOT treat a degraded pin as "no pin", or
    // the local branch would skip applying the pinned model id.
    expect(pin.pinned).toBe(true);
  });

  it('carries the project pin model id', () => {
    const pin = resolveVideoBackendPin(project({ mode: 'local', modelId: 'ltx-2b' }), grokOn);
    expect(pin).toEqual({ pinned: true, requested: 'local', mode: VIDEO_GEN_MODE.LOCAL, modelId: 'ltx-2b' });
  });

  it("prefers the project pin's model over the render-target default", () => {
    const settings = {
      ...grokOn,
      renderDefaults: { [RENDER_TARGET.CREATIVE_AGENT]: { videoMode: 'local', videoModel: 'target-model' } },
    };
    const pin = resolveVideoBackendPin(project({ mode: 'local', modelId: 'project-model' }), settings);
    expect(pin.modelId).toBe('project-model');
  });

  it('falls back to the render-target default when the project pins nothing', () => {
    const settings = {
      ...grokOn,
      renderDefaults: { [RENDER_TARGET.CREATIVE_AGENT]: { videoMode: 'local', videoModel: 'target-model' } },
    };
    const pin = resolveVideoBackendPin(project(null), settings);
    expect(pin).toEqual({ pinned: true, requested: null, mode: VIDEO_GEN_MODE.LOCAL, modelId: 'target-model' });
  });

  it('falls back to the install-wide videoGen.mode pin', () => {
    const pin = resolveVideoBackendPin(project(null), { ...grokOn, videoGen: { mode: 'grok' } });
    expect(pin).toEqual({ pinned: true, requested: null, mode: VIDEO_GEN_MODE.GROK, modelId: null });
  });

  it("treats the 'auto' sentinel as no pin", () => {
    const settings = {
      ...grokOn,
      renderDefaults: { [RENDER_TARGET.CREATIVE_AGENT]: { videoMode: 'auto' } },
    };
    expect(resolveVideoBackendPin(project({ mode: 'auto' }), settings).pinned).toBe(false);
  });

  it('tolerates an absent project and absent settings', () => {
    expect(resolveVideoBackendPin(null, null)).toEqual({
      pinned: false, requested: null, mode: VIDEO_GEN_MODE.LOCAL, modelId: null,
    });
  });

  it.each([
    ['higgsfield', 'bytedance/seedance-2.5'],
    ['google', 'veo-3.1-generate-001'],
  ])('keeps a curated %s project model through dispatch', (mode, modelId) => {
    const settings = { videoGen: { [mode]: { apiKey: 'key' } } };
    const pin = resolveVideoBackendPin(project({ mode, modelId }), settings);
    expect(videoBackendJobParams(settings, pin, { prompt: 'A lighthouse' }, { durationSeconds: 8 }))
      .toMatchObject({ mode, modelId, videoMode: 'text', duration: 8 });
    expect(resolveVideoBackendPin(project({ mode, modelId: 'unknown-model' }), settings).modelId).toBeNull();
  });

  // A Runway model pin renders on the pinned catalog model (its price and
  // end-frame support differ from the Gen-4.5 default), and never leaks into
  // the local fallback when the Runway key goes away.
  it('carries a curated Runway model pin into the Runway job and drops it from a local fallback', () => {
    const runwayOn = { videoGen: { runway: { apiKey: 'key_test' } } };
    const pin = resolveVideoBackendPin(project({ mode: 'runway', modelId: 'kling2.5_turbo_pro' }), runwayOn);
    expect(pin).toMatchObject({ mode: VIDEO_GEN_MODE.RUNWAY, modelId: 'kling2.5_turbo_pro' });
    expect(videoBackendJobParams(runwayOn, pin, { sourceImagePath: libraryFrame, duration: 5 }))
      .toMatchObject({ mode: VIDEO_GEN_MODE.RUNWAY, modelId: 'kling2.5_turbo_pro', videoMode: 'image', duration: 5 });
    expect(resolveVideoBackendPin(project({ mode: 'runway', modelId: 'not-a-runway-model' }), runwayOn).modelId).toBeNull();

    const prev = process.env.RUNWAYML_API_SECRET;
    delete process.env.RUNWAYML_API_SECRET;
    const lapsed = resolveVideoBackendPin(project({ mode: 'runway', modelId: 'kling2.5_turbo_pro' }), {});
    if (prev !== undefined) process.env.RUNWAYML_API_SECRET = prev;
    expect(lapsed).toMatchObject({ requested: 'runway', mode: VIDEO_GEN_MODE.LOCAL, modelId: null });
  });
});

describe('grokVideoJobParams', () => {
  it('stamps the queue discriminator and the t2v semantic', () => {
    const params = grokVideoJobParams(grokOn, { durationSeconds: 6 });
    expect(params.mode).toBe(VIDEO_GEN_MODE.GROK);
    expect(params.videoMode).toBe('text');
    expect(params.grokPath).toBe('/usr/local/bin/grok');
  });

  it('marks an i2v render when a source image is present', () => {
    expect(grokVideoJobParams(grokOn, { sourceImagePath: '/img/a.png', durationSeconds: 6 }).videoMode)
      .toBe('image');
  });

  it('rounds a local-lane duration UP to a length grok delivers', () => {
    // An 8s scene must not silently come back 6s — grok only does 6, 10 or 15.
    expect(grokVideoJobParams(grokOn, { durationSeconds: 8 }).duration).toBe(10);
    expect(grokVideoJobParams(grokOn, { durationSeconds: 4 }).duration).toBe(6);
    expect(grokVideoJobParams(grokOn, { durationSeconds: 30 }).duration).toBe(15);
    expect(grokVideoJobParams(grokOn, { durationSeconds: 30 }).chainDurations).toEqual([15, 15]);
    expect(grokVideoJobParams(grokOn, { durationSeconds: 8 }).chainDurations).toBeUndefined();
  });

  it('defaults the clip length when none is given', () => {
    expect(grokVideoJobParams(grokOn, {}).duration).toBe(6);
  });

  it("never restates geometry, so a caller's own width/height survives the merge", () => {
    // grok.js prefers width/height-derived aspect over the configured one, so
    // emitting either key here would let the helper clobber the project's.
    const params = grokVideoJobParams(grokOn, { durationSeconds: 6 });
    expect(params).not.toHaveProperty('width');
    expect(params).not.toHaveProperty('height');
    expect({ width: 544, height: 960, ...params }).toMatchObject({ width: 544, height: 960 });
  });

  it('carries the configured aspect ratio only when one is set', () => {
    expect(grokVideoJobParams(grokOn, {})).not.toHaveProperty('aspectRatio');
    const withRatio = { imageGen: { grok: { grokPath: 'grok', aspectRatio: '9:16' } } };
    expect(grokVideoJobParams(withRatio, {}).aspectRatio).toBe('9:16');
  });

  it('never emits local-lane render knobs', () => {
    // Grok has no frames/steps/guidance dials; leaking them would be noise the
    // worker silently ignores and a reader would mistake for an honored setting.
    const params = grokVideoJobParams(grokOn, { durationSeconds: 6 });
    for (const key of ['pythonPath', 'numFrames', 'steps', 'guidanceScale', 'fps', 'modelId']) {
      expect(params).not.toHaveProperty(key);
    }
  });
});

describe('videoBackendJobParams hosted arms', () => {
  const geminiOn = { videoGen: { gemini: { enabled: true } } };

  it('gives a Gemini project pin text and start-frame job params without local knobs', () => {
    const pin = resolveVideoBackendPin(project({ mode: 'gemini', modelId: 'local-model' }), geminiOn);
    expect(pin).toMatchObject({ mode: VIDEO_GEN_MODE.GEMINI });
    const text = videoBackendJobParams(geminiOn, pin, { prompt: 'a lighthouse', mode: 'text', numFrames: 49, fps: 24, modelId: 'local-model' });
    expect(text).toMatchObject({ mode: VIDEO_GEN_MODE.GEMINI, videoMode: 'text', prompt: 'a lighthouse' });
    for (const key of ['numFrames', 'fps', 'modelId']) expect(text).not.toHaveProperty(key);
    expect(videoBackendJobParams(geminiOn, pin, { prompt: 'a lighthouse', sourceImagePath: libraryFrame }))
      .toMatchObject({ mode: VIDEO_GEN_MODE.GEMINI, videoMode: 'image', sourceImagePath: libraryFrame });
  });

  it('resolves an install-wide Gemini default for an unpinned project without throwing', () => {
    const settings = { videoGen: { mode: 'gemini' } };
    const pin = resolveVideoBackendPin(project(null), settings);
    expect(pin.mode).toBe(VIDEO_GEN_MODE.GEMINI);
    expect(videoBackendJobParams(settings, pin, { prompt: 'x', mode: 'text' })).toMatchObject({ mode: VIDEO_GEN_MODE.GEMINI, videoMode: 'text' });
  });

  it('still refuses a mode outside the video alphabet', () => {
    let thrown = null;
    try { videoBackendJobParams({}, { mode: 'not-a-backend' }, { prompt: 'x' }); } catch (err) { thrown = err; }
    expect(thrown?.code).toBe('VIDEO_BACKEND_UNSUPPORTED');
  });

  it.each(VIDEO_GEN_MODES)('builds job params for every pickable mode (%s) from a plain text request', (mode) => {
    expect(() => videoBackendJobParams(geminiOn, { mode }, { prompt: 'x', mode: 'text' })).not.toThrow();
  });
});

// Planner params are model output, and a hosted worker sends the files they name to its
// provider. Only an image this install already holds may cross.
describe('videoBackendJobParams hosted attachments', () => {
  it.each(CLOUD_VIDEO_GEN_MODES)('re-anchors a library start frame for %s, however it was named', (mode) => {
    for (const given of [libraryFrame, 'frame.png', '/data/images/frame.png']) {
      expect(videoBackendJobParams({}, { mode }, { prompt: 'x', sourceImagePath: given }))
        .toMatchObject({ mode, videoMode: 'image', sourceImagePath: libraryFrame });
    }
  });

  it.each(CLOUD_VIDEO_GEN_MODES)('refuses a %s start frame outside the image library', (mode) => {
    for (const given of [outsideFile, stagedUpload, join(PATHS.images, '..', 'private-notes.png'), { path: libraryFrame }]) {
      const err = refusal(() => videoBackendJobParams({}, { mode }, { prompt: 'x', sourceImagePath: given }));
      expect(err?.code).toBe('VIDEO_BACKEND_INPUT_UNSUPPORTED');
      expect(err.message).toContain('outside the image library');
    }
  });

  it.each([
    'castReferences', 'guidanceImagePath', 'sourceVideoPath', 'runwayVideoPath',
    'runwayCharacterVideoPath', 'uploadedTempPath', 'uploadedTempPaths',
  ])('refuses a planner-authored %s on every hosted pin, even one naming a library file', (key) => {
    const value = key === 'castReferences' ? [{ path: libraryFrame, label: 'Ada' }] : key.endsWith('s') ? [libraryFrame] : libraryFrame;
    for (const mode of CLOUD_VIDEO_GEN_MODES) {
      const err = refusal(() => videoBackendJobParams({}, { mode }, { prompt: 'x', [key]: value }));
      expect(err?.code).toBe('VIDEO_BACKEND_INPUT_UNSUPPORTED');
      expect(err.message).toContain(key);
    }
  });

  it('prefers the explicit path over the filename on hosted pins', () => {
    const result = videoBackendJobParams({}, { mode: VIDEO_GEN_MODE.GEMINI }, {
      sourceImagePath: 'frame.png', sourceImageFile: 'missing.png',
    });
    expect(result).toMatchObject({ videoMode: 'image', sourceImagePath: libraryFrame });
    expect(result).not.toHaveProperty('sourceImageFile');
  });

  it('leaves a local pin alone: the local runner validates its own inputs and sends nothing out', () => {
    expect(videoBackendJobParams({}, { mode: VIDEO_GEN_MODE.LOCAL }, { prompt: 'x', sourceImagePath: outsideFile, sourceImageFile: 'frame.png' }))
      .toEqual({ prompt: 'x', sourceImagePath: outsideFile, sourceImageFile: 'frame.png' });
  });
});

// fal.ai takes none of the local-only controls below. Each one is refused by name, where the
// caller can see it, instead of being dropped and rendered as something the user did not ask for.
describe('videoBackendJobParams fal limits', () => {
  it.each([
    ['per-stage user LoRA strengths', { a2vLoraStageStrengths: [0.5, 1] }],
    ['mode fflf', { mode: 'fflf' }],
    ['chained chunks', { chunks: 3 }],
    ['inspire reference mode', { i2vReferenceMode: 'inspire' }],
    ['Reactor clip continuation', { continueFromClipId: 'clip-1' }],
  ])('refuses %s with VIDEO_BACKEND_INPUT_UNSUPPORTED', (phrase, input) => {
    const err = refusal(() => videoBackendJobParams({}, { mode: VIDEO_GEN_MODE.FAL }, { prompt: 'x', ...input }));
    expect(err?.code).toBe('VIDEO_BACKEND_INPUT_UNSUPPORTED');
    expect(err.message).toContain(phrase);
  });
});

// Gemini's composer has two canvases and no negative-prompt field. A request for anything
// else is refused here, where the caller can see it, instead of being changed by the worker.
describe('videoBackendJobParams Gemini limits', () => {
  const gemini = { mode: VIDEO_GEN_MODE.GEMINI };

  it('refuses a negative prompt and takes an empty one', () => {
    const err = refusal(() => videoBackendJobParams({}, gemini, { prompt: 'a lighthouse', negativePrompt: 'fog, crowds' }));
    expect(err?.code).toBe('VIDEO_BACKEND_INPUT_UNSUPPORTED');
    expect(err.message).toContain('a negative prompt');
    for (const negativePrompt of ['', '   ', null, undefined]) {
      expect(videoBackendJobParams({}, gemini, { prompt: 'a lighthouse', negativePrompt }))
        .toMatchObject({ mode: VIDEO_GEN_MODE.GEMINI, prompt: 'a lighthouse' });
    }
  });

  it.each([
    { width: 512, height: 512 },
    { width: 1024, height: 768 },
    { aspectRatio: '1:1' },
    { aspectRatio: '1:1', width: 768, height: 432 },
  ])('refuses the canvas %j it would otherwise render as landscape', (canvas) => {
    const err = refusal(() => videoBackendJobParams({}, gemini, { prompt: 'x', ...canvas }));
    expect(err?.code).toBe('VIDEO_BACKEND_INPUT_UNSUPPORTED');
    expect(err.message).toContain('16:9 or 9:16 only');
  });

  it.each([
    { width: 768, height: 432 },
    { width: 432, height: 768 },
    { aspectRatio: '9:16' },
    {},
  ])('renders the canvas %j', (canvas) => {
    expect(videoBackendJobParams({}, gemini, { prompt: 'x', ...canvas })).toMatchObject({ mode: VIDEO_GEN_MODE.GEMINI, ...canvas });
  });

  it('leaves both inputs to the backends that take them', () => {
    const falOn = { videoGen: { fal: { apiKey: 'key_test' } } };
    expect(videoBackendJobParams(falOn, { mode: VIDEO_GEN_MODE.FAL }, { prompt: 'x', negativePrompt: 'fog', width: 512, height: 512 }))
      .toMatchObject({ mode: VIDEO_GEN_MODE.FAL, negativePrompt: 'fog', width: 512, height: 512 });
  });
});
