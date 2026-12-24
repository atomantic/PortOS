import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/pathSafety.js', () => ({
  resolveGalleryImage: vi.fn((f) => `/fake/data/images/${f}`),
}));

vi.mock('./imageGen/local.js', () => ({
  assertGalleryFilename: vi.fn(),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
}));

vi.mock('./settings.js', () => {
  let settingsState = {
    imageVerification: {
      enabledForGeneration: true,
      enabledForImport: true,
      defaultProfileId: 'strict_anatomy',
      maxRerolls: 2,
      customProfiles: [],
    },
  };
  return {
    getSettings: vi.fn(async () => settingsState),
    saveSettings: vi.fn(async (s) => { settingsState = s; }),
  };
});

vi.mock('./imageGen/sidecarStore.js', () => ({
  readImageSidecar: vi.fn(async () => ({ metadata: {} })),
  editImageSidecar: vi.fn(async (filename, mutate) => {
    const meta = {};
    return mutate(meta);
  }),
}));

vi.mock('./runner.js', () => ({ stopRun: vi.fn(async () => true) }));

vi.mock('./musicVideo/plateReview.js', () => ({
  resolvePlateReviewer: vi.fn(async () => ({
    provider: { id: 'mock-vision', name: 'Mock Vision' },
    model: 'mock-model-1',
  })),
}));

vi.mock('./provider/providers.js', () => {
  const providers = [
    { id: 'google-api', type: 'api', models: ['gemini-4-argon-medium', 'gemini-4-argon-high'] },
    { id: 'ollama-local', type: 'api', ollamaBacked: true, models: ['qwen3.8:27b', 'llama3'] },
    { id: 'moonshot', type: 'api', models: ['kimi-k2.5', 'kimi-k2.6'] },
    { id: 'other-gateway', type: 'api', models: ['kimi-k2.6', 'another-model'] },
    { id: 'anthropic', type: 'api', models: ['claude-sonnet-current'] },
    { id: 'disabled', type: 'api', enabled: false, models: ['kimi-k2.5'] },
    { id: 'shell', type: 'cli', command: 'sh', models: ['kimi-k2.5'] },
  ];
  return {
    listProviders: vi.fn(async () => providers),
    getProviderById: vi.fn(async (id) => providers.find((provider) => provider.id === id)),
  };
});

vi.mock('./promptRunner.js', () => ({
  resolveEffectiveModel: vi.fn((provider, model) => model || provider.defaultModel || provider.models?.[0]),
  runPromptThroughProvider: vi.fn(async ({ prompt }) => {
    if (prompt.includes('Automated first looks frequently hallucinate')) {
      // Pass 2 confirmation reply
      return {
        text: JSON.stringify({ verdicts: [{ index: 0, confirmed: true, region: 'lower-right', note: 'Polydactyly confirmed' }] }),
        model: 'mock-model-1',
      };
    }
    // Pass 1 multi-aspect reply
    return {
      text: JSON.stringify({
        hands: [
          { location: 'right hand', visibleDigits: 6, anomalies: 'extra finger', status: 'fail' },
        ],
        checks: [
          { dimension: 'hands_and_fingers', status: 'fail', severity: 'critical', claim: '6 digits', region: 'lower-right' },
          { dimension: 'spurious_limbs', status: 'pass', severity: 'critical' },
        ],
        overallVerdict: 'fail',
        summary: 'Detected 6 fingers on right hand',
      }),
      model: 'mock-model-1',
    };
  }),
  assertVisionRunUsedImages: vi.fn(),
}));

import {
  getVerifierSettings,
  getVerificationProfiles,
  getVerificationProfile,
  verifyImage,
  overrideVerification,
} from './imageVerifier.js';
import { runPromptThroughProvider } from './promptRunner.js';
import { editImageSidecar, readImageSidecar } from './imageGen/sidecarStore.js';
import { stopRun } from './runner.js';
import { getSettings, saveSettings } from './settings.js';
import { MAX_CONFIRMATION_DEFECTS } from '../lib/image/imageVerification.js';

describe('imageVerifier service settings and profiles', () => {
  it('reads verifier settings with defaults', async () => {
    const s = await getVerifierSettings();
    expect(s.enabledForGeneration).toBe(true);
    expect(s.enabledForImport).toBe(true);
    expect(s.defaultProfileId).toBe('strict_anatomy');
    expect(s.maxRerolls).toBe(2);
  });

  it('lists built-in verification profiles', async () => {
    const profiles = await getVerificationProfiles();
    expect(profiles).toHaveProperty('strict_anatomy');
    expect(profiles).toHaveProperty('composition_and_text');
    expect(profiles).toHaveProperty('full_audit');
    expect(profiles).toHaveProperty('quick_screen');
  });

  it('resolves a custom profile stored in settings by an earlier install', async () => {
    const before = await getSettings();
    await saveSettings({ ...before, imageVerification: { ...before.imageVerification, customProfiles: [{ id: 'custom_portrait', name: 'Custom Portrait' }] } });
    try {
      expect((await getVerificationProfile('custom_portrait')).name).toBe('Custom Portrait');
      expect(await getVerificationProfile('unknown_profile')).toMatchObject({ id: 'strict_anatomy' });
    } finally {
      await saveSettings(before);
    }
  });
});

