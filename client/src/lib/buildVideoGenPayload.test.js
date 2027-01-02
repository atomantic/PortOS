// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildVideoGenPayload } from './buildVideoGenPayload.js';

// #6499 — block streaming is a request-only field sent to the LOCAL backend,
// and only when it is both a real choice (the current model actually runs on
// an LTX-2/2.5 MLX runtime) and a non-default one ('auto' — the bridge's own
// default). Every other field the local payload needs is filled with the
// minimal values that keep the shared prompt/mode helpers from throwing.
const baseArgs = (overrides = {}) => ({
  hostedLane: null, remoteSubmissionFields: null,
  prompt: 'a fox running through a forest',
  negativePrompt: '',
  width: 768, height: 512, mode: 'text',
  numFrames: 121, fps: 24, steps: '', guidanceScale: '', seed: '', batchSize: 1,
  models: [],
  tiling: 'auto', textEncoderId: '', speedProfileId: '',
  disableAudio: false, noMusic: false, imageStrength: '', i2vReferenceMode: 'anchor',
  keyframesActive: false, keyframes: [], loraFamily: null, selectedLoras: [],
  icModeActive: false, icImageKind: false, icReferenceImageFiles: [], icStrength: 1, icSkipStage2: false,
  chainingActive: false, chunks: 1, chunkPrompts: [], contextFrames: 0,
  ...overrides,
});

// The form's picks for one hosted provider (useVideoGenBackendCaps' `hostedClips`).
const picks = (backend, clip) => ({ hostedClips: { [backend]: clip } });

it.each(['minimax-h3-lightx2v', 'minimax-h3-mlx-lightx2v'])('submits the %s profile without stale sampler overrides and preserves incompatible selections for visible refusal', (type) => {
  const model = { id: 'h3', runtime: type === 'minimax-h3-mlx-lightx2v' ? 'minimax_h3' : 'minimax_h3_cuda', speedProfiles: [
    { id: 'h3-speed', type, modes: ['text', 'image'] },
  ] };
  for (const mode of ['text', 'fflf']) {
    const result = buildVideoGenPayload(baseArgs({ modelId: model.id, currentModel: model,
      mode, speedProfileId: 'h3-speed', steps: '8', guidanceScale: '3' }));
    expect(result).toMatchObject({ speedProfileId: 'h3-speed', steps: '', guidanceScale: '' });
  }
});

describe('buildVideoGenPayload — block streaming request (#6499)', () => {
  it('sends a non-default mode when the current model runs an LTX-2/2.5 MLX runtime', () => {
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'ltx25' },
      streamingMode: 'stream',
    }));
    expect(payload.backend).toBe('local');
    expect(payload.streamingMode).toBe('stream');
  });

  it('omits the field for the default (auto) mode, even on an LTX-2/2.5 model', () => {
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'ltx2' },
      streamingMode: 'auto',
    }));
    expect(payload.streamingMode).toBeUndefined();
  });

  it('omits the field entirely when the current model does not run an LTX-2/2.5 MLX runtime', () => {
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'mlx_video' },
      streamingMode: 'stream',
    }));
    expect(payload.streamingMode).toBeUndefined();
  });

  it('omits the field when no model is selected yet', () => {
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: null,
      streamingMode: 'stream',
    }));
    expect(payload.streamingMode).toBeUndefined();
  });
});

describe('buildVideoGenPayload — fal options (#9232)', () => {
  it('carries selected resolution and provider audio only to the fal backend', () => {
    const options = picks('fal', { resolution: '4k', generateAudio: true });
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...options })))
      .toMatchObject({ backend: 'fal', falResolution: '4k', falGenerateAudio: true });
    const local = buildVideoGenPayload(baseArgs(options));
    expect(local).not.toHaveProperty('falResolution');
    expect(local).not.toHaveProperty('falGenerateAudio');
  });

  it('omits unset options so the server keeps its resolution and silent defaults', () => {
    const payload = buildVideoGenPayload(baseArgs({
      hostedLane: 'fal', ...picks('fal', { resolution: '', generateAudio: false }),
    }));
    expect(payload).not.toHaveProperty('falResolution');
    expect(payload).not.toHaveProperty('falGenerateAudio');
  });
});

