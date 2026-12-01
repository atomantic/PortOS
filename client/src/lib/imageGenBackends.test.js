import { describe, it, expect } from 'vitest';
import {
  IMAGE_GEN_MODE,
  I2I_CAPABLE_MODES,
  cloudPromptRequired,
  maxInputImages,
  isI2iCapableMode,
  pickI2iMode,
  referenceSlotsFor,
  supportsReferenceStrength,
  deriveAvailableBackends,
  isLocalImageConfigured,
  imageGenReadiness,
  applyRecordRenderPin,
  renderPinLadder,
  renderTargetPin,
} from './imageGenBackends';
import { localImageInputLimits } from '../../../server/lib/localImageInputRules.js';
import { getShippedMediaRegistry } from '../../../server/lib/mediaModels/catalogDefaults.js';
import { IMAGE_REFERENCE_REQUEST_LIMIT } from '../../../server/lib/referenceLimits.js';

describe('imageGenReadiness', () => {
  it('preserves the three-way local readiness contract and supports older responses', () => {
    expect(imageGenReadiness({ readiness: 'ready', connected: true })).toBe('ready');
    expect(imageGenReadiness({ readiness: 'unknown', connected: false })).toBe('unknown');
    expect(imageGenReadiness({ connected: true })).toBe('ready');
    expect(imageGenReadiness({ connected: false })).toBe('unavailable');
  });
});

describe('I2I_CAPABLE_MODES / isI2iCapableMode', () => {
  it('treats every generation backend as i2i-capable, but not external', () => {
    expect(I2I_CAPABLE_MODES).toEqual([
      IMAGE_GEN_MODE.LOCAL, IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.GROK, IMAGE_GEN_MODE.AGY, IMAGE_GEN_MODE.FAL, IMAGE_GEN_MODE.RUNWAY, IMAGE_GEN_MODE.HIGGSFIELD, IMAGE_GEN_MODE.GOOGLE,
    ]);
    expect(isI2iCapableMode(IMAGE_GEN_MODE.LOCAL)).toBe(true);
    expect(isI2iCapableMode(IMAGE_GEN_MODE.CODEX)).toBe(true);
    expect(isI2iCapableMode(IMAGE_GEN_MODE.GROK)).toBe(true);
    expect(isI2iCapableMode(IMAGE_GEN_MODE.AGY)).toBe(true);
    expect(isI2iCapableMode(IMAGE_GEN_MODE.EXTERNAL)).toBe(false);
    expect(isI2iCapableMode(undefined)).toBe(false);
  });
});

describe('input-image capability helpers', () => {
  it('caps agy at 3 and codex at the 5 images their tools accept', () => {
    expect(maxInputImages(IMAGE_GEN_MODE.AGY)).toBe(3);
    expect(maxInputImages(IMAGE_GEN_MODE.CODEX)).toBe(5);
    // Grok declares no maximum, so it reports null — the form's own slot count
    // is its only ceiling.
    expect(maxInputImages(IMAGE_GEN_MODE.GROK)).toBeNull();
  });

  it('lets codex/grok render image-only but always demands a prompt for agy', () => {
    expect(cloudPromptRequired(IMAGE_GEN_MODE.CODEX, true)).toBe(false);
    expect(cloudPromptRequired(IMAGE_GEN_MODE.GROK, true)).toBe(false);
    expect(cloudPromptRequired(IMAGE_GEN_MODE.AGY, true)).toBe(true);
    for (const mode of [IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.GROK, IMAGE_GEN_MODE.AGY]) {
      expect(cloudPromptRequired(mode, false)).toBe(true);
    }
  });

  it('leaves room for the init image when capping a cloud backend\'s reference slots', () => {
    // agy's tool takes 3 images TOTAL, so an init image leaves 2 ref slots.
    expect(referenceSlotsFor(IMAGE_GEN_MODE.AGY, { hasInitImage: false })).toBe(3);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.AGY, { hasInitImage: true })).toBe(2);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.CODEX, { maxSlots: 16 })).toBe(5);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.CODEX, { maxSlots: 16, hasInitImage: true })).toBe(4);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.RUNWAY, { maxSlots: 16, cloudModelId: 'gen4_image' })).toBe(3);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.GROK, { hasInitImage: false })).toBe(4);
  });

  it('caps fal.ai per model — the chosen model\'s limit, else the smallest in the catalog', () => {
    const options = { maxSlots: 16, hasInitImage: true };
    // FLUX.2 [pro] edit takes 9 images total; an init image leaves 8 refs.
    expect(referenceSlotsFor(IMAGE_GEN_MODE.FAL, { ...options, cloudModelId: 'fal-ai/flux-2-pro' })).toBe(8);
    // Nano Banana takes 14 images total, leaving 13 references with an init image.
    expect(referenceSlotsFor(IMAGE_GEN_MODE.FAL, { ...options, cloudModelId: 'fal-ai/nano-banana-pro' })).toBe(13);
    // Unknown model → the catalog floor, never a slot some fal model would drop.
    expect(referenceSlotsFor(IMAGE_GEN_MODE.FAL, options)).toBe(8);
  });

  it.each([
    [IMAGE_GEN_MODE.GOOGLE, 'imagen-4.0-generate-001'],
    [IMAGE_GEN_MODE.HIGGSFIELD, 'higgsfield-ai/soul/v2/standard'],
  ])('offers zero reference slots for %s text-only models even with an init image', (mode, cloudModelId) => {
    expect(referenceSlotsFor(mode, { cloudModelId, hasInitImage: true })).toBe(0);
  });

  it.each(getShippedMediaRegistry().image.map((model) => [model.id, model]))(
    'offers the slots the shared local input rules allow for %s',
    (_id, model) => {
      const localLimits = localImageInputLimits(model);
      expect(referenceSlotsFor(IMAGE_GEN_MODE.LOCAL, { localLimits, maxSlots: IMAGE_REFERENCE_REQUEST_LIMIT }))
        .toBe(localLimits.maxReferences);
    },
  );

  it('reserves the init slot within Qwen’s ten inputs', () => {
    const options = { localLimits: { maxReferences: 10, sharedInputCap: 10 }, maxSlots: 16 };
    expect(referenceSlotsFor(IMAGE_GEN_MODE.LOCAL, options)).toBe(10);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.LOCAL, { ...options, hasInitImage: true })).toBe(9);
  });

  it('offers local reference slots only when the model supports them, and none for external', () => {
    const localLimits = { maxReferences: 4, sharedInputCap: null };
    expect(referenceSlotsFor(IMAGE_GEN_MODE.LOCAL, { localLimits, maxSlots: 16 })).toBe(4);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.LOCAL, { localLimits: { maxReferences: 0 } })).toBe(0);
    expect(referenceSlotsFor(IMAGE_GEN_MODE.EXTERNAL, { localLimits })).toBe(0);
    expect(referenceSlotsFor(undefined)).toBe(0);
  });

  it('offers numeric per-reference strength only on the local runner', () => {
    expect(supportsReferenceStrength(IMAGE_GEN_MODE.LOCAL)).toBe(true);
    for (const mode of [IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.GROK, IMAGE_GEN_MODE.AGY]) {
      expect(supportsReferenceStrength(mode)).toBe(false);
    }
  });
});

