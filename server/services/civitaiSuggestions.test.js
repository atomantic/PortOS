import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockJsonResponse } from '../lib/testHelper.js';

let svc;

beforeEach(async () => {
  vi.resetModules();
  // Stub settings so resolveCivitaiKey doesn't read data/settings.json.
  vi.doMock('./settings.js', () => ({ getSettings: async () => ({}) }));
  svc = await import('./civitaiSuggestions.js');
  svc._resetSuggestionsCache();
});

const buildModel = (id, name, baseModel) => ({
  id,
  name,
  type: 'LORA',
  description: `${name} description`,
  creator: { username: 'someone' },
  stats: { downloadCount: 12345, rating: 4.8 },
  modelVersions: [
    {
      id: id * 10,
      baseModel,
      trainedWords: [`${name.toLowerCase()}-trigger`],
      images: [{ url: `https://civitai.com/${id}.jpg`, nsfwLevel: 1, meta: { prompt: `a sample for ${name}` } }],
      files: [{ name: `${name.replace(/\s/g, '_')}.safetensors`, primary: true, sizeKB: 50000 }],
    },
  ],
});

describe('getSuggestions', () => {
  it('returns curated + per-runner shape', async () => {
    const fetchImpl = async (url) => {
      // Curated direct fetches go through /models/<id>; search goes through /models?...
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) return mockJsonResponse(buildModel(Number(m[1]), `Curated-${m[1]}`, 'Flux.1 D'));
      // Search endpoint — return a list with entries matching the requested baseModel.
      const search = new URL(url);
      const baseModels = search.searchParams.getAll('baseModels');
      const items = baseModels.map((bm, i) => buildModel(9000 + i, `Top-${bm}-${i}`, bm));
      return mockJsonResponse({ items });
    };
    const out = await svc.getSuggestions({ fetchImpl, limit: 5 });
    expect(Array.isArray(out.curated)).toBe(true);
    expect(out.curated.length).toBeGreaterThan(0);
    expect(out.runners).toHaveProperty('mflux');
    expect(out.runners).toHaveProperty('flux2');
    expect(out.runners).toHaveProperty('z-image');
    expect(out.runners.mflux.length).toBeGreaterThan(0);
    // Curated entries are flagged + carry a note.
    expect(out.curated[0].curated).toBe(true);
    expect(typeof out.curated[0].note).toBe('string');
    expect(typeof out.fetchedAt).toBe('string');
  });

  it('retries curated picks on the next request after an offline read instead of caching the gap', async () => {
    let online = false;
    const fetchImpl = async (url) => {
      if (!online) throw new Error('offline');
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      return mockJsonResponse(m ? buildModel(Number(m[1]), `Curated-${m[1]}`, 'Flux.1 D') : { items: [] });
    };
    expect((await svc.getSuggestions({ fetchImpl })).curated).toEqual([]);
    online = true;
    const { curated } = await svc.getSuggestions({ fetchImpl });
    expect(curated.length).toBeGreaterThan(0);

    online = false;
    const forced = await svc.getSuggestions({ fetchImpl, force: true });
    expect(forced.curated.map((card) => card.modelId)).toEqual(curated.map((card) => card.modelId));
  });

  it('survives a curated fetch failure (one bad id) without dropping the rest', async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) {
        calls += 1;
        // First curated call 404s; rest succeed.
        if (calls === 1) return { ok: false, status: 404 };
        return mockJsonResponse(buildModel(Number(m[1]), `Ok-${m[1]}`, 'Flux.1 D'));
      }
      return mockJsonResponse({ items: [buildModel(9999, 'Search', 'Flux.1 D')] });
    };
    const out = await svc.getSuggestions({ fetchImpl });
    // The first curated entry was dropped, but we should still have the others.
    expect(out.curated.length).toBeGreaterThan(0);
    expect(out.runners.mflux.length).toBe(1);
  });

  it('caches per-runner results across calls (no re-fetch within TTL)', async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
      calls += 1;
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) return mockJsonResponse(buildModel(Number(m[1]), `Curated`, 'Flux.1 D'));
      return mockJsonResponse({ items: [buildModel(1, 'Cached', 'Flux.1 D')] });
    };
    await svc.getSuggestions({ fetchImpl });
    const callsAfterFirst = calls;
    await svc.getSuggestions({ fetchImpl });
    // Second call should hit cache for both curated and runners — no new HTTP.
    expect(calls).toBe(callsAfterFirst);
  });

  it('first call with small limit does not starve a later larger-limit call (always fetches at max)', async () => {
    const makeItems = (count) =>
      Array.from({ length: count }, (_, i) => buildModel(200 + i, `Lora-${i}`, 'Flux.1 D'));

    let fetchCalls = 0;
    const fetchImpl = async (url) => {
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) return mockJsonResponse(buildModel(Number(m[1]), `Curated`, 'Flux.1 D'));
      fetchCalls += 1;
      return mockJsonResponse({ items: makeItems(24) });
    };

    // First call uses limit=4 — cache is populated at MAX (24 entries).
    const first = await svc.getSuggestions({ fetchImpl, limit: 4 });
    expect(first.runners.mflux.length).toBe(4);

    // Second call asks for limit=20 — must come from the same cache entry (no re-fetch).
    const callsAfterFirst = fetchCalls;
    const second = await svc.getSuggestions({ fetchImpl, limit: 20 });
    expect(fetchCalls).toBe(callsAfterFirst); // cache hit — no new HTTP
    expect(second.runners.mflux.length).toBe(20);
  });

  it('cache hit at limit < cached size returns the requested slice without re-fetching', async () => {
    // Build 24 distinct models so we can confirm slicing works end-to-end.
    const makeItems = (count) =>
      Array.from({ length: count }, (_, i) => buildModel(100 + i, `Lora-${i}`, 'Flux.1 D'));

    let fetchCalls = 0;
    const fetchImpl = async (url) => {
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) return mockJsonResponse(buildModel(Number(m[1]), `Curated`, 'Flux.1 D'));
      fetchCalls += 1;
      return mockJsonResponse({ items: makeItems(24) });
    };

    // First call: limit=24 — populates cache with 24 cards.
    const first = await svc.getSuggestions({ fetchImpl, limit: 24 });
    const fetchCallsAfterFirst = fetchCalls;
    expect(first.runners.mflux.length).toBe(24);

    // Second call: limit=8 — should hit the cache and return 8, not re-fetch.
    const second = await svc.getSuggestions({ fetchImpl, limit: 8 });
    expect(fetchCalls).toBe(fetchCallsAfterFirst); // no additional HTTP calls
    expect(second.runners.mflux.length).toBe(8);
    // The 8 returned entries should be the first 8 from the original 24.
    expect(second.runners.mflux[0].modelId).toBe(first.runners.mflux[0].modelId);
    expect(second.runners.mflux[7].modelId).toBe(first.runners.mflux[7].modelId);
  });

  it('force=true busts the cache', async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
      calls += 1;
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) return mockJsonResponse(buildModel(Number(m[1]), `C`, 'Flux.1 D'));
      return mockJsonResponse({ items: [] });
    };
    await svc.getSuggestions({ fetchImpl });
    const callsAfterFirst = calls;
    await svc.getSuggestions({ fetchImpl, force: true });
    expect(calls).toBeGreaterThan(callsAfterFirst);
  });

  it('curated card produces a per-runner-family installs map (one entry per family, first version wins)', async () => {
    const fetchImpl = async (url) => {
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) {
        const id = Number(m[1]);
        return mockJsonResponse({
          ...buildModel(id, 'Multi', 'Flux.1 D'),
          modelVersions: [
            // Most recent (first) per family wins. Two flux2 versions —
            // only the first should be in installs.flux2.
            { id: 100, baseModel: 'Flux.2', files: [{ name: 'a.safetensors', primary: true, sizeKB: 1024 }] },
            { id: 99, baseModel: 'Flux.2', files: [{ name: 'older.safetensors', primary: true, sizeKB: 900 }] },
            { id: 80, baseModel: 'Z-Image', files: [{ name: 'z.safetensors', primary: true, sizeKB: 800 }] },
            { id: 70, baseModel: 'Ernie-Image', files: [{ name: 'e.safetensors', primary: true, sizeKB: 700 }] },
            { id: 60, baseModel: 'Flux.1 D', files: [{ name: 'f1.safetensors', primary: true, sizeKB: 600 }] },
            // Unsupported base — shouldn't appear in installs
            { id: 50, baseModel: 'SDXL 1.0', files: [{ name: 's.safetensors', primary: true, sizeKB: 500 }] },
          ],
        });
      }
      return mockJsonResponse({ items: [] });
    };
    const out = await svc.getSuggestions({ fetchImpl });
    const card = out.curated[0];
    expect(card.installs).toBeDefined();
    expect(card.installs.flux2.versionId).toBe(100); // first match wins
    expect(card.installs['z-image'].versionId).toBe(80);
    expect(card.installs.ernie.versionId).toBe(70);
    expect(card.installs.mflux.versionId).toBe(60);
    // Unsupported base model excluded
    expect(card.installs.sdxl).toBeUndefined();
    // installUrl carries modelVersionId so the install path picks the right version
    expect(card.installs.flux2.installUrl).toMatch(/modelVersionId=100/);
  });

  it('searchLorasInFamily passes the keyword + cursor through to Civitai and returns nextCursor', async () => {
    let seenUrl = null;
    const fetchImpl = async (url) => {
      seenUrl = url;
      return mockJsonResponse({
        items: [buildModel(7001, 'Cyberpunk City', 'ZImageTurbo')],
        metadata: { nextCursor: 'CURSOR_2' },
      });
    };
    const out = await svc.searchLorasInFamily({
      runnerFamily: 'z-image',
      query: '  cyberpunk  ',
      cursor: 'CURSOR_1',
      limit: 12,
      fetchImpl,
    });
    const u = new URL(seenUrl);
    expect(u.searchParams.get('query')).toBe('cyberpunk'); // trimmed
    expect(u.searchParams.get('cursor')).toBe('CURSOR_1');
    expect(u.searchParams.get('limit')).toBe('12');
    expect(u.searchParams.getAll('baseModels')).toContain('ZImageTurbo');
    expect(out.runnerFamily).toBe('z-image');
    expect(out.query).toBe('cyberpunk');
    expect(out.items.length).toBe(1);
    expect(out.items[0].name).toBe('Cyberpunk City');
    expect(out.nextCursor).toBe('CURSOR_2');
  });

  it('searchLorasInFamily omits the query param for a blank keyword (top ranking) and returns null cursor when exhausted', async () => {
    let seenUrl = null;
    const fetchImpl = async (url) => {
      seenUrl = url;
      return mockJsonResponse({ items: [buildModel(7002, 'Top One', 'Flux.1 D')] }); // no metadata
    };
    const out = await svc.searchLorasInFamily({ runnerFamily: 'mflux', query: '', fetchImpl });
    const u = new URL(seenUrl);
    expect(u.searchParams.has('query')).toBe(false);
    expect(u.searchParams.has('cursor')).toBe(false);
    expect(out.query).toBe('');
    expect(out.nextCursor).toBe(null);
    expect(out.items[0].modelId).toBe(7002);
  });

  it('searchLorasInFamily shapes the card from the family-matching version, not modelVersions[0]', async () => {
    // A multi-base-model model whose NEWEST version is Flux.1 D but which also
    // carries a Z-Image version (which is why it matched a z-image search).
    const fetchImpl = async (url) => {
      if (/api\/v1\/models\/\d+$/.test(url)) return mockJsonResponse(buildModel(1, 'C', 'Flux.1 D'));
      return mockJsonResponse({
        items: [{
          id: 5000,
          name: 'Multi-base style',
          type: 'LORA',
          creator: { username: 'someone' },
          stats: { downloadCount: 10 },
          modelVersions: [
            { id: 900, baseModel: 'Flux.1 D', trainedWords: [], images: [], files: [{ name: 'flux.safetensors', primary: true, sizeKB: 100 }] },
            { id: 800, baseModel: 'ZImageTurbo', trainedWords: [], images: [], files: [{ name: 'z.safetensors', primary: true, sizeKB: 90 }] },
          ],
        }],
      });
    };
    const out = await svc.searchLorasInFamily({ runnerFamily: 'z-image', query: 'style', fetchImpl });
    expect(out.items.length).toBe(1);
    // Card must reflect the Z-Image version (800), not the newer Flux.1 D one (900).
    expect(out.items[0].versionId).toBe(800);
    expect(out.items[0].runnerFamily).toBe('z-image');
    expect(out.items[0].installUrl).toMatch(/modelVersionId=800/);
  });

  it('searchLorasInFamily drops a model with no installable version for the family', async () => {
    const fetchImpl = async (url) => {
      if (/api\/v1\/models\/\d+$/.test(url)) return mockJsonResponse(buildModel(1, 'C', 'Flux.1 D'));
      return mockJsonResponse({
        items: [{
          id: 5001,
          name: 'Wrong family only',
          type: 'LORA',
          modelVersions: [
            { id: 700, baseModel: 'Flux.1 D', files: [{ name: 'a.safetensors', primary: true, sizeKB: 50 }] },
          ],
        }],
      });
    };
    // Civitai shouldn't return this for a z-image search, but if it does we must
    // not surface a Flux card under the Z-Image header.
    const out = await svc.searchLorasInFamily({ runnerFamily: 'z-image', query: 'x', fetchImpl });
    expect(out.items.length).toBe(0);
  });

  it('searchLorasInFamily does not touch the cached suggestions (live, uncached)', async () => {
    let searchCalls = 0;
    const fetchImpl = async (url) => {
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) return mockJsonResponse(buildModel(Number(m[1]), 'Curated', 'Flux.1 D'));
      searchCalls += 1;
      return mockJsonResponse({ items: [buildModel(1, 'X', 'Flux.1 D')] });
    };
    await svc.searchLorasInFamily({ runnerFamily: 'mflux', query: 'a', fetchImpl });
    await svc.searchLorasInFamily({ runnerFamily: 'mflux', query: 'a', fetchImpl });
    // Two live searches → two HTTP calls (no caching).
    expect(searchCalls).toBe(2);
  });

  it('curated card derives runnerFamilies from ALL the model versions', async () => {
    const fetchImpl = async (url) => {
      const m = url.match(/api\/v1\/models\/(\d+)$/);
      if (m) {
        // Multi-version model — Flux.1 D + Flux.2.
        const id = Number(m[1]);
        return mockJsonResponse({
          ...buildModel(id, 'Multi', 'Flux.1 D'),
          modelVersions: [
            { id: id * 10, baseModel: 'Flux.1 D', trainedWords: [], images: [], files: [{ name: 'a.safetensors', primary: true }] },
            { id: id * 10 + 1, baseModel: 'Flux.2', trainedWords: [], images: [], files: [{ name: 'b.safetensors', primary: true }] },
          ],
        });
      }
      return mockJsonResponse({ items: [] });
    };
    const out = await svc.getSuggestions({ fetchImpl });
    const card = out.curated[0];
    expect(card.runnerFamilies).toContain('mflux');
    expect(card.runnerFamilies).toContain('flux2');
  });
});