describe('buildVideoGenPayload — lane dispatch', () => {
  it('routes each hosted lane to its own payload and null to the local one', () => {
    for (const lane of ['grok', 'fal', 'reactor', 'runway']) {
      expect(buildVideoGenPayload(baseArgs({ hostedLane: lane }))).toMatchObject({ backend: lane });
    }
    expect(buildVideoGenPayload(baseArgs({ hostedLane: null }))).toMatchObject({ backend: 'local' });
  });
});

describe('buildVideoGenPayload — hosted image-mode source', () => {
  const source = { sourceImageFile: 'frame.png', sourceImageUpload: 'data:image/png;base64,AAA' };
  const lanes = ['grok', 'fal', 'reactor', 'runway', 'gemini', 'higgsfield', 'google'];

  for (const backend of lanes) {
    const flag = { hostedLane: backend };
    it(`${backend}: image mode copies the source, text mode sends empty strings`, () => {
      expect(buildVideoGenPayload(baseArgs({ ...flag, ...source, mode: 'image' })))
        .toMatchObject({ backend, mode: 'image', sourceImageFile: 'frame.png', sourceImage: 'data:image/png;base64,AAA' });
      expect(buildVideoGenPayload(baseArgs({ ...flag, ...source, mode: 'text' })))
        .toMatchObject({ backend, mode: 'text', sourceImageFile: '', sourceImage: '' });
      // Any non-image mode collapses to text on hosted lanes.
      expect(buildVideoGenPayload(baseArgs({ ...flag, ...source, mode: 'a2v' })))
        .toMatchObject({ mode: 'text', sourceImageFile: '', sourceImage: '' });
    });

    it(`${backend}: image mode with no source sends empty strings`, () => {
      expect(buildVideoGenPayload(baseArgs({ ...flag, mode: 'image' })))
        .toMatchObject({ mode: 'image', sourceImageFile: '', sourceImage: '' });
    });
  }

  it('sends fal negative prompts only for catalogued fold and native models', () => {
    const args = { negativePrompt: 'blurry' };
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...picks('fal', { modelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video' }), ...args })))
      .toMatchObject({ negativePrompt: 'blurry' });
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...picks('fal', { modelId: 'fal-ai/kling-video/v3/pro/image-to-video' }), ...args })))
      .toMatchObject({ negativePrompt: 'blurry' });
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...picks('fal', { modelId: 'minimax/h3-max/lip-sync/image-to-video' }), ...args })))
      .not.toHaveProperty('negativePrompt');
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'reactor', ...args }))).not.toHaveProperty('negativePrompt');
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'grok', ...args }))).toHaveProperty('negativePrompt');
  });

  it('fal omits an unset model id', () => {
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...picks('fal', { modelId: '' }) })).falModelId).toBeUndefined();
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...picks('fal', { modelId: 'm1' }) })).falModelId).toBe('m1');
  });
});

describe('buildVideoGenPayload — reactor fields', () => {
  const reactor = (o) => buildVideoGenPayload(baseArgs({ hostedLane: 'reactor', ...o }));

  it('sends a seed of 0 and omits an unset seed', () => {
    expect(reactor({ reactorSeed: 0 }).reactorSeed).toBe(0);
    expect(reactor({ reactorSeed: 42 }).reactorSeed).toBe(42);
    expect(reactor({ reactorSeed: '' }).reactorSeed).toBeUndefined();
    expect(reactor({ reactorSeed: null }).reactorSeed).toBeUndefined();
    expect(reactor({ reactorSeed: undefined }).reactorSeed).toBeUndefined();
  });

  it('drops the continuation clip id in image mode and omits empty seconds/aspect', () => {
    expect(reactor({ reactorClipId: 'c1', mode: 'text' }).reactorClipId).toBe('c1');
    expect(reactor({ reactorClipId: 'c1', mode: 'image' }).reactorClipId).toBeUndefined();
    expect(reactor({ reactorClipId: '' }).reactorClipId).toBeUndefined();
    const p = reactor({ reactorSeconds: 0, reactorAspect: '' });
    expect(p.reactorSeconds).toBeUndefined();
    expect(p.reactorAspect).toBeUndefined();
    expect(p).not.toHaveProperty('width');
    expect(reactor({ reactorSeconds: 5, reactorAspect: '9:16' })).toMatchObject({ reactorSeconds: 5, reactorAspect: '9:16' });
  });
});