describe('pickI2iMode', () => {
  const backend = (id) => ({ id });

  it('prefers local when both local and codex are available', () => {
    expect(pickI2iMode([backend('external'), backend('codex'), backend('local')]))
      .toBe(IMAGE_GEN_MODE.LOCAL);
  });

  it('falls back to codex when local is absent', () => {
    expect(pickI2iMode([backend('external'), backend('codex')])).toBe(IMAGE_GEN_MODE.CODEX);
  });

  it('returns null when neither i2i backend is installed', () => {
    expect(pickI2iMode([backend('external')])).toBeNull();
    expect(pickI2iMode([])).toBeNull();
  });
});

describe('deriveAvailableBackends', () => {
  it.each(['flux3-klein-q8', 'minimax-h3-image-bf16', 'moss-image-sft-bf16', 'qwen-image-2.1', 'flux2-klein-9b'])(
    'keeps Local and its render pins available with %s and no configured interpreter',
    (modelId) => {
      const local = { modelId, pythonPath: '' };
      const available = deriveAvailableBackends({ imageGen: { local, codex: { enabled: true } } });
      expect(available.map((backend) => backend.id)).toEqual([IMAGE_GEN_MODE.LOCAL, IMAGE_GEN_MODE.CODEX]);
      expect(renderPinLadder([{ imageMode: IMAGE_GEN_MODE.LOCAL, imageModelId: modelId }], available))
        .toEqual({ mode: IMAGE_GEN_MODE.LOCAL, modelId });
    },
  );

  it('offers the shipped default when Local is selected without a model pin', () => {
    const available = deriveAvailableBackends({ imageGen: { mode: IMAGE_GEN_MODE.LOCAL, local: { modelId: '' } } });
    expect(available.map((backend) => backend.id)).toEqual([IMAGE_GEN_MODE.LOCAL]);
  });

  it('still requires an interpreter for explicit mflux and unknown model IDs', () => {
    for (const modelId of ['dev', 'unknown-model']) {
      expect(isLocalImageConfigured({ modelId, pythonPath: ' ' })).toBe(false);
      expect(isLocalImageConfigured({ modelId, pythonPath: '/usr/bin/python3' })).toBe(true);
      expect(deriveAvailableBackends({ imageGen: { mode: IMAGE_GEN_MODE.LOCAL, local: { modelId } } })).toEqual([]);
    }
  });

  it('includes only configured backends and respects excludeExternal', () => {
    const settings = {
      imageGen: {
        local: { pythonPath: '/usr/bin/python3' },
        codex: { enabled: true },
        agy: { enabled: true },
        external: { sdapiUrl: 'http://localhost:7860' },
      },
    };
    expect(deriveAvailableBackends(settings).map((b) => b.id))
      .toEqual([IMAGE_GEN_MODE.LOCAL, IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.AGY, IMAGE_GEN_MODE.EXTERNAL]);
    expect(deriveAvailableBackends(settings, { excludeExternal: true }).map((b) => b.id))
      .toEqual([IMAGE_GEN_MODE.LOCAL, IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.AGY]);
    expect(deriveAvailableBackends(undefined)).toEqual([]);
  });
});

