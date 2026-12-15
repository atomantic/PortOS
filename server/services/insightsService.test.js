import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import insightsRoutes from '../routes/insights.js';

// Mock the shared managed-runtime wake (issue #8104) so any code path that
// touches it runs offline instead of reaching the real Ollama/MTPLX/Slotstream
// manager modules.
vi.mock('./provider/providerExecutionReadiness.js', () => ({
  ensureManagedRuntimeReady: vi.fn().mockResolvedValue({ success: true }),
}));
// generateThemeAnalysis/refreshCrossDomainNarrative call the shared
// aiProvider.callProviderAISimple transport (see aiProvider.test.js for its own
// contract coverage) — stub only that export, while stripCodeFences/parseLLMJSON
// (also imported from this module) stay real.
vi.mock('./aiProvider.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, callProviderAISimple: vi.fn() };
});
// `atomicWrite` is the assertion surface for the persist guard below. Keep the
// rest of fileUtils real — `PATHS` is read at insightsService module scope, so a
// mock that omits it breaks the import outright.
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, atomicWrite: vi.fn(), ensureDir: vi.fn(), readJSONFile: vi.fn(), unlinkGuarded: vi.fn() };
});
vi.mock('./provider/providers.js', () => ({
  getActiveProvider: vi.fn(),
  getProviderById: vi.fn(),
}));
vi.mock('./taste-questionnaire.js', () => ({ getTasteProfile: vi.fn() }));
vi.mock('./genome.js', () => ({ getGenomeSummary: vi.fn().mockResolvedValue(null) }));
vi.mock('./meatspace/meatspaceHealth.js', () => ({ getBloodTests: vi.fn().mockResolvedValue([]) }));
// Real shape: the query always resolves an object, truthy even with no data.
// Keep the real hasAppleHealthData predicate; stub only the disk-reading query.
vi.mock('./appleHealthQuery.js', async () => {
  const { hasAppleHealthData } = await vi.importActual('./appleHealthQuery.js');
  return { hasAppleHealthData, getCorrelationData: vi.fn().mockResolvedValue({ dailyData: [], bloodTests: [] }) };
});

import { callProviderAISimple } from './aiProvider.js';
import { atomicWrite, readJSONFile, unlinkGuarded } from '../lib/fileUtils.js';
import { getActiveProvider } from './provider/providers.js';
import { getTasteProfile } from './taste-questionnaire.js';
import { getCorrelationData } from './appleHealthQuery.js';
import { getGenomeSummary } from './genome.js';
import * as localBudget from './promptRunner/localBudget.js';
import {
  getThemeAnalysis,
  getCrossDomainNarrative,
  clearCrossDomainNarrative,
  generateThemeAnalysis,
  refreshCrossDomainNarrative,
} from './insightsService.js';