describe('buildVideoGenPayload — remote lane', () => {
  it('spreads remote fields over a text-mode local payload', () => {
    const p = buildVideoGenPayload(baseArgs({
      remoteSubmissionFields: { modelId: 'remote-1', remoteInstanceId: 'peer' },
      steps: 0, guidanceScale: 0, seed: 0,
    }));
    expect(p).toMatchObject({
      backend: 'local', mode: 'text', modelId: 'remote-1', remoteInstanceId: 'peer',
      steps: '', guidanceScale: '', seed: 0, numFrames: 121, fps: 24,
    });
    expect(p).not.toHaveProperty('tiling');
  });
});

describe('buildVideoGenPayload — local frame sources', () => {
  const ltx = { runtime: 'ltx2' };
  const other = { runtime: 'mlx_video' };
  const src = { sourceImageFile: 'a.png', sourceImageUpload: 'up', lastImageFile: 'z.png', lastImageUpload: 'zup', extendFromVideoId: 'v1', audioFile: 'a.wav' };
  const local = (o) => buildVideoGenPayload(baseArgs({ currentModel: other, ...src, ...o }));

  it('attaches the start frame for image mode', () => {
    expect(local({ mode: 'image' })).toMatchObject({ sourceImageFile: 'a.png', sourceImage: 'up', lastImageFile: '', lastImage: '', extendFromVideoId: '', audioFile: '' });
  });

  it('attaches the start frame and audio for a2v', () => {
    expect(local({ mode: 'a2v' })).toMatchObject({ sourceImageFile: 'a.png', sourceImage: 'up', audioFile: 'a.wav', extendFromVideoId: '' });
  });

  it('sends the LTX 2.5 reference images alongside an optional opening frame', () => {
    expect(local({ currentModel: { runtime: 'ltx25' }, mode: 'ic-ingredients-25',
      icModeActive: true, icImageKind: true, icReferenceImageFiles: ['ada.png'] }))
      .toMatchObject({ sourceImageFile: 'a.png', sourceImage: 'up',
        icReferenceImageFiles: ['ada.png'], lastImageFile: '', audioFile: '' });
  });

  it('attaches both frames for legacy first-last-frame, not when keyframes are active', () => {
    expect(local({ mode: 'fflf', keyframesActive: false }))
      .toMatchObject({ sourceImageFile: 'a.png', sourceImage: 'up', lastImageFile: 'z.png', lastImage: 'zup' });
    expect(local({ mode: 'fflf', keyframesActive: true, keyframes: [{ a: 1 }] }))
      .toMatchObject({ sourceImageFile: '', sourceImage: '', lastImageFile: '', lastImage: '', keyframes: '[{"a":1}]' });
  });

  it('extend on a non-LTX-2 runtime attaches the file only (no upload, no video id)', () => {
    expect(local({ mode: 'extend' })).toMatchObject({ sourceImageFile: 'a.png', sourceImage: '', extendFromVideoId: '' });
  });

  it('extend on LTX-2 uses extendFromVideoId and no start frame', () => {
    expect(local({ mode: 'extend', currentModel: ltx })).toMatchObject({ sourceImageFile: '', sourceImage: '', extendFromVideoId: 'v1' });
  });

  it('text mode sends empty strings for every frame/audio/extend field', () => {
    expect(local({ mode: 'text' })).toMatchObject({
      sourceImageFile: '', sourceImage: '', lastImageFile: '', lastImage: '', extendFromVideoId: '', audioFile: '', keyframes: '',
    });
  });

  it('missing sources fall back to empty strings', () => {
    expect(buildVideoGenPayload(baseArgs({ currentModel: other, mode: 'fflf' })))
      .toMatchObject({ sourceImageFile: '', sourceImage: '', lastImageFile: '', lastImage: '' });
  });
});