describe('renderPinLadder', () => {
  const backends = [
    { id: IMAGE_GEN_MODE.LOCAL }, { id: IMAGE_GEN_MODE.CODEX }, { id: IMAGE_GEN_MODE.AGY },
  ];
  const record = (imageMode, imageModelId = null) => ({ imageMode, imageModelId });

  it('reports no pin when every source is empty', () => {
    expect(renderPinLadder([null, {}, record(null)])).toEqual({ mode: null, modelId: null });
    // 'auto' is the "no pin" sentinel, same as the server's normalizer.
    expect(renderPinLadder([record('auto')])).toEqual({ mode: null, modelId: null });
  });

  it('takes the highest-priority source that carries a pin', () => {
    expect(renderPinLadder([record(null), record('agy', 'm')], backends))
      .toEqual({ mode: IMAGE_GEN_MODE.AGY, modelId: 'm' });
    expect(renderPinLadder([record('codex'), record('agy')], backends).mode)
      .toBe(IMAGE_GEN_MODE.CODEX);
  });

  it('falls THROUGH a pin whose backend is not enabled, rather than giving up', () => {
    // The old behavior returned "no pin" here, so a stale record pin also
    // suppressed the target pin sitting below it.
    expect(renderPinLadder([record('grok'), record('agy')], backends).mode)
      .toBe(IMAGE_GEN_MODE.AGY);
    // A null backend list skips the usability gate entirely.
    expect(renderPinLadder([record('grok')], null).mode).toBe(IMAGE_GEN_MODE.GROK);
    // `[]` is "loaded, nothing enabled" — a real gate, not "unknown".
    expect(renderPinLadder([record('agy')], []).mode).toBeNull();
  });
});

describe('renderTargetPin', () => {
  it("re-keys settings.renderDefaults[target] to the flat record-pin shape", () => {
    const settings = { renderDefaults: { 'universe-bible': { imageMode: 'agy', imageModel: 'm' } } };
    expect(renderTargetPin(settings, 'universe-bible')).toEqual({ imageMode: 'agy', imageModelId: 'm' });
    expect(renderTargetPin(settings, 'music-video')).toEqual({ imageMode: null, imageModelId: null });
    expect(renderTargetPin(undefined, 'universe-bible')).toEqual({ imageMode: null, imageModelId: null });
  });
});

describe('applyRecordRenderPin', () => {
  const backends = [
    { id: IMAGE_GEN_MODE.LOCAL }, { id: IMAGE_GEN_MODE.CODEX }, { id: IMAGE_GEN_MODE.AGY },
  ];
  const cfg = { mode: IMAGE_GEN_MODE.CODEX, modelId: 'flux2-klein-4b', width: 1024 };

  it('returns the cfg BY IDENTITY when no pin applies', () => {
    // Identity matters: this cfg is a prop, so a fresh object every render
    // would churn every consumer for the common unpinned case.
    expect(applyRecordRenderPin(cfg, [null, {}], backends)).toBe(cfg);
  });

  it('overrides the settings-derived mode and keeps the untouched knobs', () => {
    const out = applyRecordRenderPin(cfg, [{ imageMode: 'agy' }], backends);
    expect(out.mode).toBe(IMAGE_GEN_MODE.AGY);
    expect(out.width).toBe(1024);
  });

  it('routes the pinned model to modelId for local and cloudModel for a cloud CLI', () => {
    const local = applyRecordRenderPin(cfg, [{ imageMode: 'local', imageModelId: 'flux-1' }], backends);
    expect(local.modelId).toBe('flux-1');
    expect(local.cloudModel).toBeNull();

    const cloud = applyRecordRenderPin(cfg, [{ imageMode: 'agy', imageModelId: 'gemini-3.5-pro' }], backends);
    expect(cloud.cloudModel).toBe('gemini-3.5-pro');
    // The settings-derived LOCAL model must not leak into a cloud render.
    expect(cloud.modelId).toBeNull();
  });

  it('drops a pinned model for a cloud CLI with no model knob (grok)', () => {
    const out = applyRecordRenderPin(cfg, [{ imageMode: 'grok', imageModelId: 'nope' }], null);
    expect(out.cloudModel).toBeNull();
    expect(out.modelId).toBeNull();
  });

  it('still applies a model-only pin when the pinned mode equals the settings mode', () => {
    const out = applyRecordRenderPin(cfg, [{ imageMode: 'codex', imageModelId: 'gpt-5.6-luna' }], backends);
    expect(out.mode).toBe(IMAGE_GEN_MODE.CODEX);
    expect(out.cloudModel).toBe('gpt-5.6-luna');
  });
});
// @vitest-environment node
