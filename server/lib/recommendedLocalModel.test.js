import { describe, expect, it } from 'vitest';
import {
  LATEST_RECOMMENDED_LOCAL_MODEL,
  buildRecommendedProviderRecord,
  isFederatedClientProvider,
  matchesRecommendedLocalProvider,
  recommendLocalModelSetup,
} from './recommendedLocalModel.js';

describe('recommendLocalModelSetup', () => {
  it('recommends Claude Code + Splash + Inkling 2 Mini for 48 GB M4 Pro (256K), 64 GB M5 Max (512K), and 128 GB M5 Max (1M)', () => {
    const mac32 = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 32 }, { splashSupported: true });
    const m4Pro48 = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 48 }, { splashSupported: true, chipModel: 'Apple M4 Pro' });
    const m5Max64 = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 64 }, { splashSupported: true, chipModel: 'Apple M5 Max' });
    const m5Max128 = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 128 }, { splashSupported: true, chipModel: 'Apple M5 Max' });

    expect(mac32).toMatchObject({
      id: 'apple-splash-inkling-2-mini',
      supportsRecommendedModel: true,
      contextTarget: 65_536,
      contextLabel: '64K context',
      recommendedHarness: 'claude',
      model: { id: LATEST_RECOMMENDED_LOCAL_MODEL.id, servedId: 'inkling2-mini' },
      runtime: { kind: 'splash', bundlesModel: true },
    });
    expect(m4Pro48).toMatchObject({
      machine: 'macOS · Apple M4 Pro · 48 GB RAM',
      contextTarget: 262_144,
      contextLabel: '256K context',
      recommendedHarness: 'claude',
    });
    expect(m5Max64).toMatchObject({
      machine: 'macOS · Apple M5 Max · 64 GB RAM',
      contextTarget: 524_288,
      contextLabel: '512K context',
      recommendedHarness: 'claude',
    });
    expect(m5Max128).toMatchObject({
      machine: 'macOS · Apple M5 Max · 128 GB RAM',
      contextTarget: 1_000_000,
      contextLabel: '1M context',
      recommendedHarness: 'claude',
    });
    expect(m5Max128.harnessOptions.map((opt) => opt.id)).toEqual(['claude', 'opencode', 'pi', 'api']);
  });

  it('recommends Inkling 2 Mini on MTPLX for >= 48 GB Apple Silicon when Splash is unsupported', () => {
    const rec = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 64 }, { splashSupported: false });
    expect(rec).toMatchObject({
      id: 'apple-mtplx-inkling-2-mini',
      supportsRecommendedModel: true,
      runtime: { kind: 'mtplx', bundlesModel: false },
      model: { id: 'inkling-2-mini' },
    });
  });

  it('recommends Inkling 2 Mini MLX on Ollama for 32-47 GB Apple Silicon without Splash', () => {
    const rec = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 36 }, { splashSupported: false });
    expect(rec).toMatchObject({
      id: 'apple-ollama-inkling-2-mini',
      supportsRecommendedModel: true,
      runtime: { kind: 'ollama' },
      model: { ollamaPullId: 'inkling-2-mini:26b-a5b-nvfp4' },
    });
  });

  it('recommends the validated dedicated vLLM host on Windows/Linux RTX 3090', () => {
    const rec = recommendLocalModelSetup({
      platform: 'win32',
      appleSilicon: false,
      totalMemoryGb: 32,
      cuda: { status: 'available', gpus: [{ name: 'NVIDIA GeForce RTX 3090', vramGb: 24 }], maxVramGb: 24 },
    }, { dedicatedHost: true });
    expect(rec).toMatchObject({
      id: 'rtx-3090-vllm-host',
      supportsRecommendedModel: true,
      recommendedHarness: 'pi',
      runtime: { kind: 'vllm', canHostFleet: true, bundlesModel: true },
      model: { servedId: 'qwen3.8-27b' },
    });
    expect(rec.machine).toContain('RTX 3090');
  });

  it('recommends Inkling 2 Mini on llama.cpp for Linux/Windows hosts with >= 32 GB RAM or >= 24 GB non-3090 VRAM', () => {
    const linuxGpu = recommendLocalModelSetup({
      platform: 'linux',
      appleSilicon: false,
      totalMemoryGb: 64,
      cuda: { status: 'available', gpus: [{ name: 'NVIDIA RTX 4090', vramGb: 24 }], maxVramGb: 24 },
    });
    expect(linuxGpu).toMatchObject({
      id: 'desktop-llama-inkling-2-mini',
      supportsRecommendedModel: true,
      runtime: { kind: 'llama' },
      model: { specPresetId: 'inkling-2-mini', servedId: 'inkling-2-mini' },
    });
  });

  it('recommends Gemma 4 12B on 24 GB Apple Silicon or 16 GB VRAM NVIDIA hosts', () => {
    const mac24 = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 24 });
    const gpu16 = recommendLocalModelSetup({
      platform: 'win32',
      appleSilicon: false,
      totalMemoryGb: 16,
      cuda: { status: 'available', gpus: [{ name: 'NVIDIA RTX 4080', vramGb: 16 }], maxVramGb: 16 },
    });
    expect(mac24).toMatchObject({ id: 'mid-tier-ollama-gemma4-12b', supportsRecommendedModel: false, model: { ollamaPullId: 'gemma4:12b' } });
    expect(gpu16).toMatchObject({ id: 'mid-tier-ollama-gemma4-12b', supportsRecommendedModel: false });
  });

  it('recommends Qwen2.5 7B Instruct on low-RAM / CPU-only hosts', () => {
    const grokBox = recommendLocalModelSetup({
      platform: 'linux',
      appleSilicon: false,
      totalMemoryGb: 16,
      cuda: { status: 'absent', gpus: [], maxVramGb: null },
    });
    expect(grokBox).toMatchObject({
      id: 'compact-ollama-qwen25-7b',
      supportsRecommendedModel: false,
      runtime: { kind: 'ollama' },
      model: { ollamaPullId: 'qwen2.5:7b-instruct' },
    });
  });
});