describe('buildVideoGenPayload — local IC-LoRA, chunks and misc', () => {
  const local = (o) => buildVideoGenPayload(baseArgs({ currentModel: { runtime: 'ltx2' }, ...o }));

  it('inactive IC mode sends empty reference fields', () => {
    expect(local({ icReferenceFile: 'r.mp4', icReferenceVideoId: 'v' })).toMatchObject({
      icReference: '', icReferenceVideoIds: '', icStrength: '', icSkipStage2: '',
    });
    expect(local({})).toHaveProperty('icReferenceImageFiles', undefined);
  });

  it('video reference: file wins over video id; video id used when no file', () => {
    expect(local({ icModeActive: true, icReferenceFile: 'r.mp4', icReferenceVideoId: 'v', icStrength: 0.5, icSkipStage2: true }))
      .toMatchObject({ icReference: 'r.mp4', icReferenceVideoIds: '', icStrength: 0.5, icSkipStage2: 'true' });
    expect(local({ icModeActive: true, icReferenceVideoId: 'v' }))
      .toMatchObject({ icReference: '', icReferenceVideoIds: 'v', icSkipStage2: '' });
    expect(local({ icModeActive: true }).icReferenceImageFiles).toBeUndefined();
  });

  it('image reference kind sends filtered image files and no video fields', () => {
    expect(local({
      icModeActive: true, icImageKind: true, icReferenceFile: 'r.mp4', icReferenceVideoId: 'v',
      icReferenceImageFiles: ['a.png', '', 'b.png'],
    })).toMatchObject({ icReference: '', icReferenceVideoIds: '', icReferenceImageFiles: ['a.png', 'b.png'] });
  });

  it('inactive chunking sends empty strings; active chunking slices live beats', () => {
    expect(local({ chunkPrompts: ['x'], chunks: 2, contextFrames: 9 }))
      .toMatchObject({ chunks: '', chunkPrompts: '', contextFrames: '' });
    const p = local({ chainingActive: true, chunks: 2, chunkPrompts: ['one', 'two', 'stale'], contextFrames: 11 });
    expect(p).toMatchObject({ chunks: 2, contextFrames: '11', continuityStrategy: 'window' });
    expect(JSON.parse(p.chunkPrompts)).toEqual(['one', 'two']);
    expect(local({ chainingActive: true, chunks: 2, chunkPrompts: ['', '  '] }).chunkPrompts).toBe('');
  });

  it('submits the inspected fixed history count and explicit last-frame opt-out', () => {
    const verified = { runtime: 'minimax_h3', continuationCapability: { temporalContext: true, historyFrames: 17 } };
    expect(local({ currentModel: verified, chainingActive: true, chunks: 2, contextFrames: 22 }))
      .toMatchObject({ continuityStrategy: 'window', contextFrames: '17' });
    expect(local({ currentModel: verified, chainingActive: true, chunks: 2, contextFrames: 0 }))
      .toMatchObject({ continuityStrategy: 'frame', contextFrames: '0' });
    expect(local({ currentModel: { ...verified, continuationCapability: { temporalContext: false, historyFrames: 17 } }, chainingActive: true, chunks: 2, contextFrames: 17 }))
      .toMatchObject({ continuityStrategy: 'frame', contextFrames: '0' });
  });

  it('batch size, loras, display sleep and negative prompt follow model support', () => {
    expect(local({ currentModel: { runtime: 'ltx2', supportsWarmBatch: true }, batchSize: 3 }).batchSize).toBe(3);
    expect(local({ currentModel: { runtime: 'ltx2', supportsWarmBatch: true }, batchSize: 3, chainingActive: true })).not.toHaveProperty('batchSize');
    expect(local({ batchSize: 3 })).not.toHaveProperty('batchSize');
    const loras = local({ loraFamily: 'ltx', selectedLoras: [{ filename: 'f.safetensors', scale: 0.8 }] });
    expect(loras.loraFilenames).toEqual(['f.safetensors']);
    expect(loras.loraScales).toEqual([0.8]);
    expect(local({ loraFamily: 'ltx', selectedLoras: [] }).loraFilenames).toBeUndefined();
    expect(local({ currentModel: { runtime: 'ltx2', sleepsDisplayDuringRender: true }, displaySleepEnabled: true }).displaySleep).toBe('true');
    expect(local({ currentModel: { runtime: 'ltx2', sleepsDisplayDuringRender: true }, displaySleepEnabled: false }).displaySleep).toBe('false');
    expect(local({})).not.toHaveProperty('displaySleep');
    expect(local({ currentModel: { runtime: 'ltx2', supportsNegativePrompt: false }, negativePrompt: 'x' }).negativePrompt).toBe('');
    expect(local({ currentModel: { runtime: 'ltx2', supportsTiling: false }, tiling: 'on' }).tiling).toBe('auto');
    expect(local({ tiling: 'on' }).tiling).toBe('on');
  });

  it('steps, guidance and seed keep 0 seed but blank 0 steps/guidance', () => {
    expect(local({ steps: 0, guidanceScale: 0, seed: 0 })).toMatchObject({ steps: '', guidanceScale: '', seed: 0 });
    expect(local({ steps: 8, guidanceScale: 3, seed: null })).toMatchObject({ steps: 8, guidanceScale: 3, seed: '' });
  });
});