describe('verifyImage execution', () => {
  beforeEach(() => {
    runPromptThroughProvider.mockClear();
    readImageSidecar.mockClear();
    editImageSidecar.mockClear();
    stopRun.mockClear();
  });

  it('uses the full stored prompt for the scan and defect confirmation when it is omitted', async () => {
    const prompt = `${'A person waving. '.repeat(16)}Keep the lettering legible.`;
    readImageSidecar.mockResolvedValueOnce({ metadata: { prompt } });
    await verifyImage({ filename: 'sample.png' });
    expect(readImageSidecar).toHaveBeenCalledExactlyOnceWith('sample.png');
    expect(runPromptThroughProvider).toHaveBeenCalledTimes(2);
    for (const [{ prompt: providerPrompt }] of runPromptThroughProvider.mock.calls) {
      expect(providerPrompt).toContain(prompt);
    }
  });

  it.each(['', 'An explicit prompt'])('preserves the supplied prompt %j', async (prompt) => {
    await verifyImage({ filename: 'sample.png', prompt });
    expect(readImageSidecar).not.toHaveBeenCalled();
    const providerPrompt = runPromptThroughProvider.mock.calls[0][0].prompt;
    if (prompt) expect(providerPrompt).toContain(prompt);
    else expect(providerPrompt).not.toContain('Original Generation Prompt:');
  });

  it('stops the active scan on abort and skips confirmation and persistence', async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const scan = Promise.withResolvers();
    const beforeExecute = vi.fn();
    runPromptThroughProvider.mockImplementationOnce(async ({ onRunCreated, beforeExecute: admit }) => {
      onRunCreated('scan-run');
      await admit({ runId: 'scan-run' });
      started.resolve();
      return scan.promise;
    });
    const result = verifyImage({ filename: 'sample.png', beforeExecute, signal: controller.signal });
    await started.promise;
    controller.abort();
    await vi.waitFor(() => expect(stopRun).toHaveBeenCalledExactlyOnceWith('scan-run'));
    scan.resolve({ text: JSON.stringify({ checks: [{ dimension: 'hands_and_fingers', status: 'fail' }] }) });
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(beforeExecute).toHaveBeenCalledExactlyOnceWith({ runId: 'scan-run' });
    expect(runPromptThroughProvider).toHaveBeenCalledTimes(1);
    expect(editImageSidecar).not.toHaveBeenCalled();
  });

  it('does not persist the first-pass result if confirmation is canceled', async () => {
    const controller = new AbortController();
    runPromptThroughProvider
      .mockResolvedValueOnce({
        text: JSON.stringify({ checks: [{ dimension: 'hands_and_fingers', status: 'fail', claim: 'Extra finger' }] }),
      })
      .mockImplementationOnce(async ({ onRunCreated }) => {
        onRunCreated('confirmation-run');
        controller.abort();
        throw new Error('Provider stopped');
      });
    await expect(verifyImage({ filename: 'sample.png', signal: controller.signal })).rejects.toHaveProperty('name', 'AbortError');
    expect(stopRun).toHaveBeenCalledExactlyOnceWith('confirmation-run');
    expect(editImageSidecar).not.toHaveBeenCalled();
  });

  it('batches all confirmation work into one call and reconciles claims by index', async () => {
    const checks = Array.from({ length: MAX_CONFIRMATION_DEFECTS + 1 }, (_, index) => ({
      dimension: 'hands_and_fingers',
      status: 'fail',
      severity: 'critical',
      claim: `Claim ${index}`,
      region: 'lower-left',
    }));
    runPromptThroughProvider
      .mockResolvedValueOnce({ text: JSON.stringify({ checks }) })
      .mockResolvedValueOnce({ text: JSON.stringify({ verdicts: [
        { index: 2, confirmed: false },
        { index: 0, confirmed: true, region: 'upper right', note: 'Extra digit visible' },
        { index: 3, confirmed: 'true' },
        { index: MAX_CONFIRMATION_DEFECTS, confirmed: true },
      ] }) });
    const beforeExecute = vi.fn();
    const result = await verifyImage({ filename: 'sample.png', prompt: 'A person waving', beforeExecute });

    expect(runPromptThroughProvider).toHaveBeenCalledTimes(2);
    expect(runPromptThroughProvider).toHaveBeenNthCalledWith(2, expect.objectContaining({
      screenshots: ['/fake/data/images/sample.png'],
      source: 'image-verifier-confirmation',
      allowFallback: false,
      beforeExecute,
    }));
    expect(result.verdict).toBe('fail');
    expect(result.defects).toMatchObject([
      { claim: 'Claim 0', confirmed: true, region: 'upper right', confirmationNote: 'Extra digit visible' },
    ]);
    expect(result.checks.map(({ status }) => status)).toEqual([
      'fail', ...Array(MAX_CONFIRMATION_DEFECTS).fill('unverified'),
    ]);
  });

  it('skips confirmation when the initial scan passes', async () => {
    runPromptThroughProvider.mockResolvedValueOnce({ text: '{"overallVerdict":"pass"}' });
    const result = await verifyImage({ filename: 'sample.png' });
    expect(runPromptThroughProvider).toHaveBeenCalledTimes(1);
    expect(result.verdict).toBe('pass');
    expect(result.defects).toEqual([]);
  });

  it('demotes a critical claim when the confirmation response is malformed', async () => {
    runPromptThroughProvider.mockResolvedValueOnce({
      text: JSON.stringify({ checks: [{ dimension: 'hands_and_fingers', status: 'fail', claim: 'Extra finger' }] }),
    }).mockResolvedValueOnce({ text: 'No structured verdict' });
    const result = await verifyImage({ filename: 'sample.png' });
    expect(result.verdict).toBe('pass');
    expect(result.defects).toEqual([]);
    expect(result.checks).toMatchObject([{ status: 'unverified', note: 'Unconfirmed defect claim: Extra finger' }]);
  });

  it.each([
    ['the default reviewer', undefined, 1],
    ['an advisory reviewer', { model: 'qwen-27b' }, 0],
  ])('preserves the provider failure fallback for %s', async (_name, reviewer, remainingDefects) => {
    runPromptThroughProvider.mockResolvedValueOnce({
      text: JSON.stringify({ checks: [{ dimension: 'hands_and_fingers', status: 'fail', claim: 'Extra finger' }] }),
    }).mockRejectedValueOnce(new Error('reviewer failed'));
    const result = await verifyImage({ filename: 'sample.png', reviewer });
    expect(runPromptThroughProvider).toHaveBeenCalledTimes(2);
    expect(result.verdict).toBe('fail');
    expect(result.defects).toHaveLength(remainingDefects);
    expect(result.checks).toMatchObject([{ status: 'fail' }]);
  });

  it('supports operator override', async () => {
    const overridden = await overrideVerification({
      filename: 'sample.png',
      verdict: 'pass',
      notes: 'Stylized glove, not polydactyly',
      operator: 'admin',
    });

    expect(overridden.verdict).toBe('pass');
    expect(overridden.overridden).toBe(true);
    expect(overridden.overrideNotes).toBe('Stylized glove, not polydactyly');
  });
});