// Enforces the no-cold-bootstrap trigger contract documented at the generation
// entry points: the cached-read paths the Insights page mounts with must be
// disk-only and NEVER reach an AI provider. Only the user-triggered *refresh*
// endpoints may generate. If a future edit makes a read path warm the cache via
// the LLM, this fails.
describe('refreshCrossDomainNarrative context', () => {
  const EMPTY = { dailyData: [], bloodTests: [] };

  beforeEach(() => {
    vi.clearAllMocks();
    getActiveProvider.mockResolvedValue({
      id: 'provider-1', name: 'Example Provider', type: 'api',
      endpoint: 'https://api.example.com/v1', defaultModel: 'model-1',
    });
    getTasteProfile.mockResolvedValue(null);
    readJSONFile.mockResolvedValue(null);
    getGenomeSummary.mockResolvedValue(null);
    getCorrelationData.mockResolvedValue(EMPTY);
    callProviderAISimple.mockResolvedValue({ text: 'Narrative.' });
  });

  it('returns no_data for empty Apple Health, no genome and no themes', async () => {
    getCorrelationData.mockResolvedValue({ dailyData: [{ date: '2026-01-01', hrv: null, steps: null }], bloodTests: [] });

    await expect(refreshCrossDomainNarrative()).resolves.toEqual({ available: false, reason: 'no_data' });
    expect(callProviderAISimple).not.toHaveBeenCalled();
  });

  it('puts Apple Health numbers in the prompt', async () => {
    getCorrelationData.mockResolvedValue({
      dailyData: [
        { date: '2026-01-01', hrv: 40, restingHr: 60, steps: 4000, alcoholGrams: null },
        { date: '2026-01-02', hrv: 50, restingHr: 62, steps: 6000, alcoholGrams: 14, hr: 72, nicotineMg: 4 },
      ],
      bloodTests: [],
    });

    await refreshCrossDomainNarrative();

    const prompt = callProviderAISimple.mock.calls[0][2];
    expect(prompt).toContain('Mean daily steps: 5000 (2 days)');
    expect(prompt).toContain('Mean heart rate: 72 bpm (1 day)');
    expect(prompt).toContain('Mean resting heart rate: 61 bpm (2 days)');
    expect(prompt).toContain('Mean HRV (SDNN): 45 ms (2 days)');
    expect(prompt).toContain('Mean alcohol on logged days: 14 g (1 day)');
    expect(prompt).toContain('Mean nicotine on logged days: 4 mg (1 day)');
  });

  it('sends every marker category with status, genotype and blood values', async () => {
    const savedMarkers = {};
    const categories = ['cardiovascular', 'iron', 'methylation', 'sleep', 'nutrition', 'longevity', 'caffeine', 'immune'];
    categories.forEach((category, i) => {
      savedMarkers[`rs${i}`] = { rsid: `rs${i}`, gene: `GENE${i}`, name: `Marker ${i}`, category, genotype: 'AG', status: 'concern' };
    });
    savedMarkers.apoe = { rsid: 'apoe_haplotype', gene: 'APOE', name: 'APOE', category: 'longevity', genotype: 'e3/e4', status: 'concern' };
    savedMarkers.rsHfe = { rsid: 'rs1799945', gene: 'HFE', name: 'HFE H63D', category: 'iron', genotype: 'C/G', status: 'concern' };
    getGenomeSummary.mockResolvedValue({ uploaded: true, savedMarkers });

    await refreshCrossDomainNarrative();

    const prompt = callProviderAISimple.mock.calls[0][2];
    categories.forEach((_, i) => expect(prompt).toContain(`Marker ${i} (AG, No Benefit Variant)`));
    expect(prompt).toContain('HFE H63D (C/G, Carrier)');
    expect(prompt).toContain('APOE (e3/e4, Carrier)');
    expect(callProviderAISimple.mock.calls[0][3]).toMatchObject({
      source: 'insights-narrative',
      persistContent: false,
    });
  });

  it('refuses an over-window prompt with the count and never calls the provider', async () => {
    getCorrelationData.mockResolvedValue({ dailyData: [{ date: '2026-01-01', steps: 100 }], bloodTests: [] });
    const refusal = Object.assign(new Error('Example Provider (model-1): needs 99999 tokens, window is 10'), {
      errorAnalysis: { category: 'context-length' },
    });
    const fits = vi.spyOn(localBudget, 'assertRequestFitsContext').mockRejectedValueOnce(refusal);

    await expect(refreshCrossDomainNarrative()).resolves.toEqual({ available: false, reason: refusal.message });
    expect(fits).toHaveBeenCalledWith(expect.objectContaining({ id: 'provider-1' }), 'model-1',
      { requiredContextTokens: expect.any(Number) });
    expect(callProviderAISimple).not.toHaveBeenCalled();
    fits.mockRestore();
  });
});