describe('buildVideoGenPayload — prompt additions (#11317)', () => {
  const preset = { label: 'Film noir', prompt: 'cinematic noir', negativePrompt: '' };

  it('sends the picked reference images on a Runway image render only', () => {
    const args = { hostedLane: 'runway', ...picks('runway', { modelId: 'seedance2_5' }), sourceImageFile: 'start.png', referenceImageFiles: ['one.png', ''] };
    expect(buildVideoGenPayload(baseArgs({ ...args, mode: 'image' })).referenceImageFiles).toEqual(['one.png']);
    expect(buildVideoGenPayload(baseArgs({ ...args, mode: 'text' }))).not.toHaveProperty('referenceImageFiles');
  });

  it('sends a Runway model only the references its limit leaves beside the start frame', () => {
    const seven = Array.from({ length: 7 }, (_, i) => `ref-${i}.png`);
    const send = (modelId) => buildVideoGenPayload(baseArgs({
      hostedLane: 'runway', ...picks('runway', { modelId }), mode: 'image', sourceImageFile: 'start.png', referenceImageFiles: seven,
    }));
    expect(send('gen4.5')).not.toHaveProperty('referenceImageFiles');
    expect(send('klingO3_pro').referenceImageFiles).toEqual(seven.slice(0, 6));
    // The same list goes out whole again on a model with room for it.
    expect(send('seedance2_5').referenceImageFiles).toEqual(seven);
  });

  it('sends supporting reference images on Gemini and Grok image renders only, capped at 7', () => {
    const many = Array.from({ length: 10 }, (_, i) => `char-${i}.png`);
    for (const hostedLane of ['gemini', 'grok']) {
      const base = { hostedLane, sourceImageFile: 'start.png', referenceImageFiles: ['chars.png', ''] };
      expect(buildVideoGenPayload(baseArgs({ ...base, mode: 'image' })).referenceImageFiles).toEqual(['chars.png']);
      expect(buildVideoGenPayload(baseArgs({ ...base, mode: 'text' }))).not.toHaveProperty('referenceImageFiles');
      expect(buildVideoGenPayload(baseArgs({ hostedLane, mode: 'image', sourceImageFile: 'start.png', referenceImageFiles: many })).referenceImageFiles).toHaveLength(7);
    }
  });

  it('sends fal reference images only for a reference model, leaving one slot for a start frame', () => {
    const files = Array.from({ length: 31 }, (_, i) => `r${i}.png`);
    const args = { hostedLane: 'fal', mode: 'text', referenceImageFiles: ['one.png', ''] };
    const ref = 'bytedance/seedance-2.5/reference-to-video';
    expect(buildVideoGenPayload(baseArgs({ ...args, ...picks('fal', { modelId: ref }) })).referenceImageFiles).toEqual(['one.png']);
    expect(buildVideoGenPayload(baseArgs({ ...args, ...picks('fal', { modelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video' }) }))).not.toHaveProperty('referenceImageFiles');
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...picks('fal', { modelId: ref }), mode: 'text', referenceImageFiles: files })).referenceImageFiles).toHaveLength(30);
    expect(buildVideoGenPayload(baseArgs({ hostedLane: 'fal', ...picks('fal', { modelId: ref }), mode: 'image', sourceImageFile: 's.png', referenceImageFiles: files })).referenceImageFiles).toHaveLength(29);
  });

  it('sends Higgsfield reference images only in Text mode on a family with a reference route', () => {
    const args = { hostedLane: 'higgsfield', mode: 'text', referenceImageFiles: ['one.png', ''] };
    expect(buildVideoGenPayload(baseArgs({ ...args, ...picks('higgsfield', { modelId: 'bytedance/seedance-2.5' }) })).referenceImageFiles).toEqual(['one.png']);
    expect(buildVideoGenPayload(baseArgs({ ...args, ...picks('higgsfield', { modelId: 'kling-video/v3.0/pro' }) }))).not.toHaveProperty('referenceImageFiles');
    expect(buildVideoGenPayload(baseArgs({ ...args, mode: 'image', sourceImageFile: 'start.png' }))).not.toHaveProperty('referenceImageFiles');
  });

  it('sends Google Veo fields, and reference images only in Text mode on a model that takes them', () => {
    const args = { hostedLane: 'google', mode: 'text', referenceImageFiles: ['one.png', ''] };
    const payload = buildVideoGenPayload(baseArgs({ ...args, ...picks('google', { modelId: 'veo-3.1-generate-001', duration: '8', generateAudio: true }) }));
    expect(payload).toMatchObject({ backend: 'google', googleModelId: 'veo-3.1-generate-001', googleDuration: 8, googleGenerateAudio: true, referenceImageFiles: ['one.png'] });
    expect(buildVideoGenPayload(baseArgs({ ...args, ...picks('google', { modelId: 'veo-3.0-generate-001' }) }))).not.toHaveProperty('referenceImageFiles');
    expect(buildVideoGenPayload(baseArgs({ ...args, mode: 'image', sourceImageFile: 'start.png' }))).not.toHaveProperty('referenceImageFiles');
  });

  it('drops carried style metadata when switching to Runway character performance', () => {
    const payload = buildVideoGenPayload(baseArgs({
      hostedLane: 'runway', mode: 'character-performance', ...picks('runway', { modelId: 'act_two' }),
      stylePreset: preset, negativePrompt: 'blur', noMusic: true,
    }));
    expect(payload).toMatchObject({ prompt: '', negativePrompt: '' });
    expect(payload).not.toHaveProperty('promptAdditions');
  });

  it('lists the style preset, then the No music line the local lane appends', () => {
    const payload = buildVideoGenPayload(baseArgs({ currentModel: {}, stylePreset: preset, noMusic: true }));
    expect(payload.prompt).toBe('cinematic noir. a fox running through a forest\n\nno music, no soundtrack');
    expect(payload.promptAdditions).toEqual([
      { id: 'style-1', label: 'Style preset: Film noir', text: 'cinematic noir' },
      { id: 'no-music', label: 'No music', text: 'no music, no soundtrack' },
    ]);
  });

  it('sends no No music chip on a hosted lane, which never appends it', () => {
    const payload = buildVideoGenPayload(baseArgs({ hostedLane: 'fal', currentModel: {}, stylePreset: preset, noMusic: true }));
    expect(payload.promptAdditions).toEqual([{ id: 'style-1', label: 'Style preset: Film noir', text: 'cinematic noir' }]);
  });
});

describe('buildVideoGenPayload — extra reference images', () => {
  it('sends the filled gallery picks, clipped to the model ceiling minus the input image', () => {
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'fastvideo', maxReferenceImages: 3 },
      referenceImageFiles: ['a.png', '', 'b.png', 'c.png'],
    }));
    expect(payload.referenceImageFiles).toEqual(['a.png', 'b.png']);
  });

  it('sends clips as ids and voices as indexed upload slots, clipped to the model ceilings', () => {
    const voices = [new File(['a'], 'a.wav'), new File(['b'], 'b.wav'), new File(['c'], 'c.wav')];
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'fastvideo', maxReferenceImages: 2, maxReferenceVideos: 1, maxReferenceAudios: 2 },
      referenceVideoIds: ['', 'clip-1', 'clip-2'],
      referenceAudioFiles: voices,
    }));
    expect(payload.referenceVideoIds).toEqual(['clip-1']);
    expect(payload.referenceAudio0).toBe(voices[0]);
    expect(payload.referenceAudio1).toBe(voices[1]);
    expect(payload.referenceAudio2).toBeUndefined();
  });

  it('never carries a stale list to a model that takes none', () => {
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'fastvideo' },
      referenceImageFiles: ['a.png'],
    }));
    expect(payload.referenceImageFiles).toBeUndefined();
  });

  it('routes local LTX-2.5 Image mode with supporting reference images through ic-ingredients-25 while keeping the opening frame', () => {
    const payload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'ltx25' },
      mode: 'image',
      sourceImageFile: 'start.png',
      referenceImageFiles: ['hero.png', '', 'sidekick.png'],
      i2vReferenceMode: 'inspire',
      chainingActive: true,
      chunks: 2,
    }));
    expect(payload.mode).toBe('ic-ingredients-25');
    expect(payload.sourceImageFile).toBe('start.png');
    expect(payload.icReferenceImageFiles).toEqual(['hero.png', 'sidekick.png']);
    expect(payload.referenceImageFiles).toBeUndefined();
    expect(payload.i2vReferenceMode).toBe('');
    expect(payload.chunks).toBe('');

    const plain = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'ltx25' },
      mode: 'image',
      sourceImageFile: 'start.png',
      referenceImageFiles: [],
    }));
    expect(plain.mode).toBe('image');
    expect(plain.icReferenceImageFiles).toBeUndefined();
  });

  it('splits one-off uploaded reference Files into referenceImageUpload0..N across local LTX-2.5, Gemini, and Grok', () => {
    const uploadA = new File(['a'], 'party.png', { type: 'image/png' });
    const uploadB = new File(['b'], 'villain.png', { type: 'image/png' });

    const ltxOnlyUpload = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'ltx25' },
      mode: 'image',
      sourceImageFile: 'start.png',
      referenceImageFiles: [uploadA, uploadB],
    }));
    expect(ltxOnlyUpload.mode).toBe('ic-ingredients-25');
    expect(ltxOnlyUpload.icReferenceImageFiles).toBeUndefined();
    expect(ltxOnlyUpload.referenceImageUpload0).toBe(uploadA);
    expect(ltxOnlyUpload.referenceImageUpload1).toBe(uploadB);

    const ltxMixed = buildVideoGenPayload(baseArgs({
      currentModel: { runtime: 'ltx25' },
      mode: 'image',
      sourceImageFile: 'start.png',
      referenceImageFiles: ['gallery.png', uploadA],
    }));
    expect(ltxMixed.icReferenceImageFiles).toEqual(['gallery.png']);
    expect(ltxMixed.referenceImageUpload0).toBe(uploadA);

    for (const hostedLane of ['gemini', 'grok']) {
      const hosted = buildVideoGenPayload(baseArgs({
        hostedLane,
        mode: 'image',
        sourceImageFile: 'start.png',
        referenceImageFiles: ['gallery.png', uploadA],
      }));
      expect(hosted.referenceImageFiles).toEqual(['gallery.png']);
      expect(hosted.referenceImageUpload0).toBe(uploadA);
    }
  });
});