describe('matchesRecommendedLocalProvider & isFederatedClientProvider', () => {
  const splashRec = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 64 }, { splashSupported: true });

  it('matches an enabled Splash or alternate Inkling 2 Mini local preset, but ignores disabled or stale-model presets', () => {
    expect(matchesRecommendedLocalProvider({
      id: 'opencode-splash-tui', enabled: true, splashBacked: true, endpoint: 'http://127.0.0.1:8001/v1', defaultModel: 'inkling2-mini',
    }, splashRec)).toBe(true);

    expect(matchesRecommendedLocalProvider({
      id: 'opencode-splash-tui', enabled: false, splashBacked: true, endpoint: 'http://127.0.0.1:8001/v1', defaultModel: 'inkling2-mini',
    }, splashRec)).toBe(false);

    // Deliberately configured mkserve or MTPLX with Inkling 2 Mini also satisfies Inkling 2 Mini.
    expect(matchesRecommendedLocalProvider({
      id: 'mkserve', enabled: true, endpoint: 'http://127.0.0.1:8002/v1', defaultModel: 'thinkingmachines/Inkling-2-Mini',
    }, splashRec)).toBe(true);

    // An old MTPLX preset still pointing at Qwen3.8-27B does NOT satisfy Inkling 2 Mini.
    expect(matchesRecommendedLocalProvider({
      id: 'opencode-mtplx-tui', enabled: true, mtplxBacked: true, endpoint: 'http://127.0.0.1:8000/v1', defaultModel: 'mtplx-qwen38-27b-optimized-speed',
    }, splashRec)).toBe(false);
  });

  it('checks the selected model and harness endpoint on custom presets', () => {
    const provider = { id: 'custom', type: 'tui', enabled: true, command: 'opencode',
      endpoint: 'http://localhost:8001/v1', defaultModel: 'inkling2-mini', models: ['inkling2-mini'] };
    expect(matchesRecommendedLocalProvider(provider, splashRec)).toBe(true);
    expect(matchesRecommendedLocalProvider({ ...provider, defaultModel: 'inkling2-mini/unrelated' }, splashRec)).toBe(false);
    const envVars = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { splash: { options: { baseURL: 'https://example.com/v1' } } } }) };
    expect(matchesRecommendedLocalProvider({ ...provider, envVars }, splashRec)).toBe(false);
  });

  it('detects enabled federated private-network client providers separately from loopback and public APIs', () => {
    expect(isFederatedClientProvider({ enabled: true, endpoint: 'http://gpu-host.example.ts.net:18022/v1' })).toBe(true);
    expect(isFederatedClientProvider({ enabled: false, endpoint: 'http://gpu-host.example.ts.net:18022/v1' })).toBe(false);
    expect(isFederatedClientProvider({ enabled: true, endpoint: 'http://127.0.0.1:8001/v1' })).toBe(false);
    expect(isFederatedClientProvider({ enabled: true, endpoint: 'https://api.openai.com/v1' })).toBe(false);
  });
});