describe('verifyImage model routing', () => {
  beforeEach(() => { runPromptThroughProvider.mockClear(); });

  it.each([
    ['gemini-4-argon', 'google-api', 'gemini-4-argon-medium'],
    ['qwen-27b', 'ollama-local', 'qwen3.8:27b'],
    ['kimi-k2.5', 'moonshot', 'kimi-k2.5'],
  ])('routes legacy %s to the matching configured model', async (reviewer, providerId, model) => {
    await verifyImage({ filename: 'sample.png', reviewer });
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: expect.objectContaining({ id: providerId }),
      model,
    }));
  });

  it('uses the explicit provider even when another provider lists the same model', async () => {
    await verifyImage({ filename: 'sample.png', reviewer: { providerId: 'other-gateway', model: 'kimi-k2.6' } });
    expect(runPromptThroughProvider).toHaveBeenCalledTimes(2);
    for (const [run] of runPromptThroughProvider.mock.calls) {
      expect(run).toMatchObject({
        provider: { id: 'other-gateway' }, model: 'kimi-k2.6', allowFallback: false, toolFree: true,
      });
    }
  });

  it.each([
    { providerId: 'missing', model: 'kimi-k2.5' },
    { providerId: 'disabled', model: 'kimi-k2.5' },
    { providerId: 'shell', model: 'kimi-k2.5' },
    { providerId: 'anthropic', model: 'claude-3-7-sonnet' },
    { model: 'claude-3-7-sonnet' },
    { model: 'kimi-k2.6' },
  ])('refuses unavailable or ambiguous selection %j without executing', async (reviewer) => {
    await expect(verifyImage({ filename: 'sample.png', reviewer }))
      .rejects.toMatchObject({ code: 'VISION_REVIEWER_UNAVAILABLE' });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});
