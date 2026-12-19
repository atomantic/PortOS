import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { pinPlatform } from './testHelper.js';
import { getShippedMediaRegistry, requiredRepoSpecsForModel, requiredReposForModel } from './mediaModels.js';

const __dirname_self = dirname(fileURLToPath(import.meta.url));

let tmpDir;
let registryFile;
const priorRegistryFile = process.env.PORTOS_MEDIA_MODELS_FILE;

describe('required image repo specs', () => {
  it('preserves distinct snapshots and deduplicates repeated repo and revision pairs', () => {
    const revision = 'a'.repeat(40);
    const kvRevision = 'b'.repeat(40);
    const model = {
      runner: 'flux2', repo: 'org/model', revision,
      textEncoderRepo: 'org/encoder', textEncoderRevision: revision,
      tokenizerRepo: 'org/aux', tokenizerRevision: revision,
      basePipelineRepo: 'org/aux', basePipelineRevision: revision,
      kvRepo: 'org/aux', kvRevision,
    };
    const specs = [
      { repo: 'org/model', revision },
      { repo: 'org/encoder', revision },
      { repo: 'org/aux', revision },
      { repo: 'org/aux', revision: kvRevision },
    ];
    expect(requiredRepoSpecsForModel(model)).toEqual(specs);
    expect(requiredReposForModel(model)).toEqual(specs.map(({ repo }) => repo));
  });

  it('keeps fallback repos, floating revisions, and unknown models compatible', () => {
    expect(requiredRepoSpecsForModel({ id: 'dev', revision: '', textEncoderRepo: '  ' }))
      .toEqual([{ repo: 'black-forest-labs/FLUX.1-dev', revision: null }]);
    expect(requiredRepoSpecsForModel({ id: 'custom', textEncoderRepo: 'org/encoder' })).toBeNull();
    expect(requiredReposForModel(null)).toBeNull();
  });
});

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'portos-media-models-'));
  registryFile = join(tmpDir, 'media-models.json');
  process.env.PORTOS_MEDIA_MODELS_FILE = registryFile;
  vi.resetModules();
});

afterEach(() => {
  if (priorRegistryFile === undefined) delete process.env.PORTOS_MEDIA_MODELS_FILE;
  else process.env.PORTOS_MEDIA_MODELS_FILE = priorRegistryFile;
  rmSync(tmpDir, { recursive: true, force: true });
});

// Fresh installs bootstrap the registry from DEFAULT_REGISTRY, applied at the
// first server boot via seedIfMissing(). This suite verifies that the runtime
// registry matches the expected guarantees without depending on a committed file.
describe('media model registry freshly loaded', () => {
  it('adds all FLUX.3 conversions on upgrade, preserves customization, and reports the real license and hardware', async () => {
    const { loadMediaModels, reloadMediaModels, requiredReposForModel, getImageModels } = await import('./mediaModels.js');
    const initial = loadMediaModels();
    initial.image = initial.image.filter(model => !model.id.startsWith('flux3-'));
    initial._shippedDefaults.image.list = initial._shippedDefaults.image.list.filter(id => !id.startsWith('flux3-'));
    initial.image[0].name = 'Customized image model';
    writeFileSync(registryFile, JSON.stringify(initial));
    const upgraded = reloadMediaModels().image.filter(model => model.id.startsWith('flux3-'));
    expect(upgraded.map(model => model.id)).toEqual(['flux3-klein-q4', 'flux3-klein-q6', 'flux3-klein-q8']);
    expect(loadMediaModels().image[0].name).toBe('Customized image model');
    for (const model of upgraded) {
      expect(requiredReposForModel(model)).toEqual([model.repo]);
      expect(model).toMatchObject({ runner: 'flux3', license: 'flux-kommunity-license', cfgDisabled: true, supportsNegativePrompt: false });
      expect(model.requiresHfToken).not.toBe(true);
      expect(getImageModels().find(row => row.id === model.id).hardwareRequirements).toMatchObject({ platforms: ['darwin'], requiresAppleSilicon: true, minMemoryGb: 32 });
    }
  });

  it('adds the pinned MOSS preview without overwriting customization or restoring a removed entry', async () => {
    const { loadMediaModels, reloadMediaModels } = await import('./mediaModels.js');
    const initial = loadMediaModels();
    initial.image = initial.image.filter(model => model.id !== 'moss-image-sft-bf16');
    initial._shippedDefaults.image.list = initial._shippedDefaults.image.list.filter(id => id !== 'moss-image-sft-bf16');
    initial.image[0].steps = 17;
    writeFileSync(registryFile, JSON.stringify(initial));
    const upgraded = reloadMediaModels();
    const moss = upgraded.image.find(model => model.id === 'moss-image-sft-bf16');
    expect(moss).toMatchObject({ runner: 'moss-swift', supportsImg2Img: false, supportsLoras: false, license: 'apache-2.0', hardwareRequirements: { minMemoryGb: 48 } });
    expect(upgraded.image[0].steps).toBe(17);
    upgraded.image = upgraded.image.filter(model => model.id !== moss.id);
    writeFileSync(registryFile, JSON.stringify(upgraded));
    expect(reloadMediaModels().image.some(model => model.id === moss.id)).toBe(false);
  });
  it('defaults fresh Apple Silicon installs to LTX-2.5 when shipped', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    const registry = loadMediaModels();
    expect(registry.video.defaultMlx).toBe('ltx25_mlx_q8');
    expect(registry.video.mlx.some((entry) => entry.id === registry.video.defaultMlx)).toBe(true);
  });

  it('appends new Apple video choices to an existing registry and preserves later removals', async () => {
    const { loadMediaModels, reloadMediaModels } = await import('./mediaModels.js');
    const fresh = loadMediaModels();
    const ids = ['fasth3_v2_int8', 'fasth3_v2_int6', 'minimax_h3_6bit', 'minimax_h3_4bit'];
    fresh.video.mlx = fresh.video.mlx.filter((entry) => !ids.includes(entry.id));
    fresh._shippedDefaults.video.mlx = fresh._shippedDefaults.video.mlx.filter((id) => !ids.includes(id));
    writeFileSync(registryFile, JSON.stringify(fresh));
    const upgraded = reloadMediaModels();
    for (const id of ids) expect(upgraded.video.mlx.find((entry) => entry.id === id)).toBeDefined();
    const v2 = upgraded.video.mlx.find((entry) => entry.id === 'fasth3_v2_int6');
    expect(v2).toMatchObject({ steps: 8, samplerLocked: true, fastvideoVsa: true, fastvideoMlxFormat: 'int6', supportedModes: ['text'] });
    upgraded.video.mlx = upgraded.video.mlx.filter((entry) => entry.id !== v2.id);
    writeFileSync(registryFile, JSON.stringify(upgraded));
    expect(reloadMediaModels().video.mlx.some((entry) => entry.id === v2.id)).toBe(false);
  });

  it('adds Qwen 2.1 to an existing registry without changing the selected legacy model', async () => {
    const { loadMediaModels, reloadMediaModels } = await import('./mediaModels.js');
    const registry = loadMediaModels();
    registry.image = registry.image.filter((m) => m.id !== 'qwen-image-2.1');
    registry._shippedDefaults.image.list = registry._shippedDefaults.image.list.filter((id) => id !== 'qwen-image-2.1');
    const legacy = registry.image.find((m) => m.id === 'qwen-image');
    legacy.steps = 23;
    writeFileSync(registryFile, JSON.stringify(registry));
    const upgraded = reloadMediaModels();
    expect(upgraded.image.find((m) => m.id === 'qwen-image-2.1')).toMatchObject({
      repo: 'Qwen/Qwen-Image-2.1', runner: 'qwen', pipelineClass: 'QwenImage21Pipeline',
      steps: 40, guidance: 1, cfgDisabled: true,
    });
    expect(upgraded.image.find((m) => m.id === 'qwen-image')).toEqual(legacy);
  });

  it('seeds a fresh install with exactly the shipped default registry', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    expect(existsSync(registryFile)).toBe(false);
    const live = loadMediaModels();
    // Load persists the runtime-only _shippedDefaults ledger beside the seed.
    const { _shippedDefaults: _ledger, ...seeded } = JSON.parse(readFileSync(registryFile, 'utf-8'));
    expect(seeded).toEqual(getShippedMediaRegistry());
    const { _shippedDefaults: _omit, ...liveSeed } = live;
    expect(liveSeed).toEqual(seeded);
  });
});

describe('FastH3 V2 runtime-mode compatibility correction', () => {
  it('loads shipped V2 as text-only while preserving forks and custom declarations', async () => {
    const { loadMediaModels, reloadMediaModels } = await import('./mediaModels.js');
    const registry = loadMediaModels();
    const shipped = registry.video.mlx.find((entry) => entry.id === 'fasth3_v2_int6');
    shipped.supportedModes = ['text', 'image'];
    const fork = { ...shipped, id: 'fasth3_v2_int8', repo: 'example/FastH3-fork' };
    const custom = { ...shipped, id: 'custom-fasth3', supportedModes: ['text', 'fflf'] };
    registry.video.mlx = registry.video.mlx.filter((entry) => entry.id !== fork.id);
    registry.video.mlx.push(fork, custom);
    writeFileSync(registryFile, JSON.stringify(registry));
    const models = reloadMediaModels().video.mlx;
    expect(models.find((entry) => entry.id === shipped.id).supportedModes).toEqual(['text']);
    expect(models.find((entry) => entry.id === fork.id)).toMatchObject(fork);
    expect(models.find((entry) => entry.id === custom.id)).toMatchObject(custom);
  });
});

describe('LTX-2.5 CUDA compatibility upgrade', () => {
  it('raises only the untouched official 32 GB row to the validated 64 GB floor', async () => {
    const { upgradeLtx25CudaMemoryFloor } = await import('./mediaModels.js');
    const official = {
      id: 'ltx25_cuda_distilled',
      repo: 'Lightricks/LTX-2.5',
      hardwareRequirements: { minMemoryGb: 32, minVramGb: 16 },
    };
    const fork = { ...official, repo: 'example/LTX-fork' };
    const overridden = { ...official, hardwareRequirements: { minMemoryGb: 48, minVramGb: 16 } };
    expect(upgradeLtx25CudaMemoryFloor([official, fork, overridden])).toEqual([
      { ...official, hardwareRequirements: { minMemoryGb: 64, minVramGb: 16 } },
      fork,
      overridden,
    ]);
  });
});

describe('FastMetal download size disclosure', () => {
  // #5871: the name quoted the MLX DiT alone while the entry pulled the whole
  // repo. The picker shows the NAME and the disclosure panel shows the number —
  // the regression is the two disagreeing, so that is what this pins.
  it('quotes the same download size in each shipped name as in its disclosure', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    const rows = loadMediaModels().video.mlx.filter((m) => m.id.startsWith('fastmetal_'));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const quoted = row.name.match(/~([\d.]+) GB download/);
      expect(quoted, `${row.id} name must quote a download size`).not.toBeNull();
      const gb = row.disclosure.estimatedDownloadGb;
      // Exact, not "close enough": a tolerance wide enough to be comfortable is
      // also wide enough to re-admit the bug this pins (a name a GB off its own
      // panel). If a name must round, the disclosure moves with it.
      expect(Number(quoted[1]), `${row.id}: name says ${quoted[1]} GB, disclosure says ${gb} GB`).toBe(gb);
    }
  });

  // 14.14 GB of the 14B repo is an `ema/` copy of the DiT the entry script
  // never loads. Only the narrowed row may quote the smaller figure.
  it('narrows the 14B row off its duplicated ema/ DiT', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    const rows = loadMediaModels().video.mlx;
    const fourteen = rows.find((m) => m.id === 'fastmetal_14b_qad');
    expect(fourteen.repoFiles).toContain('mlx_dit.safetensors');
    expect(fourteen.repoFiles.some((f) => f.startsWith('ema/'))).toBe(false);
    // The unnarrowed siblings must NOT claim a subset they do not download.
    for (const id of ['fastmetal_1_3b_qad', 'fastmetal_5b_qad']) {
      expect(rows.find((m) => m.id === id).repoFiles).toBeUndefined();
    }
  });

  // The path that actually bites a real install: the boot BEFORE migration 336
  // runs still reads the registry off disk, so the loader — not just the
  // migration — has to correct it. This is also what fails if someone later
  // reorders `upgradeFastMetalDownloadSizes` after applyVideoDisclosures (which
  // only fills an ABSENT block) or drops it from the videoEntries chain.
  it('corrects a persisted stale registry on load, before the migration runs', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: {
        mlx: [{
          id: 'fastmetal_14b_qad',
          name: 'FastMetal 14B QAD (~25 GB download, 36+ GB RAM, 3-step)',
          repo: 'FastVideo/FastMetal-14B-QAD',
          runtime: 'fastvideo',
          disclosure: { estimatedDownloadGb: 42.3, reviewedAt: '2026-09-02' },
        }],
        cuda: [],
      },
    }, null, 2));

    const { loadMediaModels } = await import('./mediaModels.js');
    const row = loadMediaModels().video.mlx.find((m) => m.id === 'fastmetal_14b_qad');

    expect(row.name).toBe('FastMetal 14B QAD (~27.1 GB download, 36+ GB RAM, 3-step)');
    expect(row.disclosure.estimatedDownloadGb).toBe(27.1);
    expect(row.repoFiles.some((f) => f.startsWith('ema/'))).toBe(false);
  });

  it('corrects a stale persisted row but leaves a renamed or re-pointed one alone', async () => {
    const { upgradeFastMetalDownloadSizes } = await import('./mediaModels.js');
    const shipped = {
      id: 'fastmetal_14b_qad',
      repo: 'FastVideo/FastMetal-14B-QAD',
      name: 'FastMetal 14B QAD (~25 GB download, 36+ GB RAM, 3-step)',
      disclosure: { estimatedDownloadGb: 42.3 },
    };
    const renamed = { ...shipped, name: 'My big video model' };
    const fork = { ...shipped, repo: 'example/FastMetal-fork' };

    const [upgraded, keptRename, keptFork] = upgradeFastMetalDownloadSizes([shipped, renamed, fork]);

    expect(upgraded.name).toBe('FastMetal 14B QAD (~27.1 GB download, 36+ GB RAM, 3-step)');
    expect(upgraded.disclosure.estimatedDownloadGb).toBe(27.1);
    expect(upgraded.repoFiles.some((f) => f.startsWith('ema/'))).toBe(false);
    expect(keptRename.name).toBe('My big video model');
    // A rename does not forfeit the size correction the panel needs.
    expect(keptRename.disclosure.estimatedDownloadGb).toBe(27.1);
    expect(keptFork).toBe(fork);
  });
});