it('preserves explicit stage strengths through backend/model changes for visible server refusal and leaves defaults absent', () => {
  for (const lane of [null, 'grok', 'fal', 'reactor', 'runway']) {
    const payload = buildVideoGenPayload(baseArgs({ hostedLane: lane, a2vLoraStageStrengths: [0, 1] }));
    expect(payload.a2vLoraStageStrengths).toBe('[0,1]');
  }
  expect(buildVideoGenPayload(baseArgs({ a2vLoraStageStrengths: [1, 1] })))
    .not.toHaveProperty('a2vLoraStageStrengths');
});

it('submits Diffusion only for an eligible local LTX 2.5 render', () => {
  const state = { currentModel: { runtime: 'ltx25' }, ltxVideoDecoder: 'diffusion', mode: 'image' };
  expect(buildVideoGenPayload(baseArgs(state)).ltxVideoDecoder).toBe('diffusion');
  for (const override of [{ mode: 'a2v' }, { chainingActive: true }, { currentModel: { runtime: 'ltx2' } },
    { ltxVideoDecoder: 'conv' }, { hostedLane: 'fal' }]) {
    expect(buildVideoGenPayload(baseArgs({ ...state, ...override })).ltxVideoDecoder).toBeUndefined();
  }
});

// #21620: the four hosted providers' clip fields now come from one table. Each
// body is the one the form built before that change, for the same picks.
describe('buildVideoGenPayload — hosted clip fields keep their wire shape (#21620)', () => {
  const start = { prompt: 'a fox', negativePrompt: 'blur', mode: 'image', sourceImageFile: 'start.png' };
  const shared = { width: 768, height: 512, mode: 'image', sourceImageFile: 'start.png', sourceImage: '' };
  it.each([
    ['fal', { modelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', duration: '6', resolution: '768P', generateAudio: true },
      { backend: 'fal', prompt: 'a fox', negativePrompt: 'blur', falDuration: '6', falModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video', falResolution: '768P', falGenerateAudio: true, ...shared }],
    ['fal', { modelId: '', duration: '', resolution: '', generateAudio: false },
      { backend: 'fal', prompt: 'a fox', falDuration: '', ...shared }],
    ['runway', { modelId: 'gen4_turbo', duration: '10', resolution: '720p' },
      { backend: 'runway', prompt: 'a fox', negativePrompt: 'blur', runwayModelId: 'gen4_turbo', runwayDuration: 10, runwayResolution: '720p', ...shared }],
    ['runway', { modelId: '', duration: '', resolution: '' },
      { backend: 'runway', prompt: 'a fox', negativePrompt: 'blur', ...shared }],
    ['higgsfield', { modelId: 'kling-video/v4.0', duration: '10', resolution: '1080p', generateAudio: true },
      { backend: 'higgsfield', prompt: 'a fox', negativePrompt: 'blur', higgsfieldModelId: 'kling-video/v4.0', higgsfieldDuration: 10, higgsfieldResolution: '1080p', higgsfieldGenerateAudio: true, ...shared }],
    ['higgsfield', { modelId: '', duration: '', resolution: '', generateAudio: false },
      { backend: 'higgsfield', prompt: 'a fox', negativePrompt: 'blur', ...shared }],
    ['google', { modelId: 'veo-3.1-generate-001', duration: '8', resolution: '1080p', generateAudio: true },
      { backend: 'google', prompt: 'a fox', negativePrompt: 'blur', googleModelId: 'veo-3.1-generate-001', googleDuration: 8, googleResolution: '1080p', googleGenerateAudio: true, ...shared }],
    ['google', { modelId: '', duration: '', resolution: '', generateAudio: false },
      { backend: 'google', prompt: 'a fox', negativePrompt: 'blur', ...shared }],
  ])('%s %o', (backend, clip, body) => {
    expect(buildVideoGenPayload(baseArgs({ ...start, hostedLane: backend, ...picks(backend, clip) }))).toEqual(body);
  });
});

describe('buildVideoGenPayload — Look and Motion cues (#25115)', () => {
  const look = { id: 'soft-daylight', text: 'Soft daylight with natural surface texture' };
  const motion = { id: 'planted-observer', text: 'The camera holds its position' };
  const cues = { look, motion, lookWithImage: false };

  it('sends both cues for a 16:9 text job, after a legacy Cinematic preset, with labeled chips', () => {
    const cinematic = { id: 'cinematic', label: 'Cinematic', prompt: 'cinematic film still' };
    const payload = buildVideoGenPayload(baseArgs({ currentModel: {}, width: 1280, height: 720, stylePreset: cinematic, videoCues: cues }));
    expect(payload.prompt).toBe(`cinematic film still. ${look.text}. ${motion.text}. a fox running through a forest`);
    expect(payload.promptAdditions).toEqual([
      { id: 'style-1', label: 'Style preset: Cinematic', text: 'cinematic film still' },
      { id: 'style-2', label: 'Look: Restrained daylight', text: look.text },
      { id: 'style-3', label: 'Motion: Planted observer', text: motion.text },
    ]);
    expect(payload.prompt).not.toMatch(/anamorphic|letterbox|2\.39|grain|audio/i);
  });

  it('sends motion only for a still-driven job and leaves supplied framing and palette alone', () => {
    const payload = buildVideoGenPayload(baseArgs({ currentModel: {}, mode: 'image', sourceImageFile: 'start.png', videoCues: cues }));
    expect(payload.prompt).toBe(`${motion.text}. a fox running through a forest`);
    expect(payload.promptAdditions).toEqual([{ id: 'style-1', label: 'Motion: Planted observer', text: motion.text }]);
  });

  it('sends the look with a starting image only after the explicit override', () => {
    const payload = buildVideoGenPayload(baseArgs({ currentModel: {}, mode: 'image', sourceImageFile: 'start.png', videoCues: { ...cues, lookWithImage: true } }));
    expect(payload.prompt).toBe(`${look.text}. ${motion.text}. a fox running through a forest`);
  });

  it('applies the same wording on a hosted lane and to every chunk beat', () => {
    const hosted = buildVideoGenPayload(baseArgs({ hostedLane: 'fal', currentModel: {}, videoCues: cues }));
    expect(hosted.prompt).toBe(`${look.text}. ${motion.text}. a fox running through a forest`);
    const chunked = buildVideoGenPayload(baseArgs({ currentModel: {}, videoCues: cues, chainingActive: true, chunks: 2, chunkPrompts: ['first beat', 'second beat'] }));
    expect(chunked.chunkPrompts ?? chunked.beats ?? JSON.stringify(chunked)).toContain(`${motion.text}. first beat`);
  });

  it('is a no-op without picks or with blank edited text', () => {
    const plain = buildVideoGenPayload(baseArgs({ currentModel: {} }));
    const blank = buildVideoGenPayload(baseArgs({ currentModel: {}, videoCues: { look: { id: 'soft-daylight', text: '  ' }, motion: null } }));
    expect(blank).toEqual(plain);
    expect(plain).not.toHaveProperty('promptAdditions');
  });
});