describe('insightsService read paths — disk-only, no provider call', () => {
  let fetchSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue(null);
    getTasteProfile.mockResolvedValue({ sections: [{ id: 'music', label: 'Music', summary: 'Example summary' }] });
    // The export-level spy below only catches a read path that reaches a provider
    // through `callProviderAISimple`. The contract is broader than one export —
    // "no outbound provider call by ANY transport" — so pin it at the wire too,
    // where a direct fetch, a streaming helper, or a future second transport
    // would still have to pass.
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getThemeAnalysis performs no provider call (returns not_generated when uncached)', async () => {
    const result = await getThemeAnalysis();
    expect(callProviderAISimple).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ available: false, reason: 'not_generated' });
  });

  it('getThemeAnalysis returns no_taste_data, without a provider call, when nothing is cached and no taste section is completed', async () => {
    getTasteProfile.mockResolvedValue({ sections: [{ id: 'music', label: 'Music', summary: null }] });
    await expect(getThemeAnalysis()).resolves.toEqual({ available: false, reason: 'no_taste_data' });
    expect(callProviderAISimple).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('getThemeAnalysis serves cached themes even when the taste profile has since been emptied', async () => {
    getTasteProfile.mockResolvedValue({ sections: [] });
    readJSONFile.mockResolvedValue({ themes: [{ title: 'Cached theme', strength: 'strong' }] });
    const result = await getThemeAnalysis();
    expect(result.available).toBe(true);
    expect(result.themes.map(theme => theme.title)).toEqual(['Cached theme']);
  });

  it('treats a legacy wrapped cache as not generated', async () => {
    readJSONFile.mockResolvedValue({ themes: { themes: [{ title: 'Wrapped theme' }] } });

    await expect(getThemeAnalysis()).resolves.toEqual({ available: false, reason: 'not_generated' });
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('normalizes legacy theme strengths when reading the cache', async () => {
    readJSONFile.mockResolvedValue({ themes: [{ title: 'First' }, { title: 'Second', strength: 42 }] });

    const result = await getThemeAnalysis();

    expect(result.available).toBe(true);
    expect(result.themes.map(theme => theme.strength)).toEqual(['tentative', 'tentative']);
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('getCrossDomainNarrative performs no provider call (returns not_generated when uncached)', async () => {
    const result = await getCrossDomainNarrative();
    expect(callProviderAISimple).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ available: false, reason: 'not_generated' });
  });
});

// The bug #5617 describes, pinned at the Insights boundary rather than only at
// the transport: both generators persist unconditionally once `result.error` is
// unset, so a transport that misclassifies a failed call as a successful empty
// completion overwrites a real cached theme/narrative with nothing. The shared
// aiProvider transport classifies that as an error — these assert the callers
// actually honour it and leave the cache alone.
describe('insightsService generation', () => {
  const CACHED_THEMES = {
    themes: [{ title: 'Cached theme', strength: 'strong', narrative: 'prior', evidence: [] }],
    generatedAt: '2020-01-01T00:00:00.000Z',
    model: 'model-1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getActiveProvider.mockResolvedValue({
      id: 'provider-1', name: 'Example Provider', type: 'api',
      endpoint: 'https://api.example.com/v1', defaultModel: 'model-1',
    });
    getTasteProfile.mockResolvedValue({
      sections: [{ label: 'Music', summary: 'Prefers sparse arrangements.' }],
    });
    readJSONFile.mockImplementation(async (file) => {
      if (/[/\\]themes\.json$/.test(file)) return CACHED_THEMES;
      if (/[/\\]narrative\.json$/.test(file)) {
        return { text: 'Prior narrative.', generatedAt: CACHED_THEMES.generatedAt };
      }
      return null;
    });
    callProviderAISimple.mockResolvedValue({ error: 'Provider returned an empty completion' });
  });

  it('generateThemeAnalysis surfaces the error and does not write themes.json', async () => {
    const result = await generateThemeAnalysis();

    expect(callProviderAISimple).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ available: false, reason: 'Provider returned an empty completion' });
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('refreshCrossDomainNarrative surfaces the error and does not write narrative.json', async () => {
    const result = await refreshCrossDomainNarrative();

    expect(callProviderAISimple).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ available: false, reason: 'Provider returned an empty completion' });
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('discards a response already in flight when the prior narrative is cleared', async () => {
    const requested = Promise.withResolvers();
    const providerResponse = Promise.withResolvers();
    callProviderAISimple.mockImplementationOnce(() => {
      requested.resolve();
      return providerResponse.promise;
    });
    unlinkGuarded.mockResolvedValueOnce(undefined);

    const refresh = refreshCrossDomainNarrative();
    try {
      await requested.promise;
      await clearCrossDomainNarrative();
    } finally {
      providerResponse.resolve({ text: 'Response based on erased data.' });
      await refresh;
    }

    await expect(refresh).resolves.toEqual({ available: false, reason: 'not_generated' });
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('reads the diff baseline only after the source deletion following a clear', async () => {
    const clearReachedSource = Promise.withResolvers();
    const sourceRemoved = Promise.withResolvers();
    const clear = clearCrossDomainNarrative(async () => {
      clearReachedSource.resolve();
      await sourceRemoved.promise;
      readJSONFile.mockImplementation(async (file) => /[/\\]themes\.json$/.test(file) ? CACHED_THEMES : null);
    });
    unlinkGuarded.mockResolvedValueOnce(undefined);
    await clearReachedSource.promise;

    callProviderAISimple.mockResolvedValueOnce({ text: 'New narrative.' });
    const refresh = refreshCrossDomainNarrative();
    sourceRemoved.resolve();
    await clear;

    await expect(refresh).resolves.toMatchObject({ available: true, text: 'New narrative.', previousText: null });
    expect(atomicWrite).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
      text: 'New narrative.', previousText: null, previousGeneratedAt: null,
    }), { mode: 0o600, dirMode: 0o700 });
  });

  it.each(['{"themes":[null,{"title":"  "},{"title":9}]}', 'null', '[]', 'plain text'])(
    'rejects unusable themes without replacing the cache (%s)',
    async text => {
      callProviderAISimple.mockResolvedValue({ text });

      await expect(generateThemeAnalysis()).resolves.toEqual({ available: false, reason: 'invalid_response' });
      expect(atomicWrite).not.toHaveBeenCalled();
      await expect(getThemeAnalysis()).resolves.toEqual({ ...CACHED_THEMES, available: true });
    },
  );

  it.each([
    ['/themes/refresh', '[{"title":"New theme","strength":"strong"}]', {
      themes: [{ title: 'New theme', narrative: '', evidence: [], strength: 'strong' }],
    }],
    ['/themes/refresh', '{"themes":[null,{"title":"New theme","strength":7,"narrative":42,"evidence":[null,[],{"preference":"Sparse arrangements","domain":"Music","connection":{}}]}]}', {
      themes: [{
        title: 'New theme', narrative: '42', strength: 'tentative',
        evidence: [{ preference: 'Sparse arrangements', domain: 'Music', connection: '' }],
      }],
    }],
    ['/narrative/refresh', 'New cross-domain narrative.', {
      text: 'New cross-domain narrative.',
      previousText: 'Prior narrative.',
      previousGeneratedAt: CACHED_THEMES.generatedAt,
    }],
  ])('POST %s returns a displayable record and persists only its content', async (path, text, content) => {
    callProviderAISimple.mockResolvedValue({ text });
    const app = express();
    app.use(express.json());
    app.use('/api/insights', insightsRoutes);

    const response = await request(app).post(`/api/insights${path}`).send({});

    const stored = { ...content, generatedAt: expect.any(String), model: 'model-1' };
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ...stored, available: true });
    expect(atomicWrite).toHaveBeenCalledExactlyOnceWith(expect.any(String), stored, { mode: 0o600, dirMode: 0o700 });
  });
});

describe('clearCrossDomainNarrative', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('unlinks narrative.json and ignores ENOENT idempotently', async () => {
    unlinkGuarded.mockResolvedValueOnce(undefined);
    await expect(clearCrossDomainNarrative()).resolves.toBeUndefined();
    expect(unlinkGuarded).toHaveBeenCalledTimes(1);
    expect(unlinkGuarded.mock.calls[0][0]).toMatch(/insights[/\\]narrative\.json$/);

    const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
    unlinkGuarded.mockRejectedValueOnce(enoent);
    await expect(clearCrossDomainNarrative()).resolves.toBeUndefined();
  });

  it('surfaces non-ENOENT filesystem errors', async () => {
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    unlinkGuarded.mockRejectedValueOnce(eacces);
    await expect(clearCrossDomainNarrative()).rejects.toBe(eacces);
  });
});