describe('mediaModels registry', () => {
  it('seeds the registry file on first load', async () => {
    expect(existsSync(registryFile)).toBe(false);
    const { loadMediaModels } = await import('./mediaModels.js');
    loadMediaModels();
    expect(existsSync(registryFile)).toBe(true);
    const seeded = JSON.parse(readFileSync(registryFile, 'utf-8'));
    expect(seeded.video).toBeDefined();
    expect(seeded.image).toBeDefined();
    expect(seeded.textEncoders).toBeDefined();
    expect(seeded.selectedTextEncoder).toBe('gemma-bf16');
  });

  it('returns the platform-specific video model list', async () => {
    const { getVideoModels } = await import('./mediaModels.js');
    const list = getVideoModels();
    expect(Array.isArray(list)).toBe(true);
    expect(list.every((m) => m.id && m.name)).toBe(true);
  });

  it('ships LTX-2.5 MLX Q8 as a sibling runtime of the 2.3 dgrauet pin', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    const ltx25 = loadMediaModels().video.mlx.find((model) => model.id === 'ltx25_mlx_q8');
    expect(ltx25).toMatchObject({
      runtime: 'ltx25',
      repo: 'dgrauet/ltx-2.5-mlx-q8',
      revision: '746ca9aacb697d2c739f544d68b584214dedcc75',
      audioDurationDriven: true,
      frameStride: 8,
      maxNumFrames: 1017,
      steps: 30,
      // dgrauet's conversion is gated (auto-approved) on Hugging Face (#20707).
      requiresHfToken: true,
    });
    expect(ltx25.disclosure.weightsLicense.name).toBe('LTX-2.x Community License');
    expect(ltx25.disclosure.estimatedDownloadGb).toBe(74.7);
    expect(ltx25.disclosure.runtimeLicense.url).toContain('github.com/dgrauet/ltx-2-mlx/');
    expect(ltx25.speedProfiles[0].requiresAdapter).toBe('ltx-2.5-22b-distilled-lora-450-bf16.safetensors');
  });

  // #20707: the persisted shipped row on the retired community pin is moved to
  // the upstream weights at load, under the same id, with its stale artifact
  // facts corrected; a user-added row on the old repo is left alone.
  it('repoints a persisted shipped LTX-2.5 row from the retired MrMofer pin', async () => {
    const retired = {
      id: 'ltx25_mlx_q8', name: 'LTX-2.5 MLX Q8 (~68 GB, Apple Silicon)', runtime: 'ltx25',
      repo: 'MrMofer/ltx-2.5-mlx-q8', revision: 'f1b56e7dc89f71a9af2cddac787b89ed22a8b7fc',
      steps: 30, guidance: 3,
      disclosure: { modelCardUrl: 'https://huggingface.co/MrMofer/ltx-2.5-mlx-q8', estimatedDownloadGb: 67.7 },
    };
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [retired, { ...retired, id: 'my_ltx25', source: 'user' }] },
    }));
    const { loadMediaModels } = await import('./mediaModels.js');
    const [shipped, mine] = loadMediaModels().video.mlx.filter((model) => ['ltx25_mlx_q8', 'my_ltx25'].includes(model.id));
    expect(shipped).toMatchObject({
      repo: 'dgrauet/ltx-2.5-mlx-q8',
      revision: '746ca9aacb697d2c739f544d68b584214dedcc75',
      name: 'LTX-2.5 MLX Q8 (~75 GB, Apple Silicon)',
      requiresHfToken: true,
      audioDurationDriven: true,
      disclosure: { modelCardUrl: 'https://huggingface.co/dgrauet/ltx-2.5-mlx-q8', estimatedDownloadGb: 74.7 },
    });
    expect(shipped.speedProfiles?.[0]?.requiresAdapter).toBe('ltx-2.5-22b-distilled-lora-450-bf16.safetensors');
    expect(shipped.speedProfiles?.[0]?.teacache).toBe(false);
    expect(mine).toMatchObject({ repo: 'MrMofer/ltx-2.5-mlx-q8', revision: 'f1b56e7dc89f71a9af2cddac787b89ed22a8b7fc' });
  });

  // #20716: the upstream runtime raises on TeaCache for an LTX-2.5 pack. A
  // persisted shipped Fast profile turns it off (8+3 kept) on either pin; a
  // hand-edited profile is left for the runner to degrade instead.
  it.each([
    ['the retired pin', 'MrMofer/ltx-2.5-mlx-q8', 'f1b56e7dc89f71a9af2cddac787b89ed22a8b7fc'],
    ['the new pin', 'dgrauet/ltx-2.5-mlx-q8', '746ca9aacb697d2c739f544d68b584214dedcc75'],
  ])('turns TeaCache off on a persisted shipped LTX-2.5 Fast profile on %s', async (_name, repo, revision) => {
    const shippedFast = {
      id: 'fast', name: 'Fast', steps: 8, stage2Steps: 3, guidance: 1, teacache: true, teacacheThresh: null,
      requiresAdapter: 'ltx-2.5-22b-distilled-lora-450.safetensors', modes: ['text', 'image'],
      description: '8+3-step two-stage schedule at CFG 1.0 with experimental TeaCache. Detail and prompt adherence may be reduced; TeaCache is not calibrated for LTX-2.5.',
    };
    const custom = { ...shippedFast, id: 'fast', description: 'my own schedule' };
    writeFileSync(registryFile, JSON.stringify({ video: { mlx: [
      { id: 'ltx25_mlx_q8', runtime: 'ltx25', repo, revision, steps: 30, guidance: 3, speedProfiles: [shippedFast] },
      { id: 'ltx25_mlx_q8_copy', runtime: 'ltx25', repo, revision, steps: 30, guidance: 3, speedProfiles: [custom] },
    ] } }));
    const { loadMediaModels } = await import('./mediaModels.js');
    const [shipped, copy] = loadMediaModels().video.mlx;
    expect(shipped.speedProfiles[0]).toMatchObject({ steps: 8, stage2Steps: 3, guidance: 1, teacache: false });
    expect(shipped.speedProfiles[0].description).toContain('No TeaCache');
    expect(copy.speedProfiles[0].teacache).toBe(true);
  });

  it('ships official LTX-2.5 CUDA as a pinned, streamed 3090-class profile', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    const ltx25 = loadMediaModels().video.cuda.find((model) => model.id === 'ltx25_cuda_distilled');
    expect(ltx25).toMatchObject({
      runtime: 'ltx25_cuda',
      repo: 'Lightricks/LTX-2.5',
      revision: 'bf86adedf518142442575d1ce2e767b7d01c8c76',
      supportedModes: ['text', 'image'],
      defaultFrames: 121,
      resolutionStep: 64,
      fpsOptions: [24],
      steps: 8,
      guidance: 1,
      samplerLocked: true,
      supportsNegativePrompt: false,
      supportsDisableAudio: true,
      requiresHfToken: true,
      hardwareRequirements: {
        minMemoryGb: 64,
        minVramGb: 16,
        minCudaComputeCapability: 8,
      },
    });
    const wan = loadMediaModels().video.cuda.find((model) => model.id === 'wan22_cuda_ti2v_5b');
    expect(wan).toMatchObject({
      repo: 'Wan-AI/Wan2.2-TI2V-5B-Diffusers',
      revision: 'b8fff7315c768468a5333511427288870b2e9635',
      runtime: 'wan22_cuda',
      supportedModes: ['text'],
      defaultWidth: 1280,
      defaultHeight: 704,
      defaultFrames: 121,
      frameStride: 4,
      hardwareRequirements: {
        minMemoryGb: 32,
        minVramGb: 24,
        minCudaComputeCapability: 8,
      },
    });
    expect(ltx25.repoFiles).toContain(
      'diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors',
    );
    expect(ltx25.repoFiles).toContain(
      'text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors',
    );
    // Summed from the six pinned `repoFiles` at the pinned revision — the set
    // PortOS actually downloads, not the 200 GB repo total. The review DATE is
    // read from the module so a routine re-check of the disclosure facts
    // doesn't turn this assertion red.
    const { VIDEO_DISCLOSURE_REVIEWED_AT } = await import('./video/videoDisclosure.js');
    expect(ltx25.disclosure).toMatchObject({
      estimatedDownloadGb: 71.1,
      reviewedAt: VIDEO_DISCLOSURE_REVIEWED_AT,
    });
  });

  it('ships FastH3 on the existing fastvideo runtime with H3 output limits', async () => {
    const { loadMediaModels, FASTH3_OUTPUT_PROFILE } = await import('./mediaModels.js');
    // MLX-only, so read the shipped macOS catalog rather than this platform's
    // filtered list.
    const fasth3 = loadMediaModels().video.mlx.find((m) => m.id === 'fasth3_dense_datafree_mlx_int4');
    expect(fasth3).toMatchObject({
      repo: 'MrMofer/FastVideo-FastH3-4-step-Preview-v1-Dense-DataFree-MLX-INT4',
      revision: '4c8c3e54da8cd667b5db10f6074b4cb9b7559f15',
      // NOT a new BYOV runtime: a new id would have no venv, no install button
      // and no status probe. FastH3 is another family on `fastvideo`.
      runtime: 'fastvideo',
      fastvideoFamily: 'fasth3',
      supportedModes: ['text'],
      defaultWidth: 832,
      defaultHeight: 480,
      defaultFrames: 124,
      steps: 4,
      samplerLocked: true,
    });
    // FastH3 is a distilled MiniMax H3, so it decodes only 17n+5 frame counts
    // and always muxes 24 fps. Without these the picker offers LTX's generic
    // 8k+1 grid and a 16/30 fps choice the runner silently overrides.
    expect(fasth3.frameOptions).toEqual([...FASTH3_OUTPUT_PROFILE.frameOptions]);
    expect(fasth3.frameOptions.every((f) => (f - 5) % 17 === 0)).toBe(true);
    expect(fasth3.frameOptions).toContain(fasth3.defaultFrames);
    expect(fasth3.fpsOptions).toEqual([24]);
    expect(fasth3.resolutionStep).toBe(32);
    // Each control mlx_fasth3.py has no flag for must be declared unsupported,
    // or the form offers a knob whose value dies at the argv boundary.
    expect(fasth3.supportsNegativePrompt).toBe(false);
    expect(fasth3.supportsTiling).toBe(false);
    expect(fasth3.supportsDisableAudio).toBe(false);
  });

  it('ships the upstream FastH3 snapshot at three MLX formats off ONE pinned download', async () => {
    const { loadMediaModels, FASTH3_SOURCE_REPO, FASTH3_SOURCE_REVISION, FASTH3_OUTPUT_PROFILE } = await import('./mediaModels.js');
    const { FASTVIDEO_MLX_FORMATS } = await import('../services/videoGen/renderArgs.js');
    const rows = loadMediaModels().video.mlx.filter((m) => m.repo === FASTH3_SOURCE_REPO);
    expect(rows.map((m) => m.id)).toEqual([
      'fasth3_dense_datafree_int8', 'fasth3_dense_datafree_int6', 'fasth3_dense_datafree_int4',
    ]);
    // The three rows differ ONLY by a local conversion of one snapshot, so a
    // row on a different revision would quietly double a 144 GB download.
    expect(new Set(rows.map((m) => m.revision))).toEqual(new Set([FASTH3_SOURCE_REVISION]));
    // Each format must be distinct AND one the converter publishes — a repeated
    // or misspelled value silently gives two rows the same DiT, or a row whose
    // format the helper's argparse rejects at render time.
    const formats = rows.map((m) => m.fastvideoMlxFormat);
    expect(new Set(formats).size).toBe(rows.length);
    for (const format of formats) expect(FASTVIDEO_MLX_FORMATS).toContain(format);
    for (const row of rows) {
      // Still a FastH3 family row on the existing fastvideo runtime.
      expect(row.runtime).toBe('fastvideo');
      expect(row.fastvideoFamily).toBe('fasth3');
      // Same H3 output contract and same argv boundary as the repack row.
      expect(row.frameOptions).toEqual([...FASTH3_OUTPUT_PROFILE.frameOptions]);
      expect(row.fpsOptions).toEqual([24]);
      expect(row.supportsNegativePrompt).toBe(false);
      expect(row.supportsTiling).toBe(false);
      expect(row.supportsDisableAudio).toBe(false);
    }
  });

  it('offers FastH3 only frame counts its pipeline will accept', async () => {
    const { loadMediaModels, FASTH3_OUTPUT_PROFILE } = await import('./mediaModels.js');
    // mlx_fasth3.py renders at a fixed 24 fps and resolve_geometry hard-refuses
    // anything outside 5-15 s, so a frame count off that window reaches the
    // runtime and RAISES rather than rendering. 107 and 362 both did.
    const FPS = 24;
    for (const frames of FASTH3_OUTPUT_PROFILE.frameOptions) {
      expect((frames - 5) % 17).toBe(0);
      expect(frames / FPS).toBeGreaterThanOrEqual(5);
      expect(frames / FPS).toBeLessThanOrEqual(15);
    }
    expect(FASTH3_OUTPUT_PROFILE.frameOptions).not.toContain(107);
    expect(FASTH3_OUTPUT_PROFILE.frameOptions).not.toContain(362);
    // Every shipped FastH3 row, not just the profile constant.
    const rows = loadMediaModels().video.mlx.filter((m) => m.fastvideoFamily === 'fasth3');
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.frameOptions).toEqual([...FASTH3_OUTPUT_PROFILE.frameOptions]);
      expect(row.frameOptions).toContain(row.defaultFrames);
    }
  });

  it('ships MiniMax H3 as a pinned, keyframe-capable 128 GB BYOV profile', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    // H3 is an Apple-silicon MLX runtime, so inspect the shipped macOS catalog
    // directly instead of the current platform's filtered model list.
    const h3 = loadMediaModels().video.mlx.find((model) => model.id === 'minimax_h3_8bit');
    expect(h3).toMatchObject({
      runtime: 'minimax_h3',
      repo: 'pipenetwork/MiniMax-H3-MLX-8bit',
      revision: '3ac52081470b0488921c3ec3ba84a39097bf2361',
      supportedModes: ['text', 'image', 'fflf'],
      defaultFrames: 124,
      defaultWidth: 1344,
      defaultHeight: 768,
      resolutionStep: 32,
      fpsOptions: [24],
      memoryGb: 128,
      samplerLocked: true,
      steps: 9,
      samplerNote: 'MiniMax H3 is CFG-distilled; this profile locks the MLX reference 9-point sigma schedule (8 DiT forwards) and does not use CFG.',
    });
    expect(h3.frameOptions).toEqual([107, 124, 141, 158, 175, 192, 209, 226, 243, 260, 277, 294, 311, 328, 345, 362]);
    expect(h3.resolutionOptions).toEqual([
      { label: '1536x672 (21:9 H3 native)', w: 1536, h: 672 },
      { label: '1344x768 (16:9 H3 default)', w: 1344, h: 768 },
      { label: '1024x768 (4:3 H3 native)', w: 1024, h: 768 },
      { label: '768x768 (1:1 H3 native)', w: 768, h: 768 },
      { label: '768x1024 (3:4 H3 native)', w: 768, h: 1024 },
      { label: '768x1344 (9:16 H3 native)', w: 768, h: 1344 },
    ]);
    expect(h3.requiredWeights[0]).toMatchObject({
      repo: 'MiniMaxAI/MiniMax-H3',
      revision: '6818f6c32d12b210915e44ad56a4228c2608f160',
    });
    // Keyframe conditioning runs each image through Qwen3-VL's AutoProcessor,
    // which reads `processor/` — not the `tokenizer/` directory the text path
    // uses. Without these the vision path dies on a cache miss ~83 GB into
    // loading, so they belong in the base download, not a second opt-in pull.
    expect(h3.requiredWeights[0].files.filter((file) => file.startsWith('FL2VA/processor/')))
      .toEqual([
        'FL2VA/processor/chat_template.json',
        'FL2VA/processor/merges.txt',
        'FL2VA/processor/preprocessor_config.json',
        'FL2VA/processor/tokenizer.json',
        'FL2VA/processor/tokenizer_config.json',
        'FL2VA/processor/video_preprocessor_config.json',
        'FL2VA/processor/vocab.json',
      ]);
    // The pinned port builds only decoder layers 0-49. Shards 12/13 contain
    // only layers 53-63, which its _wanted() loader deliberately skips; shard
    // 14 remains required for the final norm — and, since every `model.visual.*`
    // tensor also lives there, for the vision tower keyframes load. Keep this
    // selective 12-shard contract explicit so a generic "download every index
    // shard" rewrite does not add roughly 10 GB of weights H3 never loads.
    expect(h3.requiredWeights[0].files.filter((file) => /model-\d{5}-of-00014\.safetensors$/.test(file)))
      .toEqual([
        ...Array.from(
          { length: 11 },
          (_, index) => `FL2VA/text_encoder/model-${String(index + 1).padStart(5, '0')}-of-00014.safetensors`,
        ),
        'FL2VA/text_encoder/model-00014-of-00014.safetensors',
      ]);
  });

  it('ships MiniMax H3 CUDA as the NVIDIA H3 profile', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    // The CUDA entry is CUDA-bucket-only, so inspect the shipped catalog
    // directly rather than the current platform's filtered list.
    const h3 = loadMediaModels().video.cuda.find((model) => model.id === 'minimax_h3_cuda');
    expect(h3).toMatchObject({
      runtime: 'minimax_h3_cuda',
      repo: 'MiniMaxAI/MiniMax-H3',
      revision: '42ed227ee7df40d41602854ae760620d6eb651fe',
      supportedModes: ['text', 'image', 'fflf'],
      defaultFrames: 124,
      fpsOptions: [24],
      samplerLocked: true,
      supportsNegativePrompt: false,
      supportsDisableAudio: false,
      steps: 8,
    });
    // Same canvas contract as the MLX profile — it's the checkpoint's, not the
    // runner's — so these must not drift apart.
    const mlx = loadMediaModels().video.mlx.find((model) => model.id === 'minimax_h3_8bit');
    expect(h3.defaultWidth).toBe(mlx.defaultWidth);
    expect(h3.defaultHeight).toBe(mlx.defaultHeight);
    expect(h3.resolutionStep).toBe(mlx.resolutionStep);
    expect(h3.resolutionOptions).toEqual(mlx.resolutionOptions);
    // The frame grid, by contrast, MUST differ: diffusers snaps to 17n+5 and
    // then requires 5-15 s, so the MLX grid's 107 (4.46 s) and 362 (15.08 s)
    // ends are both illegal here.
    expect(h3.frameOptions).toEqual([124, 141, 158, 175, 192, 209, 226, 243, 260, 277, 294, 311, 328, 345]);
    expect(h3.frameOptions).not.toContain(107);
    expect(h3.frameOptions).not.toContain(362);
    expect(h3.frameOptions.every((n) => n % 17 === 5)).toBe(true);
  });

  it('pins an explicit file list for MiniMax H3 CUDA rather than a repo snapshot', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    const h3 = loadMediaModels().video.cuda.find((model) => model.id === 'minimax_h3_cuda');
    // `MiniMaxAI/MiniMax-H3` is ~498 GB: it carries the diffusers layout, the
    // `transformer_ref/` partition for the ref2va workflow PortOS doesn't
    // expose, AND the original non-diffusers FL2VA/ + Ref2VA/ layouts the MLX
    // port consumes. Snapshotting it would pull 3.5x what the runner loads, so
    // the absence of this list is a download bug, not a missing optimization.
    expect(Array.isArray(h3.repoFiles)).toBe(true);
    expect(h3.repoFiles).not.toHaveLength(0);
    for (const prefix of ['transformer_ref/', 'FL2VA/', 'Ref2VA/', 'assets/', 'scripts/', 'docs/']) {
      expect(h3.repoFiles.filter((file) => file.startsWith(prefix)), prefix).toEqual([]);
    }
    // Every sharded component needs its index AND all of its shards; a missing
    // shard only surfaces as a cache-resolve failure deep into a render.
    for (const [dir, stem, count] of [
      ['transformer', 'diffusion_pytorch_model', 14],
      ['text_encoder', 'model', 14],
      ['vae', 'diffusion_pytorch_model', 3],
    ]) {
      expect(h3.repoFiles, `${dir} index`).toContain(`${dir}/${stem}.safetensors.index.json`);
      const shards = h3.repoFiles.filter((file) => new RegExp(`^${dir}/${stem}-\\d{5}-of-\\d{5}\\.safetensors$`).test(file));
      expect(shards, `${dir} shards`).toEqual(Array.from(
        { length: count },
        (_, i) => `${dir}/${stem}-${String(i + 1).padStart(5, '0')}-of-${String(count).padStart(5, '0')}.safetensors`,
      ));
    }
    // Keyframe conditioning runs each image through Qwen3-VL's AutoProcessor,
    // which reads `processor/` — same requirement as the MLX profile.
    expect(h3.repoFiles).toContain('processor/preprocessor_config.json');
    expect(h3.repoFiles).toContain('audio_vae/diffusion_pytorch_model.safetensors');
    expect(h3.repoFiles).toContain('modular_model_index.json');
    // Every path stays repo-relative POSIX — the download route rejects
    // anything else as VIDEO_MODEL_MISCONFIGURED.
    expect(h3.repoFiles.every((file) => !file.startsWith('/') && !file.includes('..') && !file.includes('\\'))).toBe(true);
  });

  // #3737: capability has to be answerable off the entry, or every consumer
  // re-derives it from `runtime` string comparisons and the two ends drift.
  describe('supportedModes resolution (#3737)', () => {
    it('resolves supportedModes for every entry this platform can run', async () => {
      const { getVideoModels } = await import('./mediaModels.js');
      for (const entry of getVideoModels()) {
        expect(Array.isArray(entry.supportedModes), entry.id).toBe(true);
        expect(entry.supportedModes.length, entry.id).toBeGreaterThan(0);
      }
    });

    it('ships a runtime table row for every runtime in the seed, on both platforms', async () => {
      const { VIDEO_RUNTIME_MODES } = await import('./video/videoModeProfiles.js');
      const { loadMediaModels } = await import('./mediaModels.js');
      const { video } = loadMediaModels();
      for (const entry of [...video.mlx, ...video.cuda]) {
        expect(Object.keys(VIDEO_RUNTIME_MODES), entry.id).toContain(entry.runtime);
      }
    });

    it('is derived on read — never persisted back into the registry file', async () => {
      const { loadMediaModels, getVideoModels } = await import('./mediaModels.js');
      loadMediaModels();
      expect(getVideoModels().every((m) => Array.isArray(m.supportedModes))).toBe(true);
      // A persisted copy would read back as a *declared* list, freezing this
      // install's built-ins against any later correction to VIDEO_RUNTIME_MODES.
      const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
      const mlx = [...onDisk.video.mlx, ...onDisk.video.cuda]
        .find((m) => m.runtime === 'mlx_video');
      expect(mlx.supportedModes).toBeUndefined();
    });

    it('keeps a user entry that declares its own list, and resolves one that does not', async () => {
      const platform = process.platform === 'darwin' ? 'mlx' : 'cuda';
      writeFileSync(registryFile, JSON.stringify({
        video: {
          mlx: [], cuda: [], defaultMlx: 'custom-narrow', defaultCuda: 'custom-narrow',
          [platform]: [
            { id: 'custom-narrow', name: 'Custom', runtime: 'mlx_video', supportedModes: ['text'], source: 'user' },
            { id: 'custom-bare', name: 'Bare', runtime: 'mlx_video', source: 'user' },
          ],
        },
        // Non-empty so the deletion-survives-upgrade union doesn't re-append
        // the built-ins over the two entries under test.
        _shippedDefaults: { video: { mlx: ['custom-narrow', 'custom-bare'], cuda: ['custom-narrow', 'custom-bare'] } },
      }));
      const { getVideoModels } = await import('./mediaModels.js');
      const byId = new Map(getVideoModels().map((m) => [m.id, m]));
      expect(byId.get('custom-narrow').supportedModes).toEqual(['text']);
      expect(byId.get('custom-bare').supportedModes).toEqual(['text', 'image', 'fflf', 'extend']);
    });
  });

  it('hides models with broken === current platform', async () => {
    const here = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const elsewhere = process.platform === 'darwin' ? 'cuda' : 'mlx';
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'works', name: 'Works' },
        { id: 'broken-here', name: 'Broken Here', broken: here },
        { id: 'broken-other', name: 'Broken Elsewhere', broken: elsewhere },
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { getImageModels } = await import('./mediaModels.js');
    const ids = getImageModels().map((m) => m.id);
    expect(ids).toContain('works');
    expect(ids).toContain('broken-other');
    expect(ids).not.toContain('broken-here');
  });

  it('backfills shipped MLX and Gemma pins while preserving forks and explicit revisions', async () => {
    const { getShippedMediaRegistry, loadMediaModels, getTextEncoderSpec } = await import('./mediaModels.js');
    const defaults = getShippedMediaRegistry();
    const { mlx } = defaults.video;
    const { textEncoders } = defaults;
    for (const { repo, revision } of [...mlx, ...textEncoders]) {
      if (repo) expect(revision, repo).toMatch(/^[a-f0-9]{40}$/);
    }
    const withoutRevision = (id) => {
      const { revision: _revision, ...legacy } = mlx.find((model) => model.id === id);
      return legacy;
    };
    const [base, qat, bf16] = textEncoders.map(({ revision: _revision, ...legacy }) => legacy);
    const customRevision = 'a'.repeat(40);
    writeFileSync(registryFile, JSON.stringify({
      ...defaults,
      video: {
        ...defaults.video,
        mlx: [
          withoutRevision('fastmetal_1_3b_qad'),
          { ...withoutRevision('fastmetal_5b_qad'), repo: 'example-org/fastmetal-fork' },
          { ...withoutRevision('fastmetal_14b_qad'), revision: '' },
          { ...withoutRevision('ltx23_dgrauet_q4'), revision: customRevision },
          ...['ltx23_dgrauet_q8', 'ltx23_unified', 'ltx23_distilled_q4'].map(withoutRevision),
        ],
      },
      textEncoders: [base, { ...qat, revision: '' }, { ...bf16, repo: 'example-org/custom-encoder' }],
      selectedTextEncoder: base.id,
    }));
    const reg = loadMediaModels();
    const modelsById = new Map(reg.video.mlx.map((model) => [model.id, model]));
    for (const id of ['fastmetal_1_3b_qad', 'ltx23_dgrauet_q8', 'ltx23_unified', 'ltx23_distilled_q4']) {
      expect(modelsById.get(id).revision).toBe(mlx.find((model) => model.id === id).revision);
    }
    expect(modelsById.get('fastmetal_5b_qad')).toMatchObject({ repo: 'example-org/fastmetal-fork' });
    expect(modelsById.get('fastmetal_5b_qad')).not.toHaveProperty('revision');
    expect(modelsById.get('fastmetal_14b_qad').revision).toBe('');
    expect(modelsById.get('ltx23_dgrauet_q4').revision).toBe(customRevision);
    expect(reg.textEncoders.map((encoder) => encoder.revision)).toEqual([textEncoders[0].revision, '', undefined]);
    expect(getTextEncoderSpec()).toEqual({ repo: base.repo, revision: textEncoders[0].revision });
  });

  it('getTextEncoderRepo prefers existing localPath over repo', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [],
      textEncoders: [
        { id: 'has-local', label: 'L', repo: 'org/repo', revision: 'a'.repeat(40), localPath: tmpDir },
      ],
      selectedTextEncoder: 'has-local',
    }));
    const { getTextEncoderRepo, getTextEncoderSpec } = await import('./mediaModels.js');
    expect(getTextEncoderRepo()).toBe(tmpDir);
    expect(getTextEncoderSpec()).toEqual({ repo: tmpDir, revision: null });
  });

  it('getTextEncoderRepo falls back to repo when localPath does not exist', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'org/repo', localPath: '/definitely/not/existing/12345' }],
      selectedTextEncoder: 't',
    }));
    const { getTextEncoderRepo } = await import('./mediaModels.js');
    expect(getTextEncoderRepo()).toBe('org/repo');
  });

  it('falls back to defaults on malformed JSON without crashing', async () => {
    writeFileSync(registryFile, '{ this is not valid json');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    expect(reg.video).toBeDefined();
    expect(reg.selectedTextEncoder).toBe('gemma-bf16');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to load'));
    logSpy.mockRestore();
  });

  it('caches the registry across calls (no repeat parse)', async () => {
    const { loadMediaModels } = await import('./mediaModels.js');
    const first = loadMediaModels();
    writeFileSync(registryFile, JSON.stringify({ ...first, selectedTextEncoder: 'gemma-4bit' }));
    const second = loadMediaModels();
    expect(second.selectedTextEncoder).toBe(first.selectedTextEncoder);
  });

  it('getDefaultVideoModelId returns the per-platform default', async () => {
    const { getDefaultVideoModelId } = await import('./mediaModels.js');
    const id = getDefaultVideoModelId();
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);
  });

  it('getDefaultVideoModelId falls back to an offered model before an installed-only one', async () => {
    const platformKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = process.platform === 'darwin' ? 'cuda' : 'mlx';
    writeFileSync(registryFile, JSON.stringify({
      video: {
        mlx: [],
        cuda: [],
        [platformKey]: [
          { id: 'fastmetal_1_3b_qad', name: 'Installed-only', repo: 'FastVideo/FastMetal-1.3B-QAD' },
          { id: 'offered', name: 'Offered' },
        ],
        [otherKey]: [],
        defaultMlx: 'nonexistent-typo',
        defaultCuda: 'nonexistent-typo',
      },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { getDefaultVideoModelId } = await import('./mediaModels.js');
    expect(getDefaultVideoModelId()).toBe('offered');
    logSpy.mockRestore();
  });

  it('moves a persisted default that still names the old shipped FastMetal default to LTX-2.5', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { defaultMlx: 'fastmetal_5b_qad' },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { loadMediaModels } = await import('./mediaModels.js');
    expect(loadMediaModels().video.defaultMlx).toBe('ltx25_mlx_q8');
  });

  it('normalizes a registry missing the video key without crashing consumers', async () => {
    // Simulates a user editing media-models.json down to just textEncoders.
    // Without normalization, getVideoModels() / buildAppModels() would throw
    // at module import-time and take down the server.
    writeFileSync(registryFile, JSON.stringify({
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { loadMediaModels, getVideoModels, getDefaultVideoModelId } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    expect(reg.video).toBeDefined();
    expect(Array.isArray(reg.video.mlx)).toBe(true);
    expect(Array.isArray(reg.video.cuda)).toBe(true);
    expect(getVideoModels().length).toBeGreaterThan(0);
    expect(typeof getDefaultVideoModelId()).toBe('string');
  });

  it('coerces wrong-type fields back to defaults', async () => {
    // Parseable JSON but with non-array values where the consumers expect
    // arrays — without coercion, getImageModels()/getVideoModels() throw at
    // module import-time.
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: 'ltx', cuda: { id: 'oops' } },
      image: {},
      textEncoders: 'gemma',
      selectedTextEncoder: 'gemma-bf16',
    }));
    const { loadMediaModels, getVideoModels, getImageModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    expect(Array.isArray(reg.video.mlx)).toBe(true);
    expect(Array.isArray(reg.video.cuda)).toBe(true);
    expect(Array.isArray(reg.image)).toBe(true);
    expect(Array.isArray(reg.textEncoders)).toBe(true);
    expect(() => getVideoModels()).not.toThrow();
    expect(() => getImageModels()).not.toThrow();
  });

  it('normalizes an empty object registry by merging defaults', async () => {
    writeFileSync(registryFile, JSON.stringify({}));
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    expect(reg.video.defaultMlx).toBeDefined();
    expect(reg.textEncoders.length).toBeGreaterThan(0);
  });

  it('getDefaultVideoModelId falls back to first available when configured id is unknown', async () => {
    const platformKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = process.platform === 'darwin' ? 'cuda' : 'mlx';
    writeFileSync(registryFile, JSON.stringify({
      video: {
        mlx: [],
        cuda: [],
        [platformKey]: [
          { id: 'real-model', name: 'Real' },
          { id: 'other', name: 'Other' },
        ],
        [otherKey]: [],
        defaultMlx: 'nonexistent-typo',
        defaultCuda: 'nonexistent-typo',
      },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { getDefaultVideoModelId } = await import('./mediaModels.js');
    expect(getDefaultVideoModelId()).toBe('real-model');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('falling back'));
    logSpy.mockRestore();
  });

  it('getTextEncoderRepo falls back when entry has no repo string', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [],
      textEncoders: [{ id: 't', label: 't' }], // no repo field
      selectedTextEncoder: 't',
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { getTextEncoderRepo } = await import('./mediaModels.js');
    const repo = getTextEncoderRepo();
    expect(typeof repo).toBe('string');
    expect(repo.length).toBeGreaterThan(0);
    logSpy.mockRestore();
  });

  it('falls back to defaults when registry file read fails (e.g., permissions)', async () => {
    // Point at a path that exists as a directory — readFileSync will throw
    // EISDIR rather than parse-fail, exercising the read error path.
    process.env.PORTOS_MEDIA_MODELS_FILE = tmpDir;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    expect(reg.video).toBeDefined();
    expect(reg.selectedTextEncoder).toBe('gemma-bf16');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to load'));
    logSpy.mockRestore();
  });

  it('getDefaultVideoModelId skips broken-on-platform models when falling back', async () => {
    const platformKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const here = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = process.platform === 'darwin' ? 'cuda' : 'mlx';
    writeFileSync(registryFile, JSON.stringify({
      video: {
        mlx: [],
        cuda: [],
        [platformKey]: [
          { id: 'broken-here', name: 'Broken', broken: here },
          { id: 'works', name: 'Works' },
        ],
        [otherKey]: [],
        defaultMlx: 'broken-here',
        defaultCuda: 'broken-here',
      },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { getDefaultVideoModelId } = await import('./mediaModels.js');
    expect(getDefaultVideoModelId()).toBe('works');
    logSpy.mockRestore();
  });

  // _shippedDefaults — editable-registry contract tests

  it('keeps the pre-ledger video baseline fixed across catalog changes', async () => {
    const { BOOTSTRAP_VIDEO_BASELINE_IDS } = await import('./mediaModels/upgrades.js');
    expect(BOOTSTRAP_VIDEO_BASELINE_IDS).toEqual({
      mlx: [
        'ltx23_unified',
        'ltx23_distilled_q4',
        'ltx23_dgrauet_q4',
        'ltx23_dgrauet_q8',
        'ltx25_mlx_q8',
        'minimax_h3_8bit',
        'minimax_h3_6bit',
        'minimax_h3_4bit',
        'minimax_h3_ref2va_8bit',
        'wan22_ti2v_5b',
        'wan22_t2v_a14b',
        'wan22_i2v_a14b',
        'wan22_t2v_a14b_lightning',
        'wan22_i2v_a14b_lightning',
        'fastmetal_1_3b_qad',
        'fastmetal_5b_qad',
        'fastmetal_14b_qad',
        'fasth3_dense_datafree_int8',
        'fasth3_dense_datafree_int6',
        'fasth3_dense_datafree_int4',
        'fasth3_v2_int8',
        'fasth3_v2_int6',
        'fasth3_omni_int6',
        'fasth3_dense_datafree_mlx_int4',
      ],
      cuda: [
        'ltx_video',
        'ltx25_cuda_distilled',
        'wan22_cuda_ti2v_5b',
        'minimax_h3_cuda',
      ],
    });
    expect(Object.isFrozen(BOOTSTRAP_VIDEO_BASELINE_IDS)).toBe(true);
    expect(Object.isFrozen(BOOTSTRAP_VIDEO_BASELINE_IDS.mlx)).toBe(true);
    expect(Object.isFrozen(BOOTSTRAP_VIDEO_BASELINE_IDS.cuda)).toBe(true);
  });

  it.each([
    ['mlx', 'ltx23_unified', 'ltx23_distilled_q4'],
    ['cuda', 'ltx_video', 'ltx25_cuda_distilled'],
  ])('appends and persists a new %s model during ledger bootstrap', async (bucket, keptId, removedId) => {
    const newId = 'future_shipped_model';
    const keptModel = getShippedMediaRegistry().video[bucket].find(({ id }) => id === keptId);
    writeFileSync(registryFile, JSON.stringify({ video: { [bucket]: [keptModel] } }));
    vi.doMock('./mediaModels/catalogDefaults.js', async (importOriginal) => {
      const catalog = await importOriginal();
      const defaults = catalog.DEFAULT_REGISTRY;
      return {
        ...catalog,
        DEFAULT_REGISTRY: {
          ...defaults,
          video: {
            ...defaults.video,
            [bucket]: [...defaults.video[bucket], { ...keptModel, id: newId }],
          },
        },
      };
    });

    try {
      const { loadMediaModels, reloadMediaModels } = await import('./mediaModels.js');
      expect(loadMediaModels().video[bucket].map(({ id }) => id)).toEqual([keptId, newId]);

      const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
      expect(onDisk.video[bucket].map(({ id }) => id)).toEqual([keptId, newId]);
      expect(onDisk._shippedDefaults.video[bucket]).toContain(removedId);
      expect(onDisk._shippedDefaults.video[bucket].filter((id) => id === newId)).toEqual([newId]);
      expect(reloadMediaModels().video[bucket].map(({ id }) => id)).toEqual([keptId, newId]);
    } finally {
      vi.doUnmock('./mediaModels/catalogDefaults.js');
    }
  });

  it('fresh install: all default video models present; _shippedDefaults populated', async () => {
    // No file exists yet → seedIfMissing writes DEFAULT_REGISTRY, then
    // normalizeRegistry runs over it and sets _shippedDefaults.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    // All built-in MLX models should be present
    const { DEFAULT_VIDEO_MODEL_IDS } = await import('./mediaModels.js').then(async (m) => {
      // We don't export the ids directly, so read them from the registry itself
      const r = m.loadMediaModels();
      return { DEFAULT_VIDEO_MODEL_IDS: r.video.mlx.map((e) => e.id) };
    });
    for (const id of DEFAULT_VIDEO_MODEL_IDS) {
      expect(reg.video.mlx.some((e) => e.id === id)).toBe(true);
    }
    // _shippedDefaults should be populated
    expect(reg._shippedDefaults?.video?.mlx?.length).toBeGreaterThan(0);
    // Disk should now contain _shippedDefaults
    const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
    expect(onDisk._shippedDefaults?.video?.mlx?.length).toBeGreaterThan(0);
    logSpy.mockRestore();
  });

  // Retirement has to bite at LOAD, not only in the migration: the registry is
  // cached at import time (before bootstrapServices runs migrations) and
  // persistRegistry writes the whole cached object back on the next edit, so a
  // migration-only retirement is undone by the boot that applied it.
  describe('retired video models', () => {
    const RETIRED_ID = 'ltx2_unified';
    const SHIPPED_REPO = 'notapalindrome/ltx2-mlx-av';

    // _shippedDefaults claims every current built-in so appendNewlyShippedEntries
    // adds nothing — these cases are about what the load REMOVES, and an
    // "everything else is new" fixture would bury it under a dozen appends.
    const shippedMlxIds = getShippedMediaRegistry()
      .video.mlx.map((e) => e.id).concat(RETIRED_ID);

    const writeRegistry = (mlx, defaultMlx = 'ltx23_distilled_q4') => writeFileSync(
      registryFile,
      JSON.stringify({
        video: { mlx, cuda: [], defaultMlx, defaultCuda: 'ltx_video' },
        image: [],
        textEncoders: [{ id: 't', label: 't', repo: 'r' }],
        selectedTextEncoder: 't',
        _shippedDefaults: { video: { mlx: shippedMlxIds, cuda: [] } },
      }),
    );
    const retiredEntry = (repo = SHIPPED_REPO) => ({
      id: RETIRED_ID, name: 'LTX-2 Unified', repo, runtime: 'mlx_video', steps: 30, guidance: 3.0,
    });
    const survivor = { id: 'ltx23_distilled_q4', name: 'LTX-2.3 Q4', repo: 'notapalindrome/ltx23-mlx-av-q4', runtime: 'mlx_video', steps: 25, guidance: 3.0 };

    it('drops a persisted entry that still points at the shipped repo', async () => {
      writeRegistry([retiredEntry(), survivor]);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { loadMediaModels } = await import('./mediaModels.js');
      expect(loadMediaModels().video.mlx.map((e) => e.id)).toEqual(['ltx23_distilled_q4']);
      logSpy.mockRestore();
    });

    // The fork is the escape hatch: a user who re-pointed the entry owns it.
    it('keeps an entry the user re-pointed at another repo', async () => {
      writeRegistry([retiredEntry('example-org/ltx2-fork'), survivor]);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { loadMediaModels } = await import('./mediaModels.js');
      expect(loadMediaModels().video.mlx.map((e) => e.id)).toContain(RETIRED_ID);
      logSpy.mockRestore();
    });

    it('repoints a default that named the retired model at its replacement', async () => {
      writeRegistry([retiredEntry(), survivor], RETIRED_ID);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { loadMediaModels, getDefaultVideoModelId } = await import('./mediaModels.js');
      expect(loadMediaModels().video.defaultMlx).toBe('ltx23_distilled_q4');
      // Pinned rather than skipped off-Darwin: the repointed default lives in the
      // MLX bucket, which only a Mac resolves — pinning runs the assertion on
      // every runner instead of silently skipping it on the Linux one.
      const restore = pinPlatform('darwin');
      try {
        expect(getDefaultVideoModelId()).toBe('ltx23_distilled_q4');
      } finally {
        restore();
      }
      logSpy.mockRestore();
    });

    it('leaves the default alone when the fork kept the retired entry', async () => {
      writeRegistry([retiredEntry('example-org/ltx2-fork'), survivor], RETIRED_ID);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { loadMediaModels } = await import('./mediaModels.js');
      expect(loadMediaModels().video.defaultMlx).toBe(RETIRED_ID);
      logSpy.mockRestore();
    });

    it('leaves the stale default alone when the replacement is gone too', async () => {
      writeRegistry([retiredEntry()], RETIRED_ID);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { loadMediaModels } = await import('./mediaModels.js');
      // Nothing left to name — getDefaultVideoModelId's "unknown default →
      // first available" warning is the honest outcome.
      expect(loadMediaModels().video.defaultMlx).toBe(RETIRED_ID);
      logSpy.mockRestore();
    });

    it('does not re-add the retired model as a newly-shipped built-in', async () => {
      writeRegistry([survivor]);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { loadMediaModels } = await import('./mediaModels.js');
      expect(loadMediaModels().video.mlx.some((e) => e.id === RETIRED_ID)).toBe(false);
      logSpy.mockRestore();
    });
  });

  // Like retirement, migration 267's H3 upgrade must also happen at LOAD:
  // routes cache this registry before bootstrap migrations run, and mutators
  // persist the cached object wholesale later in the same boot.
  describe('MiniMax H3 output-control upgrade', () => {
    const OLD_FRAMES = [124, 141, 158, 175, 192, 209, 226, 243, 260, 277, 294, 311, 328, 345, 362];
    const shippedMlxIds = getShippedMediaRegistry()
      .video.mlx.map((entry) => entry.id);
    const legacyH3 = (extra = {}) => ({
      id: 'minimax_h3_8bit',
      name: 'MiniMax H3',
      repo: 'pipenetwork/MiniMax-H3-MLX-8bit',
      runtime: 'minimax_h3',
      defaultFrames: 124,
      frameOptions: [...OLD_FRAMES],
      steps: 8,
      guidance: 0,
      ...extra,
    });
    const writeRegistry = (entry) => writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [entry], cuda: [], defaultMlx: entry.id, defaultCuda: 'ltx_video' },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: { video: { mlx: shippedMlxIds, cuda: [] } },
    }));

    it('upgrades the cached legacy shipped row before migrations run', async () => {
      writeRegistry(legacyH3());
      const { loadMediaModels } = await import('./mediaModels.js');
      const entry = loadMediaModels().video.mlx[0];
      expect(entry).toMatchObject({
        defaultWidth: 1344,
        defaultHeight: 768,
        resolutionStep: 32,
      });
      expect(entry.frameOptions[0]).toBe(107);
      expect(entry.steps).toBe(9);
      expect(entry.samplerNote).toContain('9-point sigma schedule (8 DiT forwards)');
      expect(entry.resolutionOptions).toContainEqual({
        label: '1536x672 (21:9 H3 native)', w: 1536, h: 672,
      });
    });

    it('preserves a repointed row and a partial custom geometry contract', async () => {
      writeRegistry(legacyH3({ repo: 'example-org/h3-fork' }));
      let module = await import('./mediaModels.js');
      expect(module.loadMediaModels().video.mlx[0]).not.toHaveProperty('defaultWidth');

      vi.resetModules();
      writeRegistry(legacyH3({ resolutionStep: 64 }));
      module = await import('./mediaModels.js');
      const entry = module.loadMediaModels().video.mlx[0];
      expect(entry.resolutionStep).toBe(64);
      expect(entry).not.toHaveProperty('resolutionOptions');
    });
  });

  it('user-deleted built-in video model is NOT re-added on subsequent load', async () => {
    const platformKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = process.platform === 'darwin' ? 'cuda' : 'mlx';
    // Simulate a registry that already has _shippedDefaults (post-bootstrap)
    // but is missing one model the user deleted. The id MUST still be a current
    // built-in — a retired one would pass this assertion for the wrong reason
    // (nothing re-adds a model that left DEFAULT_REGISTRY).
    const deletedId = 'ltx23_dgrauet_q8';
    const remainingMlx = [
      { id: 'ltx23_unified', name: 'LTX-2.3 Unified Beta (~48 GB)', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
      { id: 'ltx23_distilled_q4', name: 'LTX-2.3 Distilled Q4 (~22 GB)', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
      { id: 'ltx23_dgrauet_q4', name: 'LTX-2.3 dgrauet Q4', runtime: 'ltx2', steps: 8, guidance: 3.0 },
    ];
    const shippedMlxIds = [deletedId, ...remainingMlx.map((e) => e.id)];
    writeFileSync(registryFile, JSON.stringify({
      video: {
        [platformKey]: platformKey === 'mlx' ? remainingMlx : [{ id: 'ltx_video', name: 'LTX', runtime: 'mlx_video', steps: 25, guidance: 3.0 }],
        [otherKey]: [],
        defaultMlx: 'ltx23_distilled_q4',
        defaultCuda: 'ltx_video',
      },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: {
          mlx: shippedMlxIds,
          cuda: ['ltx_video'],
        },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    // The deleted model must NOT be back
    expect(reg.video.mlx.some((e) => e.id === deletedId)).toBe(false);
    // The shipped id must still be tracked
    expect(reg._shippedDefaults.video.mlx).toContain(deletedId);
    logSpy.mockRestore();
  });

  it('new built-in id not in _shippedDefaults is added AND recorded', async () => {
    const platformKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = process.platform === 'darwin' ? 'cuda' : 'mlx';
    // Simulate a registry that pre-dates a newly-shipped model: _shippedDefaults
    // exists but does NOT include 'ltx23_dgrauet_q8' (as if it shipped later).
    const existingMlx = [
      { id: 'ltx23_unified', name: 'LTX-2.3 Unified', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
      { id: 'ltx23_distilled_q4', name: 'LTX-2.3 Q4', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
      { id: 'ltx23_dgrauet_q4', name: 'LTX-2.3 dgrauet Q4', runtime: 'ltx2', steps: 8, guidance: 3.0 },
    ];
    // _shippedDefaults does NOT include ltx23_dgrauet_q8
    const shippedMlxIds = existingMlx.map((e) => e.id);
    writeFileSync(registryFile, JSON.stringify({
      video: {
        [platformKey]: platformKey === 'mlx' ? existingMlx : [{ id: 'ltx_video', name: 'LTX', runtime: 'mlx_video', steps: 25, guidance: 3.0 }],
        [otherKey]: [],
        defaultMlx: 'ltx23_distilled_q4',
        defaultCuda: 'ltx_video',
      },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: {
          mlx: shippedMlxIds,
          cuda: ['ltx_video'],
        },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    // ltx23_dgrauet_q8 is a current DEFAULT_REGISTRY entry not yet shipped →
    // should be added to the user's list
    expect(reg.video.mlx.some((e) => e.id === 'ltx23_dgrauet_q8')).toBe(true);
    expect(reg.video.mlx.some((e) => e.id === 'minimax_h3_8bit')).toBe(true);
    // And should now be recorded in _shippedDefaults
    expect(reg._shippedDefaults.video.mlx).toContain('ltx23_dgrauet_q8');
    expect(reg._shippedDefaults.video.mlx).toContain('minimax_h3_8bit');
    // Persisted to disk
    const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
    expect(onDisk._shippedDefaults.video.mlx).toContain('ltx23_dgrauet_q8');
    logSpy.mockRestore();
  });

  // Image-side _shippedDefaults — same contract as video, but tracked as a
  // single list (image entries are platform-agnostic).

  it('fresh install: z-image and flux2 entries seeded; _shippedDefaults.image populated', async () => {
    const { loadMediaModels, getImageModels } = await import('./mediaModels.js');
    loadMediaModels();
    const ids = getImageModels().map((m) => m.id);
    expect(ids).toContain('z-image-turbo-bf16');
    expect(ids).toContain('flux2-klein-4b');
    // Quantized z-image stub is gated off behind broken:true until the user
    // fills in a community repo, so it shouldn't appear in the platform list.
    expect(ids).not.toContain('z-image-turbo-quant');
    const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
    expect(onDisk._shippedDefaults?.image?.list?.length).toBeGreaterThan(0);
    expect(onDisk._shippedDefaults.image.list).toContain('z-image-turbo-bf16');
  });

  // editOnly — backfilled like cfgDisabled so the route/UI can reject a
  // text-only render against a pipeline that requires a source image.

  it('fresh install: qwen-image-edit ships with editOnly: true', async () => {
    const { loadMediaModels, getImageModels, isEditOnly } = await import('./mediaModels.js');
    loadMediaModels();
    const qwenEdit = getImageModels().find((m) => m.id === 'qwen-image-edit');
    expect(qwenEdit).toBeDefined();
    expect(qwenEdit.editOnly).toBe(true);
    expect(isEditOnly(qwenEdit)).toBe(true);
    // The plain text-to-image qwen entry must NOT be flagged edit-only.
    const qwen = getImageModels().find((m) => m.id === 'qwen-image');
    expect(isEditOnly(qwen)).toBe(false);
  });

  it('backfills editOnly onto a pre-flag qwen-image-edit entry (no migration needed)', async () => {
    // Simulate an install that stored qwen-image-edit before the editOnly flag
    // existed — the entry lacks the field entirely.
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'qwen-image-edit', name: 'Qwen-Image-Edit', runner: 'qwen', repo: 'Qwen/Qwen-Image-Edit', pipelineClass: 'QwenImageEditPipeline', steps: 30, guidance: 4 },
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { getImageModels } = await import('./mediaModels.js');
    const qwenEdit = getImageModels().find((m) => m.id === 'qwen-image-edit');
    expect(qwenEdit.editOnly).toBe(true);
  });

  it('preserves an explicit editOnly: false user override', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'qwen-image-edit', name: 'Qwen-Image-Edit', runner: 'qwen', repo: 'Qwen/Qwen-Image-Edit', pipelineClass: 'QwenImageEditPipeline', steps: 30, guidance: 4, editOnly: false },
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { getImageModels } = await import('./mediaModels.js');
    const qwenEdit = getImageModels().find((m) => m.id === 'qwen-image-edit');
    expect(qwenEdit.editOnly).toBe(false);
  });

  // kvRepo — bf16 multi-reference editing loads the `-kv` sibling repo. Backfilled
  // at load like cfgDisabled/editOnly, plus a durable migration (064).

  it('fresh install: flux2-klein-9b-bf16 ships with kvRepo set to the kv sibling repo', async () => {
    const { loadMediaModels, getImageModels } = await import('./mediaModels.js');
    loadMediaModels();
    const bf16 = getImageModels().find((m) => m.id === 'flux2-klein-9b-bf16');
    expect(bf16).toBeDefined();
    expect(bf16.kvRepo).toBe('black-forest-labs/FLUX.2-klein-9B-kv');
  });

  it('backfills kvRepo onto a pre-flag flux2-klein-9b-bf16 entry (no migration needed)', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'flux2-klein-9b-bf16', name: 'Flux 2 Klein 9B (bf16)', runner: 'flux2', quantization: 'none', repo: 'black-forest-labs/FLUX.2-klein-9B', steps: 20, guidance: 3.5 },
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { getImageModels } = await import('./mediaModels.js');
    const bf16 = getImageModels().find((m) => m.id === 'flux2-klein-9b-bf16');
    expect(bf16.kvRepo).toBe('black-forest-labs/FLUX.2-klein-9B-kv');
  });

  it('preserves an explicit kvRepo user override (including empty-string clear)', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'flux2-klein-9b-bf16', name: 'Flux 2 Klein 9B (bf16)', runner: 'flux2', quantization: 'none', repo: 'black-forest-labs/FLUX.2-klein-9B', steps: 20, guidance: 3.5, kvRepo: '' },
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { getImageModels } = await import('./mediaModels.js');
    const bf16 = getImageModels().find((m) => m.id === 'flux2-klein-9b-bf16');
    expect(bf16.kvRepo).toBe('');
  });

  it('does NOT inject kvRepo when repo points at a fork (fork-preservation, mirrors migration 064)', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'flux2-klein-9b-bf16', name: 'Flux 2 Klein 9B (bf16)', runner: 'flux2', quantization: 'none', repo: 'my-fork/FLUX.2-klein-9B', steps: 20, guidance: 3.5 },
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
    }));
    const { getImageModels } = await import('./mediaModels.js');
    const bf16 = getImageModels().find((m) => m.id === 'flux2-klein-9b-bf16');
    expect('kvRepo' in bf16).toBe(false);
  });

  // FLUX.2 immutable commit pins (#18292): shipped entries carry 40-hex SHAs, persisted
  // entries get them backfilled only while the repo is still the shipped one.
  const SHA = /^[0-9a-f]{40}$/;
  const writeImageRegistry = (image) => writeFileSync(registryFile, JSON.stringify({
    video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
    image,
    textEncoders: [{ id: 't', label: 't', repo: 'r' }],
    selectedTextEncoder: 't',
  }));

  it('fresh install: every shipped FLUX.2 repo is pinned to a 40-hex commit', async () => {
    const { loadMediaModels, getImageModels } = await import('./mediaModels.js');
    loadMediaModels();
    const flux2 = getImageModels().filter((m) => m.runner === 'flux2');
    expect(flux2).toHaveLength(4);
    for (const m of flux2) {
      expect(m.revision).toMatch(SHA);
      if (m.tokenizerRepo) expect(m.tokenizerRevision).toMatch(SHA);
      if (m.basePipelineRepo) expect(m.basePipelineRevision).toMatch(SHA);
      if (m.kvRepo) expect(m.kvRevision).toMatch(SHA);
    }
  });

  it('backfills revisions onto persisted unpinned shipped FLUX.2 entries', async () => {
    writeImageRegistry([
      { id: 'flux2-klein-4b-int8', runner: 'flux2', quantization: 'int8', repo: 'aydin99/FLUX.2-klein-4B-int8', basePipelineRepo: 'black-forest-labs/FLUX.2-klein-4B', steps: 8, guidance: 3.5 },
    ]);
    const { getImageModels } = await import('./mediaModels.js');
    const m = getImageModels().find((x) => x.id === 'flux2-klein-4b-int8');
    expect(m.revision).toMatch(SHA);
    expect(m.basePipelineRevision).toMatch(SHA);
  });

  it('does not pin forks or overwrite explicit revisions', async () => {
    writeImageRegistry([
      { id: 'flux2-klein-4b', runner: 'flux2', quantization: 'sdnq', repo: 'my-fork/FLUX.2-klein-4B-sdnq', tokenizerRepo: 'black-forest-labs/FLUX.2-klein-4B', tokenizerRevision: 'main', steps: 8, guidance: 3.5 },
      { id: 'flux2-klein-9b-bf16', runner: 'flux2', quantization: 'none', repo: 'black-forest-labs/FLUX.2-klein-9B', revision: '', steps: 20, guidance: 3.5 },
    ]);
    const { getImageModels } = await import('./mediaModels.js');
    const fork = getImageModels().find((x) => x.id === 'flux2-klein-4b');
    expect('revision' in fork).toBe(false);
    expect(fork.tokenizerRevision).toBe('main');
    const bf16 = getImageModels().find((x) => x.id === 'flux2-klein-9b-bf16');
    expect(bf16.revision).toBe('');
  });

  it('fresh install: every shipped diffusers-runner repo (and HiDream text encoder) is pinned to a 40-hex commit', async () => {
    const { loadMediaModels, getImageModels } = await import('./mediaModels.js');
    loadMediaModels();
    const diffusers = getImageModels().filter((m) => ['hidream', 'qwen', 'z-image', 'ernie'].includes(m.runner));
    expect(diffusers.map((m) => m.id).sort()).toEqual([
      'ernie-image', 'ernie-image-turbo', 'hidream-i1-fast', 'hidream-i1-full',
      'qwen-image', 'qwen-image-2.1', 'qwen-image-edit', 'z-image-turbo-bf16',
    ]);
    for (const m of diffusers) {
      expect(m.revision).toMatch(SHA);
      if (m.textEncoderRepo) expect(m.textEncoderRevision).toMatch(SHA);
    }
  });

  it('backfills diffusers revisions onto persisted shipped entries but leaves forks and explicit revisions alone', async () => {
    writeImageRegistry([
      { id: 'hidream-i1-full', runner: 'hidream', repo: 'HiDream-ai/HiDream-I1-Full', textEncoderRepo: 'meta-llama/Meta-Llama-3.1-8B-Instruct', steps: 50, guidance: 5 },
      { id: 'qwen-image', runner: 'qwen', repo: 'my-fork/Qwen-Image', steps: 30, guidance: 4 },
      { id: 'ernie-image', runner: 'ernie', repo: 'baidu/ERNIE-Image', revision: 'main', steps: 50, guidance: 4 },
    ]);
    const { getImageModels } = await import('./mediaModels.js');
    const byId = Object.fromEntries(getImageModels().map((m) => [m.id, m]));
    expect(byId['hidream-i1-full'].revision).toMatch(SHA);
    expect(byId['hidream-i1-full'].textEncoderRevision).toMatch(SHA);
    expect('revision' in byId['qwen-image']).toBe(false);
    expect(byId['ernie-image'].revision).toBe('main');
  });

  it('existing install without _shippedDefaults.image gains the new z-image entries on upgrade', async () => {
    // Simulate a pre-z-image registry: only flux2 and Flux 1 entries, no
    // _shippedDefaults.image at all.
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'dev', name: 'Flux 1 Dev', steps: 20, guidance: 3.5 },
        { id: 'schnell', name: 'Flux 1 Schnell', steps: 4, guidance: 0 },
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: { video: { mlx: [], cuda: [] } }, // image key missing
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels, getImageModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    const ids = getImageModels().map((m) => m.id);
    // New z-image entry must be present after upgrade
    expect(ids).toContain('z-image-turbo-bf16');
    // Pre-existing user entries preserved
    expect(ids).toContain('dev');
    expect(ids).toContain('schnell');
    // _shippedDefaults.image written out
    expect(reg._shippedDefaults.image.list).toContain('z-image-turbo-bf16');
    expect(reg._shippedDefaults.image.list).toContain('dev');
    const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
    expect(onDisk._shippedDefaults.image.list).toContain('z-image-turbo-bf16');
    logSpy.mockRestore();
  });

  it('user deletion of z-image entry survives next load', async () => {
    // _shippedDefaults.image already records z-image-turbo-bf16, but the user
    // has removed it from their image list.
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'dev', name: 'Flux 1 Dev', steps: 20, guidance: 3.5 },
        // z-image-turbo-bf16 deliberately absent
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: { mlx: [], cuda: [] },
        image: { list: ['dev', 'z-image-turbo-bf16', 'flux2-klein-4b', 'flux2-klein-9b', 'flux2-klein-4b-int8', 'schnell', 'z-image-turbo-quant'] },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels, getImageModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    const ids = getImageModels().map((m) => m.id);
    expect(ids).not.toContain('z-image-turbo-bf16');
    // Still recorded in _shippedDefaults so subsequent loads also honour the deletion
    expect(reg._shippedDefaults.image.list).toContain('z-image-turbo-bf16');
    logSpy.mockRestore();
  });

  it('user deletes a model that was newly added; deletion survives next load', async () => {
    const platformKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = process.platform === 'darwin' ? 'cuda' : 'mlx';
    // _shippedDefaults includes ltx23_dgrauet_q8 (it was added in a prior
    // load), but the user has now removed it from their video list.
    const userMlx = [
      { id: 'ltx23_unified', name: 'LTX-2.3 Unified', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
      { id: 'ltx23_distilled_q4', name: 'LTX-2.3 Q4', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
      { id: 'ltx23_dgrauet_q4', name: 'LTX-2.3 dgrauet Q4', runtime: 'ltx2', steps: 8, guidance: 3.0 },
      // ltx23_dgrauet_q8 intentionally absent
    ];
    const shippedMlxIds = [...userMlx.map((e) => e.id), 'ltx23_dgrauet_q8'];
    writeFileSync(registryFile, JSON.stringify({
      video: {
        [platformKey]: platformKey === 'mlx' ? userMlx : [{ id: 'ltx_video', name: 'LTX', runtime: 'mlx_video', steps: 25, guidance: 3.0 }],
        [otherKey]: [],
        defaultMlx: 'ltx23_distilled_q4',
        defaultCuda: 'ltx_video',
      },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: {
          mlx: shippedMlxIds,
          cuda: ['ltx_video'],
        },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    // Deletion must be respected — model NOT re-added
    expect(reg.video.mlx.some((e) => e.id === 'ltx23_dgrauet_q8')).toBe(false);
    // The id stays in _shippedDefaults so future loads also honour the deletion
    expect(reg._shippedDefaults.video.mlx).toContain('ltx23_dgrauet_q8');
    logSpy.mockRestore();
  });

  // _shippedDefaults ↔ image[] drift — surfaced as a loud warning at boot.
  // The deletion-survives-upgrade contract means any built-in in
  // `_shippedDefaults` AND in DEFAULT_REGISTRY but missing from the user's
  // image[] will never be re-added on its own. The drift was real (a
  // 2026-05-09 install hit it after a partial editor save / write race).

  it('drift warning fires when a shipped built-in is missing from image[]', async () => {
    // _shippedDefaults claims z-image-turbo-bf16 was shipped, but the user's
    // image[] array doesn't have it (and it IS a current DEFAULT_REGISTRY
    // entry, so this is true drift — not a legitimate deletion).
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [
        { id: 'dev', name: 'Flux 1 Dev' },
        // 'z-image-turbo-bf16' deliberately missing
      ],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: { mlx: [], cuda: [] },
        image: { list: ['dev', 'z-image-turbo-bf16'] },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    loadMediaModels();
    const driftCalls = logSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('media-models drift'));
    expect(driftCalls.length).toBeGreaterThan(0);
    expect(driftCalls.some((c) => c.includes('z-image-turbo-bf16'))).toBe(true);
    logSpy.mockRestore();
  });

  it('drift warning does NOT fire for an id no longer in DEFAULT_REGISTRY', async () => {
    // _shippedDefaults includes a legacy id (e.g. an old experimental model
    // that we removed from DEFAULT_REGISTRY) — that's not drift, it's normal
    // upgrade churn. The warning must skip it.
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [{ id: 'dev', name: 'Flux 1 Dev' }],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: { mlx: [], cuda: [] },
        image: { list: ['dev', 'ancient-removed-model'] },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    loadMediaModels();
    const driftCalls = logSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('media-models drift'));
    expect(driftCalls.some((c) => c.includes('ancient-removed-model'))).toBe(false);
    logSpy.mockRestore();
  });

  it('drift warning fires for the video bucket as well as image', async () => {
    const platformKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = process.platform === 'darwin' ? 'cuda' : 'mlx';
    // _shippedDefaults claims ltx23_dgrauet_q4 was shipped (and it IS still
    // in DEFAULT_REGISTRY.video.mlx), but the user's mlx list doesn't
    // have it.
    const driftedId = 'ltx23_dgrauet_q4';
    const userPlatformList = platformKey === 'mlx' ? [
      { id: 'ltx23_unified', name: 'LTX-2.3 Unified', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
      // ltx23_dgrauet_q4 deliberately absent (drift)
    ] : [
      { id: 'ltx_video', name: 'LTX', runtime: 'mlx_video', steps: 25, guidance: 3.0 },
    ];
    writeFileSync(registryFile, JSON.stringify({
      video: {
        [platformKey]: userPlatformList,
        [otherKey]: [],
        defaultMlx: 'ltx23_unified',
        defaultCuda: 'ltx_video',
      },
      image: [],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: {
          mlx: platformKey === 'mlx' ? ['ltx23_unified', driftedId] : [],
          cuda: platformKey === 'cuda' ? ['ltx_video'] : [],
        },
        image: { list: [] },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    loadMediaModels();
    const driftCalls = logSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('media-models drift'));
    // Only assert on mlx to avoid platform divergence in CI — the MLX
    // built-in list is the populated one for both test runs.
    if (platformKey === 'mlx') {
      expect(driftCalls.some((c) => c.includes(driftedId) && c.includes('video.mlx'))).toBe(true);
    }
    logSpy.mockRestore();
  });

  it('isHfRepoId accepts canonical org/name shape and rejects local paths cross-platform', async () => {
    const { isHfRepoId } = await import('./mediaModels.js');
    expect(isHfRepoId('black-forest-labs/FLUX.1-dev')).toBe(true);
    expect(isHfRepoId('mlx-community/gemma-3-12b-it-4bit')).toBe(true);
    // POSIX / home-relative
    expect(isHfRepoId('/usr/local/share/model')).toBe(false);
    expect(isHfRepoId('~/.cache/huggingface/hub')).toBe(false);
    // Windows drive paths — both backslash and forward-slash style.
    // These would silently pass the old `includes('/')` check and trip the
    // download endpoints into treating an LM Studio path as a Hub repo.
    expect(isHfRepoId('C:/Users/foo/model')).toBe(false);
    expect(isHfRepoId('C:\\Users\\foo\\model')).toBe(false);
    expect(isHfRepoId('D:/lmstudio/models')).toBe(false);
    // UNC and other backslash-bearing paths
    expect(isHfRepoId('\\\\server\\share\\model')).toBe(false);
    // Multi-slash shapes are paths, not repo ids
    expect(isHfRepoId('org/name/subdir')).toBe(false);
    // Empty / non-string / non-namespaced legacy bare names
    expect(isHfRepoId('')).toBe(false);
    expect(isHfRepoId(null)).toBe(false);
    expect(isHfRepoId('bare-name')).toBe(false);
  });

  it('does NOT auto-recover the drifted entry (warn loud, but trust the registry on disk)', async () => {
    // Same setup as the first drift test — confirm that the warning does
    // NOT cause normalizeRegistry to silently re-add the missing built-in.
    // Auto-recovery would defeat real deletions.
    writeFileSync(registryFile, JSON.stringify({
      video: { mlx: [], cuda: [], defaultMlx: 'x', defaultCuda: 'x' },
      image: [{ id: 'dev', name: 'Flux 1 Dev' }],
      textEncoders: [{ id: 't', label: 't', repo: 'r' }],
      selectedTextEncoder: 't',
      _shippedDefaults: {
        video: { mlx: [], cuda: [] },
        image: { list: ['dev', 'z-image-turbo-bf16'] },
      },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels, getImageModels } = await import('./mediaModels.js');
    loadMediaModels();
    const ids = getImageModels().map((m) => m.id);
    expect(ids).not.toContain('z-image-turbo-bf16');
    logSpy.mockRestore();
  });
});

describe('user model entry mutators (#2124)', () => {
  const videoEntry = {
    id: 'hf-test-video', name: 'Test Video', repo: 'test/video',
    runtime: 'mlx_video', steps: 25, guidance: 3.0, source: 'user',
  };
  const imageEntry = {
    id: 'hf-test-image', name: 'Test Image', repo: 'test/image',
    runner: 'flux2', steps: 8, guidance: 3.5, source: 'user',
  };

  it('isUserModelEntry distinguishes user from built-in', async () => {
    const { isUserModelEntry } = await import('./mediaModels.js');
    expect(isUserModelEntry({ source: 'user' })).toBe(true);
    expect(isUserModelEntry({})).toBe(false);
    expect(isUserModelEntry({ source: 'trained' })).toBe(false);
  });

  it('adds a user video entry, persists it, and hot-reloads the cache', async () => {
    const { addUserModelEntry, getVideoModels, loadMediaModels } = await import('./mediaModels.js');
    loadMediaModels(); // prime the cache
    await addUserModelEntry(videoEntry, { kind: 'video' });
    // Reads back through the (busted + re-read) cache — no restart needed.
    expect(getVideoModels().some((m) => m.id === 'hf-test-video')).toBe(true);
    // And it's persisted to disk.
    const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
    const inList = [...onDisk.video.mlx, ...onDisk.video.cuda].some((m) => m.id === 'hf-test-video');
    expect(inList).toBe(true);
    // The mutators bypass normalizeRegistry, so the mode backfill has to run
    // here too — otherwise the new model carries no supportedModes and the
    // picker (which no longer reads "absent" as "everything") hides it in every
    // mode until the next restart.
    expect(getVideoModels().find((m) => m.id === 'hf-test-video').supportedModes)
      .toEqual(['text', 'image', 'fflf', 'extend']);
  });

  it('adds a user image entry', async () => {
    const { addUserModelEntry, getImageModels } = await import('./mediaModels.js');
    await addUserModelEntry(imageEntry, { kind: 'image' });
    expect(getImageModels().some((m) => m.id === 'hf-test-image')).toBe(true);
  });

  it('refuses a duplicate id', async () => {
    const { addUserModelEntry } = await import('./mediaModels.js');
    await addUserModelEntry(videoEntry, { kind: 'video' });
    await expect(addUserModelEntry(videoEntry, { kind: 'video' })).rejects.toThrow(/already/i);
  });

  it('rejects a duplicate repo even under a different id', async () => {
    const { addUserModelEntry } = await import('./mediaModels.js');
    await addUserModelEntry(imageEntry, { kind: 'image' }); // repo: test/image
    await expect(addUserModelEntry(
      { ...imageEntry, id: 'hf-different-id' },
      { kind: 'image' },
    )).rejects.toThrow(/already in this install's image registry/i);
  });

  it('conflict-checks only the target platform list, not every list', async () => {
    // A video id present ONLY on the OTHER platform's list must remain addable
    // in the current bucket (shared media-models.json across an MLX and a CUDA box).
    const { loadMediaModels } = await import('./mediaModels.js');
    const reg = loadMediaModels();
    const currentKey = process.platform === 'darwin' ? 'mlx' : 'cuda';
    const otherKey = currentKey === 'mlx' ? 'cuda' : 'mlx';
    reg.video[otherKey] = [...(reg.video[otherKey] || []), { ...videoEntry }];
    writeFileSync(registryFile, JSON.stringify(reg, null, 2) + '\n');
    vi.resetModules();
    const m2 = await import('./mediaModels.js');
    await expect(m2.addUserModelEntry({ ...videoEntry }, { kind: 'video' })).resolves.toBeDefined();
    expect(m2.getVideoModels().some((x) => x.id === videoEntry.id)).toBe(true);
  });

  it('patches a user entry but refuses built-ins', async () => {
    const { addUserModelEntry, patchUserModelEntry, getImageModels } = await import('./mediaModels.js');
    await addUserModelEntry(imageEntry, { kind: 'image' });
    const updated = await patchUserModelEntry('hf-test-image', { name: 'Renamed', steps: 12 });
    expect(updated.name).toBe('Renamed');
    expect(updated.steps).toBe(12);
    expect(getImageModels().find((m) => m.id === 'hf-test-image').name).toBe('Renamed');
    // 'dev' is a shipped built-in
    await expect(patchUserModelEntry('dev', { name: 'Hack' })).rejects.toThrow(/built-in/i);
    await expect(patchUserModelEntry('does-not-exist', { name: 'x' })).rejects.toThrow(/Unknown/i);
  });

  it('removes a user entry but refuses built-ins', async () => {
    const { addUserModelEntry, removeUserModelEntry, getVideoModels } = await import('./mediaModels.js');
    await addUserModelEntry(videoEntry, { kind: 'video' });
    await expect(removeUserModelEntry('hf-test-video')).resolves.toEqual({ ok: true, id: 'hf-test-video' });
    expect(getVideoModels().some((m) => m.id === 'hf-test-video')).toBe(false);
    await expect(removeUserModelEntry('dev')).rejects.toThrow(/built-in/i);
    await expect(removeUserModelEntry('nope')).rejects.toThrow(/Unknown/i);
  });

  it('reloadMediaModels busts the cache', async () => {
    const { loadMediaModels, reloadMediaModels } = await import('./mediaModels.js');
    const first = loadMediaModels();
    const second = loadMediaModels();
    expect(first).toBe(second); // cached identity
    const reloaded = reloadMediaModels();
    expect(reloaded).not.toBe(first); // fresh object after bust
  });
});

// Issue #4142. The catalog used to select `IS_WIN ? video.windows : video.macos`,
// which handed a Linux install the MLX list — every entry on it unrunnable there —
// while the two torch+CUDA entries that DO run on Linux sat in an unreachable
// `windows` list. The axis is the runtime family, so the selector is "is this a
// Mac?" and the buckets are named for what they hold.
describe('video bucket selection is an MLX/CUDA axis, not an OS one', () => {
  let restorePlatform = () => {};
  const asPlatform = (value) => { restorePlatform = pinPlatform(value); };
  afterEach(() => restorePlatform());

  const MLX_ONLY = { id: 'mlx-only', name: 'MLX only', runtime: 'mlx_video', steps: 25, guidance: 3.0 };
  const CUDA_ONLY = { id: 'cuda-only', name: 'CUDA only', runtime: 'minimax_h3_cuda', steps: 8, guidance: 0 };

  // Canonical (post-#4142) and legacy (any registry written before it) spellings
  // of the same two-bucket registry. Both must resolve identically on every
  // platform — the legacy read aliases are the whole compatibility story for
  // installs that upgrade on their own schedule.
  // _shippedDefaults claims every current built-in so appendNewlyShippedEntries
  // adds nothing and each bucket holds exactly the one probe entry.
  const seed = getShippedMediaRegistry();
  const shippedMlx = [...seed.video.mlx.map((m) => m.id), MLX_ONLY.id];
  const shippedCuda = [...seed.video.cuda.map((m) => m.id), CUDA_ONLY.id];
  const shippedImage = seed.image.map((m) => m.id);

  const CANONICAL = {
    video: { mlx: [MLX_ONLY], cuda: [CUDA_ONLY], defaultMlx: MLX_ONLY.id, defaultCuda: CUDA_ONLY.id },
    image: [],
    textEncoders: [{ id: 't', label: 't', repo: 'r' }],
    selectedTextEncoder: 't',
    _shippedDefaults: { video: { mlx: shippedMlx, cuda: shippedCuda }, image: { list: shippedImage } },
  };
  const LEGACY = {
    ...CANONICAL,
    video: { macos: [MLX_ONLY], windows: [CUDA_ONLY], defaultMacos: MLX_ONLY.id, defaultWindows: CUDA_ONLY.id },
    _shippedDefaults: { video: { macos: shippedMlx, windows: shippedCuda }, image: { list: shippedImage } },
  };

  const resolveOn = async (platform, registry) => {
    writeFileSync(registryFile, JSON.stringify(registry));
    asPlatform(platform);
    const { getVideoModels, getDefaultVideoModelId } = await import('./mediaModels.js');
    return { ids: getVideoModels().map((m) => m.id), defaultId: getDefaultVideoModelId() };
  };

  it('routes Linux’s shipped default through the CUDA helper runtime', async () => {
    asPlatform('linux');
    const { getDefaultVideoModelId, getVideoModels } = await import('./mediaModels.js');
    const { routesToWindowsHelper } = await import('../services/videoGen/runtimes.js');
    const model = getVideoModels().find((entry) => entry.id === getDefaultVideoModelId());

    expect(model).toMatchObject({ id: 'ltx_video', runtime: 'cuda_video',
      repo: 'Lightricks/LTX-Video-0.9.5', revision: 'e58e28c39631af4d1468ee57a853764e11c1d37e',
    });
    expect(routesToWindowsHelper(model)).toBe(true);
  });

  it('upgrades a pre-runtime-field LTX entry in the CUDA bucket', async () => {
    const legacyLtx = { id: 'ltx_video', name: 'Legacy LTX', steps: 25, guidance: 3.0 };
    writeFileSync(registryFile, JSON.stringify({
      ...CANONICAL,
      video: { ...CANONICAL.video, cuda: [legacyLtx], defaultCuda: legacyLtx.id },
    }));
    asPlatform('linux');
    const { getVideoModels } = await import('./mediaModels.js');
    expect(getVideoModels().find((entry) => entry.id === legacyLtx.id)).toMatchObject({
      ...legacyLtx, runtime: 'cuda_video',
      repo: 'Lightricks/LTX-Video-0.9.5', revision: 'e58e28c39631af4d1468ee57a853764e11c1d37e',
    });
  });

  it.each([
    { repo: 'example-org/ltx-fork' },
    { repo: 'Lightricks/LTX-Video-0.9.5', revision: 'b'.repeat(40) },
    { revision: 'c'.repeat(40) },
  ])('preserves an explicit CUDA LTX source (%j)', async (source) => {
    const custom = { id: 'ltx_video', name: 'Custom LTX', runtime: 'cuda_video', ...source };
    writeFileSync(registryFile, JSON.stringify({
      ...CANONICAL, video: { ...CANONICAL.video, cuda: [custom], defaultCuda: custom.id },
    }));
    asPlatform('win32');
    const { getVideoModels } = await import('./mediaModels.js');
    const model = getVideoModels().find((entry) => entry.id === custom.id);
    expect(model).toMatchObject({ ...custom, repo: source.repo || 'Lightricks/LTX-Video-0.9.5' });
    expect(model.revision).toBe(source.revision);
  });

  for (const [shape, registry] of [['canonical mlx/cuda keys', CANONICAL], ['legacy macos/windows keys', LEGACY]]) {
    describe(shape, () => {
      it('serves the MLX list on darwin', async () => {
        expect(await resolveOn('darwin', registry)).toEqual({ ids: [MLX_ONLY.id], defaultId: MLX_ONLY.id });
      });

      it('serves the CUDA list on win32', async () => {
        expect(await resolveOn('win32', registry)).toEqual({ ids: [CUDA_ONLY.id], defaultId: CUDA_ONLY.id });
      });

      // The bug: linux used to fall through to the macOS/MLX branch.
      it('serves the CUDA list on linux', async () => {
        expect(await resolveOn('linux', registry)).toEqual({ ids: [CUDA_ONLY.id], defaultId: CUDA_ONLY.id });
      });
    });
  }

  it('normalizes a legacy-keyed registry to the canonical keys on disk', async () => {
    writeFileSync(registryFile, JSON.stringify(LEGACY));
    const { loadMediaModels } = await import('./mediaModels.js');
    loadMediaModels();
    const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
    // Exactly one spelling survives — two would let a hand-edit land on the
    // copy nothing reads.
    expect(Object.keys(onDisk.video).sort()).toEqual(['cuda', 'defaultCuda', 'defaultMlx', 'mlx']);
    expect(onDisk.video.mlx.map((m) => m.id)).toEqual([MLX_ONLY.id]);
    expect(onDisk.video.cuda.map((m) => m.id)).toEqual([CUDA_ONLY.id]);
    expect(onDisk.video.defaultMlx).toBe(MLX_ONLY.id);
    expect(onDisk.video.defaultCuda).toBe(CUDA_ONLY.id);
    expect(Object.keys(onDisk._shippedDefaults.video).sort()).toEqual(['cuda', 'mlx']);
  });

  it('hides an entry whose legacy per-bucket `broken` flag names the active bucket', async () => {
    writeFileSync(registryFile, JSON.stringify({
      ...LEGACY,
      video: { ...LEGACY.video, windows: [{ ...CUDA_ONLY, broken: 'windows' }] },
    }));
    asPlatform('linux');
    const { getVideoModels } = await import('./mediaModels.js');
    expect(getVideoModels()).toEqual([]);
  });

  // The warning tells the user which key to edit, so it has to quote the
  // spelling THEIR file uses — and the two halves can legitimately disagree
  // (migration 242 writes a canonical snapshot onto a legacy-keyed video).
  it('names the on-disk key each half of a mixed-spelling registry actually uses', async () => {
    const driftedId = seed.video.mlx[0].id;
    writeFileSync(registryFile, JSON.stringify({
      ...LEGACY,
      video: { ...LEGACY.video, macos: [MLX_ONLY] },
      _shippedDefaults: { video: { mlx: [...shippedMlx, driftedId], windows: shippedCuda }, image: { list: shippedImage } },
    }));
    asPlatform('darwin');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { loadMediaModels } = await import('./mediaModels.js');
    loadMediaModels();
    const drift = logSpy.mock.calls.map((args) => args.join(' '))
      .filter((line) => line.includes('media-models drift') && line.includes(driftedId));
    logSpy.mockRestore();
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('missing from video.macos[]');
    expect(drift[0]).toContain('delete _shippedDefaults.video.mlx');
  });

  it('adds a user video entry to the bucket this machine actually runs', async () => {
    writeFileSync(registryFile, JSON.stringify(CANONICAL));
    asPlatform('linux');
    const { addUserModelEntry, loadMediaModels } = await import('./mediaModels.js');
    await addUserModelEntry({ id: 'user-cuda', name: 'User', repo: 'example/user', source: 'user' }, { kind: 'video' });
    const reg = loadMediaModels();
    expect(reg.video.cuda.map((m) => m.id)).toContain('user-cuda');
    expect(reg.video.mlx.map((m) => m.id)).not.toContain('user-cuda');
  });
});

// The load-time upgrade chain's ORDER is load-bearing — `upgradeFastMetalDownloadSizes`
// has to precede `applyVideoDisclosures` (which only fills an ABSENT disclosure), and
// `dropRetiredEntries` has to run first so a withdrawn model is not decorated on its
// way out. Pinning the list here makes a reorder a deliberate two-file edit rather
// than a silently-shipped behavior change.
describe('video registry upgrade chain', () => {
  it('runs the upgraders in the order the constraints require', async () => {
    const { VIDEO_REGISTRY_UPGRADE_NAMES } = await import('./mediaModels.js');
    expect([...VIDEO_REGISTRY_UPGRADE_NAMES]).toEqual([
      'dropRetiredEntries',
      'upgradeMiniMaxH3OutputControls',
      'upgradeLtx25MlxUpstreamWeights',
      'upgradeLtx25AudioControls',
      'upgradeFastMetalDownloadSizes',
      'upgradeFastH3V2RuntimeModes',
      'backfillRuntime',
      'backfillMlxVideoRevisions',
      'upgradeLegacyCudaLtxRuntime',
      'backfillLegacyCudaLtxSource',
      'upgradeLtx25CudaMemoryFloor',
    ]);
  });

  // The two CUDA-only rows must stay off the MLX bucket: `ltx_video` is a legacy
  // diffusers CUDA row, and re-pointing an MLX entry of the same id at the
  // `cuda_video` runtime would break its dispatch.
  it('applies the CUDA-only upgraders to the cuda bucket only', async () => {
    writeFileSync(registryFile, JSON.stringify({
      video: {
        mlx: [{ id: 'ltx_video', name: 'LTX Video' }],
        cuda: [{ id: 'ltx_video', name: 'LTX Video' }],
      },
    }, null, 2));

    const { loadMediaModels } = await import('./mediaModels.js');
    const registry = loadMediaModels();

    expect(registry.video.mlx.find((m) => m.id === 'ltx_video').runtime).toBeUndefined();
    expect(registry.video.cuda.find((m) => m.id === 'ltx_video').runtime).toBe('cuda_video');
  });
});

describe('catalog availability', () => {
  it('persists disabled built-in and custom models while retaining management access', async () => {
    const registry = await import('./mediaModels.js');
    const builtin = registry.getImageModels()[0];
    await registry.setMediaModelEnabled(builtin.id, false);
    await registry.addUserModelEntry({ id: 'example-custom', name: 'Example', runner: 'flux2', source: 'user' }, { kind: 'image' });
    await registry.setMediaModelEnabled('example-custom', false);
    const video = registry.getVideoModels()[0];
    await registry.setMediaModelEnabled(video.id, false);
    registry.reloadMediaModels();
    expect(registry.getVideoModels().some(m => m.id === video.id)).toBe(false);
    expect(registry.getVideoModels({ includeDisabled: true }).find(m => m.id === video.id).enabled).toBe(false);
    expect(registry.getImageModels().some(m => [builtin.id, 'example-custom'].includes(m.id))).toBe(false);
    expect(registry.getImageModels({ includeDisabled: true }).find(m => m.id === builtin.id).enabled).toBe(false);
    await registry.setMediaModelEnabled(builtin.id, true);
    expect(registry.getImageModels().some(m => m.id === builtin.id)).toBe(true);
    await expect(registry.setMediaModelEnabled('missing', false)).rejects.toThrow(/Unknown/);
  });
});

describe('live snapshot restore ownership', () => {
  const customEntry = { id: 'restored-custom', name: 'Restored', runner: 'flux2', source: 'user', repo: 'example/restored' };
  // Stand-in for rsync landing snapshot bytes: a registry carrying an entry the
  // warm process has never seen, plus a disabled shipped model.
  const writeRestoredRegistry = (registry) => {
    const restored = JSON.parse(JSON.stringify(registry.loadMediaModels()));
    restored.image = [...restored.image, customEntry];
    restored.image[0] = { ...restored.image[0], enabled: false };
    writeFileSync(registryFile, JSON.stringify(restored, null, 2));
    return restored.image[0].id;
  };

  it('serves restored values and keeps them through a later unrelated mutation', async () => {
    const registry = await import('./mediaModels.js');
    const disabledId = (registry.loadMediaModels(), registry.getImageModels()[0].id);
    await registry.withLiveMediaModelsRestore(async () => { writeRestoredRegistry(registry); });
    expect(registry.getImageModels({ includeDisabled: true }).some(m => m.id === customEntry.id)).toBe(true);

    const video = registry.getVideoModels()[0];
    await registry.setMediaModelEnabled(video.id, false);
    await registry.patchUserModelEntry(customEntry.id, { name: 'Renamed' });
    const onDisk = JSON.parse(readFileSync(registryFile, 'utf-8'));
    expect(onDisk.image.find(m => m.id === customEntry.id).name).toBe('Renamed');
    expect(onDisk.image.find(m => m.id === disabledId).enabled).toBe(false);
  });

  it('preserves overlapping registry edits and lets a queued restore see both', async () => {
    const registry = await import('./mediaModels.js');
    const builtin = registry.getImageModels()[0];
    await registry.addUserModelEntry(customEntry, { kind: 'image' });
    const disable = registry.setMediaModelEnabled(builtin.id, false);
    const rename = registry.patchUserModelEntry(customEntry.id, { name: 'Renamed' });
    const snapshot = registry.withLiveMediaModelsRestore(async () =>
      JSON.parse(readFileSync(registryFile, 'utf-8')).image);
    await Promise.all([disable, rename]);
    await expect(snapshot).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: builtin.id, enabled: false }),
      expect.objectContaining({ id: customEntry.id, name: 'Renamed' }),
    ]));
  });

  it('refuses every mutator before touching disk or cache while a transfer is in flight, then admits them', async () => {
    const registry = await import('./mediaModels.js');
    const builtin = registry.getImageModels()[0];
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const restoring = registry.withLiveMediaModelsRestore(async () => {
      started.resolve();
      await finish.promise;
    });
    await started.promise;
    const before = readFileSync(registryFile, 'utf-8');
    for (const attempt of [
      () => registry.setMediaModelEnabled(builtin.id, false),
      () => registry.addUserModelEntry(customEntry, { kind: 'image' }),
      () => registry.patchUserModelEntry(customEntry.id, { name: 'x' }),
      () => registry.removeUserModelEntry(customEntry.id),
    ]) {
      await expect(attempt()).rejects.toThrow(expect.objectContaining({ code: 'MEDIA_MODELS_RESTORE_BUSY' }));
    }
    expect(readFileSync(registryFile, 'utf-8')).toBe(before);
    expect(registry.getImageModels().some(m => m.id === builtin.id)).toBe(true);
    finish.resolve();
    await restoring;
    await expect(registry.setMediaModelEnabled(builtin.id, false)).resolves.toMatchObject({ enabled: false });
  });

  it('reconciles from the resulting bytes after a partial transfer failure and rethrows it', async () => {
    const registry = await import('./mediaModels.js');
    registry.loadMediaModels();
    const failure = Object.assign(new Error('rsync died'), { code: 'RSYNC_FAILED' });
    await expect(registry.withLiveMediaModelsRestore(async () => {
      writeRestoredRegistry(registry);
      throw failure;
    })).rejects.toMatchObject({ message: 'rsync died', code: 'RSYNC_FAILED' });
    expect(registry.getImageModels({ includeDisabled: true }).some(m => m.id === customEntry.id)).toBe(true);
    await expect(registry.removeUserModelEntry(customEntry.id)).resolves.toMatchObject({ ok: true });
  });

  it('keeps the registry read-only when the reload cannot read the restored file, until a later restore repairs it', async () => {
    const registry = await import('./mediaModels.js');
    const builtin = registry.getImageModels()[0];
    await expect(registry.withLiveMediaModelsRestore(async () => {
      writeFileSync(registryFile, '{ not json');
    })).rejects.toThrow(/reload failed/);
    await expect(registry.setMediaModelEnabled(builtin.id, false))
      .rejects.toThrow(expect.objectContaining({ code: 'MEDIA_MODELS_UNAVAILABLE' }));
    expect(readFileSync(registryFile, 'utf-8')).toBe('{ not json');

    await registry.withLiveMediaModelsRestore(async () => {
      writeFileSync(registryFile, JSON.stringify(registry.getShippedMediaRegistry()));
    });
    await expect(registry.setMediaModelEnabled(builtin.id, false)).resolves.toMatchObject({ enabled: false });
  });

  it('serializes competing restores and releases ownership after a failure', async () => {
    const registry = await import('./mediaModels.js');
    const order = [];
    const gate = Promise.withResolvers();
    const first = registry.withLiveMediaModelsRestore(async () => {
      order.push('first:start');
      await gate.promise;
      order.push('first:end');
      throw new Error('first failed');
    });
    const second = registry.withLiveMediaModelsRestore(async () => { order.push('second'); });
    await Promise.resolve();
    gate.resolve();
    await expect(first).rejects.toThrow('first failed');
    await second;
    expect(order).toEqual(['first:start', 'first:end', 'second']);
    await expect(registry.setMediaModelEnabled(registry.getImageModels()[0].id, false)).resolves.toMatchObject({ enabled: false });
  });
});

describe('FLUX.3 Klein revision pins', () => {
  const shipped = 'mflux-community/flux-3-image-klein-mflux-q4';
  it('ships a 40-hex commit pin on every FLUX.3 Klein entry', async () => {
    const { getImageModels } = await import('./mediaModels.js');
    const klein = getImageModels().filter(m => m.runner === 'flux3');
    expect(klein.map(m => m.id).sort()).toEqual(['flux3-klein-q4', 'flux3-klein-q6', 'flux3-klein-q8']);
    for (const m of klein) expect(m.revision).toMatch(/^[0-9a-f]{40}$/);
  });
  it('backfills persisted shipped entries but never a fork or an explicit revision', async () => {
    writeFileSync(registryFile, JSON.stringify({ video: {}, image: [
      { id: 'flux3-klein-q4', runner: 'flux3', repo: shipped },
      { id: 'flux3-klein-q6', runner: 'flux3', repo: 'my-fork/klein' },
      { id: 'flux3-klein-q8', runner: 'flux3', repo: 'mflux-community/flux-3-image-klein-mflux-q8', revision: '' },
    ] }));
    const { getImageModels } = await import('./mediaModels.js');
    const byId = Object.fromEntries(getImageModels().map(m => [m.id, m]));
    expect(byId['flux3-klein-q4'].revision).toMatch(/^[0-9a-f]{40}$/);
    expect('revision' in byId['flux3-klein-q6']).toBe(false);
    expect(byId['flux3-klein-q8'].revision).toBe('');
  });
});

describe('FLUX.1 mflux revision pins', () => {
  it('ships a 40-hex commit pin on dev and schnell and threads it into requiredRepoSpecsForModel', async () => {
    const { getImageModels } = await import('./mediaModels.js');
    const flux1 = getImageModels().filter(m => m.id === 'dev' || m.id === 'schnell');
    expect(flux1.map(m => m.id).sort()).toEqual(['dev', 'schnell']);
    for (const m of flux1) {
      expect(m.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(requiredRepoSpecsForModel(m)).toEqual([
        { repo: m.id === 'dev' ? 'black-forest-labs/FLUX.1-dev' : 'black-forest-labs/FLUX.1-schnell', revision: m.revision },
      ]);
    }
  });
  it('backfills persisted shipped dev/schnell entries without clobbering forks or explicit revisions', async () => {
    writeFileSync(registryFile, JSON.stringify({ video: {}, image: [
      { id: 'dev', name: 'Flux 1 Dev', steps: 20, guidance: 3.5 },
      { id: 'schnell', name: 'Flux 1 Schnell', steps: 4, guidance: 0, revision: '' },
      { id: 'dev-fork', name: 'Custom Dev Fork', repo: 'my-fork/FLUX.1-dev', steps: 20, guidance: 3.5 },
    ] }));
    const { getImageModels } = await import('./mediaModels.js');
    const byId = Object.fromEntries(getImageModels().map(m => [m.id, m]));
    expect(byId.dev.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(byId.schnell.revision).toBe('');
    expect('revision' in byId['dev-fork']).toBe(false);
  });
});