describe('buildRecommendedProviderRecord', () => {
  it('updates an existing disabled preset in place while preserving unrelated models', () => {
    const rec = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 64 }, { splashSupported: true });
    const plan = buildRecommendedProviderRecord(rec, 'opencode', {
      existingProvider: { id: 'opencode-splash-tui', enabled: false, models: ['other-model'] },
      servedModel: 'inkling2-mini',
    });
    expect(plan).toEqual({
      mode: 'update',
      id: 'opencode-splash-tui',
      payload: {
        enabled: true,
        defaultModel: 'inkling2-mini',
        models: ['inkling2-mini', 'other-model'],
      },
    });
  });

  it('creates complete Claude Code and Pi Splash presets when no seed record exists', () => {
    const rec = recommendLocalModelSetup({ platform: 'darwin', appleSilicon: true, totalMemoryGb: 128 }, { splashSupported: true });
    const claudePlan = buildRecommendedProviderRecord(rec, 'claude');
    expect(claudePlan.mode).toBe('create');
    expect(claudePlan.payload).toMatchObject({
      id: 'claude-splash',
      command: 'claude',
      splashBacked: true,
      enabled: true,
      defaultModel: 'inkling2-mini',
    });
    expect(claudePlan.payload.envVars.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8001');

    const piPlan = buildRecommendedProviderRecord(rec, 'pi');
    expect(piPlan.mode).toBe('create');
    expect(piPlan.payload).toMatchObject({
      id: 'pi-splash-tui',
      type: 'tui',
      command: 'pi',
      endpoint: 'http://127.0.0.1:8001/v1',
      splashBacked: true,
      enabled: true,
      defaultModel: 'inkling2-mini',
    });
  });

  it('never synthesizes a bare vLLM host record without dedicated host setup, while still enabling an existing one', () => {
    const rtx = recommendLocalModelSetup({
      platform: 'win32',
      appleSilicon: false,
      totalMemoryGb: 32,
      cuda: { status: 'available', gpus: [{ name: 'NVIDIA GeForce RTX 3090', vramGb: 24 }], maxVramGb: 24 },
    }, { dedicatedHost: true });
    expect(buildRecommendedProviderRecord(rtx, 'api')).toBeNull();
    expect(buildRecommendedProviderRecord(rtx, 'api', {
      existingProvider: { id: 'dedicated-model-host-api', enabled: false, models: ['qwen3.8-27b'] },
    })).toEqual({
      mode: 'update',
      id: 'dedicated-model-host-api',
      payload: { enabled: true, defaultModel: 'qwen3.8-27b', models: ['qwen3.8-27b'] },
    });
  });
});