describe('Discover "Show mature" (nsfw)', () => {
  const withImages = (model) => ({
    ...model,
    modelVersions: model.modelVersions.map((v) => ({
      ...v,
      images: [
        { url: `https://civitai.com/${model.id}-first.jpg`, nsfwLevel: 8 },
        { url: `https://civitai.com/${model.id}-tame.jpg`, nsfwLevel: 1 },
      ],
    })),
  });
  const makeFetch = (urls) => async (url) => {
    urls.push(url);
    const m = url.match(/api\/v1\/models\/(\d+)$/);
    if (m) return mockJsonResponse(withImages(buildModel(Number(m[1]), `Curated-${m[1]}`, 'Flux.1 D')));
    const search = new URL(url);
    const bm = search.searchParams.getAll('baseModels')[0];
    return mockJsonResponse({ items: [withImages(buildModel(7000, `Top-${bm}`, bm))] });
  };
  const searchUrls = (urls) => urls.filter((u) => u.includes('/models?'));

  it('getSuggestions sends nsfw=true to Civitai and uses the first preview image', async () => {
    const urls = [];
    const out = await svc.getSuggestions({ fetchImpl: makeFetch(urls), nsfw: true });
    expect(searchUrls(urls).length).toBeGreaterThan(0);
    for (const u of searchUrls(urls)) expect(new URL(u).searchParams.get('nsfw')).toBe('true');
    expect(out.runners.mflux[0].previewImageUrl).toContain('7000-first.jpg');
    expect(out.curated[0].previewImageUrl).toContain('-first.jpg');
  });

  it('getSuggestions defaults to nsfw=false and the tamest preview image', async () => {
    const urls = [];
    const out = await svc.getSuggestions({ fetchImpl: makeFetch(urls) });
    for (const u of searchUrls(urls)) expect(new URL(u).searchParams.get('nsfw')).toBe('false');
    expect(out.runners.mflux[0].previewImageUrl).toContain('7000-tame.jpg');
    expect(out.curated[0].previewImageUrl).toContain('-tame.jpg');
  });

  it('caches the SFW and mature top-N separately', async () => {
    const urls = [];
    const fetchImpl = makeFetch(urls);
    const sfw = await svc.getSuggestions({ fetchImpl });
    const afterSfw = searchUrls(urls).length;
    const mature = await svc.getSuggestions({ fetchImpl, nsfw: true });
    // Mature must not be served from the SFW cache entry.
    expect(searchUrls(urls).length).toBeGreaterThan(afterSfw);
    expect(sfw.runners.mflux[0].previewImageUrl).toContain('tame');
    expect(mature.runners.mflux[0].previewImageUrl).toContain('first');
    const afterMature = urls.length;
    // Both flags are now cached independently.
    const sfwAgain = await svc.getSuggestions({ fetchImpl });
    const matureAgain = await svc.getSuggestions({ fetchImpl, nsfw: true });
    expect(urls.length).toBe(afterMature);
    expect(sfwAgain.runners.mflux[0].previewImageUrl).toContain('tame');
    expect(matureAgain.runners.mflux[0].previewImageUrl).toContain('first');
    expect(sfwAgain.curated[0].previewImageUrl).toContain('tame');
    expect(matureAgain.curated[0].previewImageUrl).toContain('first');
  });

  it('searchLorasInFamily forwards nsfw and picks the matching preview', async () => {
    const urls = [];
    const fetchImpl = makeFetch(urls);
    const mature = await svc.searchLorasInFamily({ runnerFamily: 'mflux', query: 'a', nsfw: true, fetchImpl });
    expect(new URL(urls.at(-1)).searchParams.get('nsfw')).toBe('true');
    expect(mature.items[0].previewImageUrl).toContain('first');
    const sfw = await svc.searchLorasInFamily({ runnerFamily: 'mflux', query: 'a', fetchImpl });
    expect(new URL(urls.at(-1)).searchParams.get('nsfw')).toBe('false');
    expect(sfw.items[0].previewImageUrl).toContain('tame');
  });
});
