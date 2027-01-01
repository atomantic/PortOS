import { describe, it, expect } from 'vitest';
import {
  catalogSizeBytes, entryIdsForBackend, findCatalogEntryForInstalledModel,
  BACKENDS, isBackend, LOCAL_LLM_CATALOG, LOCAL_LLM_CATEGORIES, getCatalog, searchCatalog,
  mapModelToBackend, getOllamaImportSpec, normalizeLmStudioGetTarget, lmStudioHfFallbackTarget
} from './localLlmCatalog.js';

describe('localLlmCatalog', () => {
  describe('isBackend', () => {
    it('accepts the two known backends and rejects everything else', () => {
      expect(BACKENDS).toEqual(['ollama', 'lmstudio']);
      expect(isBackend('ollama')).toBe(true);
      expect(isBackend('lmstudio')).toBe(true);
      expect(isBackend('file')).toBe(false);
      expect(isBackend(undefined)).toBe(false);
    });
  });

  describe('findCatalogEntryForInstalledModel', () => {
    it.each(BACKENDS)('matches the full %s catalog projection for canonical IDs and aliases', (backend) => {
      const entries = LOCAL_LLM_CATALOG.filter((entry) => entry[backend]);
      const ids = entries.flatMap((entry) => entryIdsForBackend(entry, backend));
      for (const id of ids) {
        const normalizedVariant = backend === 'ollama'
          ? ` ${id.toUpperCase()}${id.includes(':') ? '' : ':latest'} `
          : ` ${id.toUpperCase()} `;
        for (const model of [id, { id: normalizedVariant }]) {
          const expected = getCatalog(backend, [model], { includeResearchCandidates: true }).find((entry) => entry.installed);
          expect(expected, id).toBeDefined();
          expect(findCatalogEntryForInstalledModel(backend, model), id).toStrictEqual(expected);
        }
      }
    });

    it.each([
      [{ id: 'Inkling-2-Mini:latest', format: 'gguf' }, 'inkling-2-mini'],
      [{ id: 'Inkling-2-Mini:latest', format: 'mlx' }, 'inkling-2-mini-mlx'],
      [{ id: 'inkling-2-mini' }, undefined],
      [{ id: 'deepseek-r1:8b', family: 'qwen3' }, 'deepseek-r1-8b'],
      [{ id: 'deepseek-r1:8b', family: 'llama' }, undefined],
      [{ id: 'deepseek-r1:8b', family: 'unknown' }, undefined],
      [{ id: 'gemma4:custom' }, undefined],
    ])('preserves Ollama identity for %j', (model, key) => {
      const expected = getCatalog('ollama', [model]).find((entry) => entry.installed);
      expect(expected?.key).toBe(key);
      expect(findCatalogEntryForInstalledModel('ollama', model)).toStrictEqual(expected);
    });

    it.each(['llama', 'mtplx', 'splash', 'slotstream'])('keeps %s outside the curated catalog', (backend) => {
      const model = { id: 'lmstudio-community/Gemma-4-12B-it-GGUF' };
      expect(getCatalog(backend, [model])).toEqual([]);
      expect(findCatalogEntryForInstalledModel(backend, model)).toBeUndefined();
    });
  });

  describe('getCatalog', () => {
    it('keeps reduced-safeguard candidates separate with dated provenance and no unreviewed publishers', () => {
      const models = getCatalog('lmstudio');
      expect(getCatalog('ollama').filter(m => m.category === 'security-uncensored').map(m => m.key)).toEqual(['huihui-inkling-2-mini-abliterated-gguf', 'qwen38-27b-uncensored-gguf']);
      expect(models.every(m => m.publisherReview !== 'unreviewed')).toBe(true);
      const security = models.filter(m => m.category === 'security-uncensored');
      expect(security.map(m => m.key)).toEqual(['huihui-inkling-2-mini-abliterated-gguf', 'atomicchat-qwen4-35b-a3b-uncensored']);
      for (const model of security) {
        expect(model.recommendedFor).toEqual(['security-uncensored']);
        expect(model.provenance).toMatchObject({ checkedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), baseModel: expect.stringMatching(/^(Qwen\/Qwen3\.8-27B|Qwen\/Qwen4-35B-A3B|thinkingmachines\/Inkling-2-Mini)$/) });
        expect(model.warning).toContain('sandbox');
      }
    });

    it('retains installed research candidates while leaving uninstalled alternatives out of recommendations', () => {
      const id = 'https://huggingface.co/AtomicChat/Inkling-2-Mini-Uncensored-GGUF';
      expect(getCatalog('lmstudio').some(m => m.key === 'inkling-2-mini-uncensored-gguf')).toBe(false);
      expect(getCatalog('lmstudio', [id]).find(m => m.key === 'inkling-2-mini-uncensored-gguf')).toMatchObject({ installed: true });
    });

    it('projects entries onto the backend-specific install id', () => {
      const ollama = getCatalog('ollama');
      const gemma = ollama.find((m) => m.key === 'gemma4-12b');
      expect(gemma.id).toBe('gemma4:12b');
      expect(gemma.category).toBe('general');
      const lms = getCatalog('lmstudio');
      const gemmaLms = lms.find((m) => m.key === 'gemma4-12b');
      expect(gemmaLms.id).toBe('lmstudio-community/gemma-4-12B-it-GGUF');
    });

    it('offers Muse Glimmer 1.5 as an optional Ollama and LM Studio coding model', () => {
      const glimmer = getCatalog('ollama', []).find(entry => entry.key === 'muse-glimmer-1.5-30b');
      expect(glimmer).toMatchObject({
        id: 'muse-glimmer-1.5:30b',
        category: 'coding',
        contextLength: 1048576,
        capabilities: expect.arrayContaining(['code', 'tools', 'vision', 'reasoning']),
        publisherReview: 'established-publisher',
        installed: false,
      });
      expect(glimmer.note).toContain('Ollama 0.40.25');
      expect(findCatalogEntryForInstalledModel('ollama', 'muse-glimmer-1.5:latest')).toMatchObject({
        key: glimmer.key, installed: true,
      });
      const glimmerLms = getCatalog('lmstudio', []).find(entry => entry.key === 'muse-glimmer-1.5-30b');
      expect(glimmerLms).toMatchObject({
        id: 'lmstudio-community/Muse-Glimmer-1.5-30B-GGUF',
        category: 'coding',
        publisherReview: 'established-publisher',
      });
      expect(mapModelToBackend('ollama', 'muse-glimmer-1.5:30b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Muse-Glimmer-1.5-30B-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'unsloth/Muse-Glimmer-1.5-30B-GGUF', 'ollama'))
        .toEqual({ targetId: 'muse-glimmer-1.5:30b', exact: true });
    });

    it('retires the original Muse Glimmer from install suggestions without losing its exact migration mapping', () => {
      const ollama = 'muse-glimmer:30b';
      const lmstudio = 'lmstudio-community/Muse-Glimmer-30B-GGUF';
      expect(searchCatalog('ollama', 'muse-glimmer', [ollama]).map(model => model.id))
        .toEqual(['muse-glimmer-1.5:30b']);
      expect(searchCatalog('lmstudio', 'muse-glimmer', [lmstudio]).map(model => model.id))
        .toEqual(['lmstudio-community/Muse-Glimmer-1.5-30B-GGUF']);
      expect(mapModelToBackend('ollama', ollama, 'lmstudio')).toEqual({ targetId: lmstudio, exact: true });
      expect(mapModelToBackend('lmstudio', lmstudio, 'ollama')).toEqual({ targetId: ollama, exact: true });
    });

    it('excludes non-installable reference-only entries by default and includes them when includeReferences is true', () => {
      expect(getCatalog('ollama').length).toBe(LOCAL_LLM_CATALOG.filter((e) => e.ollama && (!e.recommendationBackends || e.recommendationBackends.includes('ollama'))).length);
      for (const backend of BACKENDS) {
        expect(getCatalog(backend).some((m) => m.installable === false)).toBe(false);
        expect(getCatalog(backend).some((m) => m.key === 'orcarouter-inkling-2-mini-abliterated')).toBe(false);
        expect(getCatalog(backend, [], { includeReferences: true }).find((m) => m.key === 'orcarouter-inkling-2-mini-abliterated')).toMatchObject({
          id: 'orcarouter/Inkling-2-Mini-abliterated',
          installable: false,
          gated: true,
        });
      }
    });

    it.each(BACKENDS)('offers the gated OrcaRouter source as a research reference only when includeReferences is enabled on %s', (backend) => {
      const repo = 'orcarouter/Inkling-2-Mini-abliterated';
      expect(searchCatalog(backend, repo).find((m) => m.repository === repo)).toBeUndefined();
      const model = searchCatalog(backend, repo, [], { includeReferences: true }).find((m) => m.repository === repo);
      expect(model).toMatchObject({
        id: repo, repository: repo, gated: true, installable: false, installed: false,
        recommendedFor: ['security-uncensored'], reducedSafeguards: true,
        publisherReview: 'metadata-reviewed',
        provenance: { metadataOnly: true, baseModel: 'thinkingmachines/Inkling-2-Mini' },
      });
      expect(findCatalogEntryForInstalledModel(backend, repo)).toBeUndefined();
    });

    it('computes backend-aware gating: ungated for bare Ollama registry tags, gated for direct hf.co gated repos', () => {
      const ollama = getCatalog('ollama');
      expect(ollama.find((m) => m.key === 'gemma3-4b-it')).toMatchObject({
        id: 'gemma3:4b',
        repository: 'google/gemma-3-4b-it',
        gated: false,
      });
      const gatedHfOllama = getCatalog('ollama', [], { includeResearchCandidates: true })
        .find((m) => m.key === 'orcarouter-inkling-2-mini-abliterated-gguf-reference');
      expect(gatedHfOllama).toMatchObject({
        id: 'hf.co/orcarouter/Inkling-2-Mini-abliterated-GGUF',
        gated: true,
      });
      expect(ollama.find((m) => m.key === 'qwen38-27b-uncensored-gguf')).toMatchObject({
        id: 'hf.co/orcarouter/Qwen3.8-27B-Uncensored-GGUF:Q4_K_M',
        repository: 'orcarouter/Qwen3.8-27B-Uncensored-GGUF',
        gated: true,
      });
    });

    it('lists models of another managed runtime only on request, pointing at that runtime', () => {
      const managed = (options) => getCatalog('ollama', [], options).filter((entry) => entry.managedRuntime);
      expect(managed()).toEqual([]);
      expect(managed({ includeManagedRuntimes: true }).map(({ key, managedRuntime, reducedSafeguards }) => ({ key, managedRuntime, reducedSafeguards }))).toEqual([
        { key: 'ajax-9b-mlx-4bit', managedRuntime: 'omlx', reducedSafeguards: true },
        { key: 'ajax-9b-mlx-8bit', managedRuntime: 'omlx', reducedSafeguards: true },
      ]);
    });

    it('keeps every primary and secondary recommendation category known', () => {
      const categories = new Set(LOCAL_LLM_CATEGORIES.map((c) => c.id));
      expect(LOCAL_LLM_CATALOG.every((entry) => categories.has(entry.category))).toBe(true);
      expect(LOCAL_LLM_CATALOG.every((entry) => (
        Array.isArray(entry.recommendedFor)
        && entry.recommendedFor.includes(entry.category)
        && entry.recommendedFor.every((category) => categories.has(category))
      ))).toBe(true);
    });

    it('marks installed models (tag-insensitive for Ollama)', () => {
      const list = getCatalog('ollama', ['glm-4.7-flash:latest']);
      expect(list.find((m) => m.id === 'glm-4.7-flash').installed).toBe(true);
      expect(list.find((m) => m.id === 'gemma4:12b').installed).toBe(false);
    });

    it('matches LM Studio installed ids despite the -GGUF suffix / publisher prefix', () => {
      const list = getCatalog('lmstudio', ['lmstudio-community/gemma-4-12B-it-GGUF']);
      expect(list.find((m) => m.key === 'gemma4-12b').installed).toBe(true);
    });

    it('gates the current Qwen MLX recommendations to Apple Silicon', () => {
      const mlxKey = 'qwen3.8-27b-mlx-4bit';
      const uncensoredKey = 'qwen3.8-27b-uncensored-mlx';
      expect(getCatalog('lmstudio').find((m) => m.key === mlxKey)).toMatchObject({
        format: 'mlx',
        id: 'mlx-community/Qwen3.8-27B-4bit'
      });
      expect(getCatalog('ollama', [], { appleSilicon: true }).find((m) => m.key === mlxKey)).toMatchObject({
        format: 'mlx',
        id: 'qwen3.8:27b-mlx'
      });
      expect(getCatalog('ollama', ['qwen3.8:27b-mlx'], { appleSilicon: true })
        .find((m) => m.key === mlxKey)?.installed).toBe(true);
      expect(getCatalog('lmstudio', ['lmstudio-community/Qwen3.8-27B-MLX-4bit'])
        .find((m) => m.key === mlxKey)?.installed).toBe(true);
      expect(getCatalog('lmstudio', [], { appleSilicon: true }).some((m) => m.key === mlxKey)).toBe(true);
      expect(getCatalog('lmstudio', [], { appleSilicon: false }).some((m) => m.key === mlxKey)).toBe(false);
      expect(getCatalog('ollama', [], { appleSilicon: false }).some((m) => m.key === mlxKey)).toBe(false);
      expect(getCatalog('ollama').some(m => m.key === uncensoredKey)).toBe(false);
      expect(getCatalog('lmstudio', [], { appleSilicon: true, includeResearchCandidates: true }).find((m) => m.key === uncensoredKey)).toMatchObject({
        format: 'mlx',
        id: 'https://huggingface.co/orcarouter/Qwen3.8-27B-Uncensored-MLX',
        note: expect.stringContaining('Sandbox required'),
        repository: 'orcarouter/Qwen3.8-27B-Uncensored-MLX',
        gated: false
      });
      expect(getCatalog('lmstudio', ['orcarouter/Qwen3.8-27B-Uncensored-MLX'], { appleSilicon: true, includeResearchCandidates: true })
        .find((m) => m.key === uncensoredKey)?.installed).toBe(true);
      expect(getCatalog('lmstudio', [], { appleSilicon: false, includeResearchCandidates: true }).some((m) => m.key === uncensoredKey)).toBe(false);
      expect(getCatalog('ollama', [], { appleSilicon: true, includeResearchCandidates: true }).find((m) => m.key === uncensoredKey)).toMatchObject({
        format: 'mlx',
        id: 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit',
        size: '16.1 GB'
      });
      expect(getCatalog('ollama', ['orcarouter/qwen3.8-27b-uncensored-mlx:4bit'], { appleSilicon: true, includeResearchCandidates: true })
        .find((m) => m.key === uncensoredKey)?.installed).toBe(true);
      expect(getCatalog('ollama', [], { appleSilicon: false, includeResearchCandidates: true }).some((m) => m.key === uncensoredKey)).toBe(false);
    });

    it('offers security specialists separately from reduced-safeguard models on both runtimes', () => {
      for (const backend of ['ollama', 'lmstudio']) {
        const specialists = getCatalog(backend).filter((m) => m.category === 'security');
        expect(specialists.map((m) => m.key)).toEqual(['vulnllm-r-7b-gguf', 'foundation-sec-8b-reasoning']);
        for (const model of specialists) {
          expect(model.id).toContain('Q8_0');
          expect(model.recommendedFor).toEqual(['security']);
          expect(model.reducedSafeguards).toBe(false);
          expect(model.publisherReview).toBe('established-publisher');
        }
      }
    });

    it('returns [] for an unknown backend', () => {
      expect(getCatalog('nope')).toEqual([]);
    });

    it('ships the small tool-calling models recommended for the voice fast-path tier-3', () => {
      const ollama = getCatalog('ollama');
      const lms = getCatalog('lmstudio');
      const hermesO = ollama.find((m) => m.key === 'hermes-3-llama-3.1-8b');
      const qwen3bO = ollama.find((m) => m.key === 'qwen2.5-3b');
      // Present on both backends…
      expect(hermesO?.id).toBe('hermes3');
      expect(lms.find((m) => m.key === 'hermes-3-llama-3.1-8b')?.id).toBe('NousResearch/Hermes-3-Llama-3.1-8B-GGUF');
      expect(qwen3bO?.id).toBe('hf.co/lmstudio-community/Qwen2.5-3B-Instruct-GGUF:Q4_K_M');
      expect(lms.find((m) => m.key === 'qwen2.5-3b')?.id).toBe('lmstudio-community/Qwen2.5-3B-Instruct-GGUF');
      // …and both advertise tool use (the reason they're recommended here).
      expect(hermesO.capabilities).toContain('tools');
      expect(qwen3bO.capabilities).toContain('tools');
    });

    it('keeps catalog keys unique', () => {
      const keys = LOCAL_LLM_CATALOG.map((e) => e.key);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it('surfaces a documented context window as contextLength, null otherwise', () => {
      const ollama = getCatalog('ollama');
      // granite4.2-8b documents a 128K window.
      expect(ollama.find((m) => m.key === 'granite4.2-8b').contextLength).toBe(131072);
      // qwen3.8-27b documents a native 256K window.
      expect(ollama.find((m) => m.key === 'qwen3.8-27b').contextLength).toBe(262144);
      // Entries whose real window isn't a documented round number expose null
      // (never undefined) rather than an invented one.
      expect(ollama.find((m) => m.key === 'glm-4.7-flash').contextLength).toBeNull();
    });

    it('marks Qwen3.8 as the flagship general model without hiding its coding and vision use cases', () => {
      const qwen = getCatalog('ollama').find((m) => m.key === 'qwen3.8-27b');
      expect(qwen).toMatchObject({
        category: 'general',
        featured: { label: 'Best Qwen3.8 path' },
        id: 'hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M',
        size: '16.5 GB',
        repository: 'unsloth/Qwen3.8-27B-GGUF',
      });
      expect(qwen.note).toMatch(/Dynamic 3\.0/i);
      expect(qwen.recommendedFor).toEqual(expect.arrayContaining(['general', 'coding', 'reasoning', 'vision']));
      expect(qwen.capabilities).toEqual(expect.arrayContaining(['code', 'tools', 'vision']));
    });

    it('keeps the older coding baseline without featuring it and preserves the fiction specialist', () => {
      expect(getCatalog('ollama').find((m) => m.key === 'qwen3-coder-30b')).toMatchObject({
        id: 'qwen3-coder:30b',
        category: 'coding',
        featured: null,
        capabilities: ['chat', 'code', 'tools'],
      });
      expect(getCatalog('ollama').find((m) => m.key === 'qwen3.6-fable-fusion')).toMatchObject({
        category: 'writing',
        featured: { label: 'Best fiction candidate' },
      });
    });

    it('still treats an older Unsloth Q4_K_M install as the same Qwen3.8 catalog entry', () => {
      const qwen = getCatalog('ollama', ['hf.co/unsloth/Qwen3.8-27B-GGUF:Q4_K_M'])
        .find((m) => m.key === 'qwen3.8-27b');
      expect(qwen.installed).toBe(true);
      expect(qwen.id).toBe('hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M');
    });

    it('never lists an Ollama `:cloud` tag — those manifests carry no local weights', () => {
      expect(LOCAL_LLM_CATALOG.every((e) => !/(?:^|:)cloud$/.test(e.ollama || ''))).toBe(true);
    });

    it('offers and features the Inkling 2 Mini GGUF through both runtimes', () => {
      const lmstudio = getCatalog('lmstudio').find((m) => m.key === 'inkling-2-mini');
      expect(lmstudio).toMatchObject({
        id: 'https://huggingface.co/lmstudio-community/Inkling-2-Mini-GGUF',
        category: 'general',
        contextLength: 1048576,
        capabilities: expect.arrayContaining(['tools', 'vision', 'reasoning']),
        publisherReview: 'established-publisher',
      });
      expect(lmstudio.featured?.label).toBe('Coding pick on supported Macs');
      const ollamaId = 'inkling-2-mini:26b-a5b-iq4_NL';
      expect(getCatalog('ollama', [ollamaId], { appleSilicon: false }).find((m) => m.key === 'inkling-2-mini'))
        .toMatchObject({ id: ollamaId, size: '19 GB', installed: true });
      expect(catalogSizeBytes('ollama', ollamaId)).toBe(19 * 1024 ** 3);
      expect(mapModelToBackend('ollama', ollamaId, 'lmstudio'))
        .toEqual({ targetId: lmstudio.id, exact: true });
    });

    it('offers the Inkling 2 Mini MLX build through Ollama on Apple Silicon only', () => {
      const key = 'inkling-2-mini-mlx';
      const id = 'inkling-2-mini:26b-a5b-nvfp4';
      expect(getCatalog('ollama', [id], { appleSilicon: true }).find((m) => m.key === key))
        .toMatchObject({ format: 'mlx', id, installed: true });
      expect(getCatalog('ollama', [], { appleSilicon: false }).some((m) => m.key === key)).toBe(false);
      expect(getCatalog('lmstudio', [], { appleSilicon: true }).some((m) => m.key === key)).toBe(false);
      expect(mapModelToBackend('ollama', id, 'lmstudio')).toEqual({ targetId: null, exact: false });
    });

    it('recommends Gemma 4 26B for voice and E4B for lighter chat', () => {
      const models = searchCatalog('ollama', 'chat');
      expect(models.find((m) => m.id === 'gemma4:26b')).toMatchObject({
        recommendedFor: expect.arrayContaining(['chat']),
        featured: { label: 'Voice Call pick' },
      });
      expect(models.find((m) => m.id === 'gemma4:e4b')).toMatchObject({
        recommendedFor: expect.arrayContaining(['lightweight', 'chat']),
        featured: { label: 'Smaller everyday model' },
      });
    });

    it.each([
      ['ministral-3:8b', 'lmstudio-community/Ministral-3-8B-Instruct-2512-GGUF'],
      ['deepseek-r1:70b', 'lmstudio-community/DeepSeek-R1-Distill-Llama-70B-GGUF'],
      ['qwen2.5-coder:14b', 'lmstudio-community/Qwen2.5-Coder-14B-Instruct-GGUF'],
    ])('retires %s from suggestions without breaking installed-model migration', (ollama, lmstudio) => {
      expect(getCatalog('ollama', [ollama]).some((m) => m.id === ollama)).toBe(false);
      expect(getCatalog('lmstudio', [lmstudio]).some((m) => m.id === lmstudio)).toBe(false);
      expect(mapModelToBackend('ollama', ollama, 'lmstudio')).toEqual({ targetId: lmstudio, exact: true });
      expect(mapModelToBackend('lmstudio', lmstudio, 'ollama')).toEqual({ targetId: ollama, exact: true });
    });

    it('ships the refreshed local models for reasoning, coding, and multilingual categories', () => {
      const ollama = getCatalog('ollama');
      expect(ollama.find((m) => m.key === 'deepseek-r1-8b')?.id).toBe('deepseek-r1:8b-0528-qwen3-q4_K_M');
      expect(ollama.find((m) => m.key === 'gemma3-27b-it')).toMatchObject({
        id: 'gemma3:27b',
        category: 'general',
        recommendedFor: expect.arrayContaining(['general', 'reasoning']),
        repository: 'google/gemma-3-27b-it',
        gated: false,
        capabilities: ['chat', 'vision'],
        contextLength: 131072,
      });
      expect(ollama.find((m) => m.key === 'gemma3-27b-it').featured).toBeNull();
      expect(ollama.find((m) => m.key === 'gemma3-27b-it').capabilities).not.toContain('tools');
      // Gemma 4 is newer, but its native function-calling capability makes it
      // ineligible for the read-only Security Scan model pin.
      expect(ollama.find((m) => m.key === 'gemma4-12b').capabilities).toContain('tools');
      expect(ollama.find((m) => m.key === 'gpt-oss-20b').capabilities).toContain('tools');
      expect(ollama.find((m) => m.key === 'qwen2.5-coder-7b')?.id).toBe('qwen2.5-coder:7b');
      expect(ollama.find((m) => m.key === 'gemma4-e4b')?.id).toBe('gemma4:e4b');
      expect(ollama.find((m) => m.key === 'translategemma-12b')?.id).toBe('translategemma:12b');
      expect(ollama.find((m) => m.key === 'aya-expanse-8b')?.id).toBe('aya-expanse:8b');
      expect(ollama.find((m) => m.key === 'nemotron-3.5-lightning')?.id).toBe('nemotron-3.5-lightning:30b');
      expect(ollama.find((m) => m.key === 'nemotron-3.5-bolt')?.id).toBe('nemotron-3.5-bolt');
      expect(ollama.find((m) => m.key === 'ministral-3-3b')?.id).toBe('ministral-3:3b');
      expect(ollama.find((m) => m.key === 'gemma4-e2b')).toMatchObject({ id: 'gemma4:e2b', size: '4.6 GB' });
      expect(ollama.find((m) => m.key === 'gpt-oss-20b')).toMatchObject({ id: 'gpt-oss:20b', size: '14 GB' });
      expect(ollama.find((m) => m.key === 'gpt-oss-120b')?.id).toBe('gpt-oss:120b');
      expect(ollama.find((m) => m.key === 'lfm3-1.7b')?.id).toBe('lfm3:1.7b');
      expect(ollama.find((m) => m.key === 'lfm3-vl-2b')?.id).toBe('lfm3-vl:2b');
      expect(ollama.find((m) => m.key === 'lfm3-audio-2b')?.id).toBe('lfm3-audio');
      expect(ollama.find((m) => m.key === 'lfm3-omni-2b')?.id).toBe('lfm3-omni');
      expect(ollama.find((m) => m.key === 'nemotron-3.5-super-120b')?.id).toBe('nemotron-3.5-super');
      expect(ollama.find((m) => m.key === 'nemotron-3.5-bolt-e4b')?.id).toBe('nemotron-3.5-bolt:e4b');
      expect(ollama.find((m) => m.key === 'granite4.2-30b')?.id).toBe('granite4.2:30b');
      expect(ollama.find((m) => m.key === 'ornith-1.5-9b')?.id).toBe('ornith-1.5:9b');
      expect(ollama.find((m) => m.key === 'ornith-1.5-35b-a3b')?.id).toBe('ornith-1.5:35b');
      expect(ollama.find((m) => m.key === 'ornith-1.5-122b-a10b')?.id).toBe('ornith-1.5:122b');
      expect(ollama.find((m) => m.key === 'mimo-v2.6-9b')?.id).toBe('mimo-v2.6:9b');
      expect(ollama.find((m) => m.key === 'laguna-xs-2.1')?.id).toBe('laguna-xs-2.1');
      expect(ollama.find((m) => m.key === 'qwen3-coder-next')?.id).toBe('qwen3-coder-next');
      expect(ollama.find((m) => m.key === 'glm-ocr')?.id).toBe('glm-ocr');
      expect(ollama.find((m) => m.key === 'flint-1.1-40b-a2b')).toMatchObject({
        id: 'flint-1.1:40b-a2b',
        size: '24 GB',
        contextLength: 262144,
      });
      expect(ollama.some((m) => m.key === 'flint-40b-a2b')).toBe(false);
      expect(ollama.find((m) => m.key === 'qwen4-35b-a3b')).toMatchObject({
        id: 'qwen4:35b-a3b',
        category: 'general',
        featured: null,
        size: '37 GB',
        contextLength: 1048576,
        publisherReview: 'established-publisher',
      });
      expect(getCatalog('ollama', [], { appleSilicon: true }).find((m) => m.key === 'molmo3-8b')).toMatchObject({
        id: 'molmo3:8b',
        category: 'vision',
        format: 'mlx',
        size: '7.4 GB',
        contextLength: 16384,
        publisherReview: 'established-publisher',
      });
      expect(getCatalog('ollama', [], { appleSilicon: false }).some((m) => m.key === 'molmo3-8b')).toBe(false);
      expect(ollama.find((m) => m.key === 'embeddinggemma-2-270m')).toMatchObject({
        id: 'embeddinggemma-2:270m',
        contextLength: 8192,
      });
      expect(ollama.find((m) => m.key === 'mistral-5-nano-95b-a7b')).toMatchObject({
        id: 'mistral-5-nano:95b-a7b',
        category: 'general',
        featured: null,
        size: '53 GB',
        contextLength: 1048576,
        publisherReview: 'established-publisher',
      });
      expect(ollama.find((m) => m.key === 'bonsai-2.5-27b')).toMatchObject({
        id: 'hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:Ternary-Bonsai-2.5-27B-Q2_0.gguf',
        category: 'lightweight',
        size: '8.3 GB',
        contextLength: 262144,
        publisherReview: 'established-publisher',
      });
      expect(ollama.some((m) => m.key === 'bonsai-2-27b')).toBe(false);
      expect(ollama.find((m) => m.key === 'nemotron-cascade-3-30b-a3b')).toMatchObject({
        id: 'hf.co/bartowski/Nemotron-Labs-Cascade-3-30B-A3B-GGUF:Q4_K_M',
        category: 'reasoning',
        size: '24.7 GB',
        contextLength: 1048576,
        publisherReview: 'established-publisher',
      });
      expect(ollama.some((m) => m.key === 'nemotron-cascade-2-30b-a3b')).toBe(false);
      expect(ollama.find((m) => m.key === 'qwen3-embedding-0.6b')).toMatchObject({
        id: 'qwen3-embedding:0.6b',
        category: 'embedding',
        size: '639 MB',
        contextLength: 32768,
        publisherReview: 'established-publisher',
      });
      expect(ollama.find((m) => m.key === 'qwen3-embedding-8b')).toMatchObject({
        id: 'qwen3-embedding:8b',
        category: 'embedding',
        size: '4.7 GB',
        contextLength: 40960,
        publisherReview: 'established-publisher',
      });
      expect(ollama.some((m) => m.key === 'llama3.2-vision-11b')).toBe(false);
    });
  });

  describe('searchCatalog', () => {
    it('returns everything for an empty query', () => {
      expect(searchCatalog('ollama', '').length).toBe(getCatalog('ollama').length);
    });
    it('filters by name, family, and description', () => {
      expect(searchCatalog('ollama', 'coding').some((m) => m.key === 'qwen3.6-35b-a3b')).toBe(true);
      expect(searchCatalog('ollama', 'coding').some((m) => m.key === 'qwen3.8-27b')).toBe(true);
      expect(searchCatalog('ollama', 'vision').some((m) => m.key === 'qwen3-vl-8b')).toBe(true);
      expect(searchCatalog('ollama', 'embedding').some((m) => m.key === 'nomic-embed-text-v2-moe')).toBe(true);
      expect(searchCatalog('ollama', 'zzzznotamodel')).toEqual([]);
    });
  });

  describe('mapModelToBackend', () => {
    it('maps a known model exactly across backends', () => {
      expect(mapModelToBackend('ollama', 'gemma4:12b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/gemma-4-12B-it-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'lmstudio-community/gemma-4-12B-it-GGUF', 'ollama'))
        .toEqual({ targetId: 'gemma4:12b', exact: true });
      expect(mapModelToBackend('ollama', 'gemma4:e4b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/gemma-4-E4B-it-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'translategemma:12b', 'lmstudio'))
        .toEqual({ targetId: 'mradermacher/translategemma-12b-it-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'lmstudio-community/TranslateGemma-12B-IT-GGUF', 'ollama'))
        .toEqual({ targetId: 'translategemma:12b', exact: true });
      expect(mapModelToBackend('ollama', 'qwen3.6:27b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Qwen3.6-27B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'magistral:24b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Magistral-Small-2509-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'nemotron-3.5-lightning:30b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'nemotron-3.5-bolt', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'ministral-3:3b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Ministral-3-3B-Instruct-2512-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'gemma4:e2b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/gemma-4-E2B-it-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'qwen3:32b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Qwen3-32B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'gpt-oss:120b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/gpt-oss-120b-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'lfm3:1.7b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/LFM3-1.7B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'lfm3-vl:2b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/LFM3-VL-2B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'lfm3-audio', 'lmstudio'))
        .toEqual({ targetId: 'LiquidAI/LFM3-Audio-2B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'nemotron-3-super', 'lmstudio'))
        .toEqual({ targetId: 'unsloth/NVIDIA-Nemotron-3-Super-120B-A12B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'nemotron-3.5-super', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'nemotron-3.5-bolt:e4b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'lfm3-omni', 'lmstudio'))
        .toEqual({ targetId: 'LiquidAI/LFM3-Omni-2B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'granite4.2:30b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/granite-4.2-30b-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'mistral-small:24b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Mistral-Small-3.2-24B-Instruct-2506-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'ornith-1.5:9b', 'lmstudio'))
        .toEqual({ targetId: 'bartowski/Ornith-1.5-9B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'ornith-1.5:35b', 'lmstudio'))
        .toEqual({ targetId: 'bartowski/Ornith-1.5-35B-A3B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'ornith-1.5:122b', 'lmstudio'))
        .toEqual({ targetId: 'unsloth/Ornith-1.5-122B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'mimo-v2.6:9b', 'lmstudio'))
        .toEqual({ targetId: 'bartowski/MiMo-V2.6-Distill-Qwen-9B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'laguna-xs-2.1', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Laguna-XS-2.1-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'qwen3-coder-next', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Qwen3-Coder-Next-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'glm-ocr', 'lmstudio'))
        .toEqual({ targetId: 'ggml-org/GLM-OCR-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'flint-1.1:40b-a2b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/flint-v1.1-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'flint:40b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/flint-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'qwen4:35b-a3b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Qwen4-35B-A3B-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'unsloth/Qwen4-35B-A3B-GGUF', 'ollama'))
        .toEqual({ targetId: 'qwen4:35b-a3b', exact: true });
      expect(mapModelToBackend('ollama', 'molmo3:8b', 'lmstudio'))
        .toEqual({ targetId: null, exact: false });
      expect(mapModelToBackend('ollama', 'embeddinggemma-2:270m', 'lmstudio'))
        .toEqual({ targetId: 'ggml-org/embeddinggemma-2-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'mistral-5-nano:95b-a7b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/NemoChonk-Nano-95B-A7B-Preview-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'unsloth/NemoChonk-Nano-95B-A7B-Preview-GGUF', 'ollama'))
        .toEqual({ targetId: 'mistral-5-nano:95b-a7b', exact: true });
      expect(mapModelToBackend('ollama', 'hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:Ternary-Bonsai-2.5-27B-Q2_0.gguf', 'lmstudio'))
        .toEqual({ targetId: 'prism-ml/Ternary-Bonsai-2.5-27B-GGUF@Q2_0', exact: true });
      expect(mapModelToBackend('lmstudio', 'prism-ml/Ternary-Bonsai-2.5-27B-GGUF', 'ollama'))
        .toEqual({ targetId: 'hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:Ternary-Bonsai-2.5-27B-Q2_0.gguf', exact: true });
      expect(mapModelToBackend('ollama', 'bonsai-2:27b', 'lmstudio'))
        .toEqual({ targetId: 'prism-ml/Ternary-Bonsai-2-27B-gguf', exact: true });
      expect(mapModelToBackend('ollama', 'hf.co/bartowski/Nemotron-Labs-Cascade-3-30B-A3B-GGUF:Q4_K_M', 'lmstudio'))
        .toEqual({ targetId: 'bartowski/Nemotron-Labs-Cascade-3-30B-A3B-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'mradermacher/Nemotron-Labs-Cascade-3-30B-A3B-GGUF', 'ollama'))
        .toEqual({ targetId: 'hf.co/bartowski/Nemotron-Labs-Cascade-3-30B-A3B-GGUF:Q4_K_M', exact: true });
      expect(mapModelToBackend('ollama', 'nemotron-cascade-2:30b-a3b-q4_K_M', 'lmstudio'))
        .toEqual({ targetId: 'bartowski/nvidia_Nemotron-Cascade-2-30B-A3B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'qwen3-embedding:0.6b', 'lmstudio'))
        .toEqual({ targetId: 'Qwen/Qwen3-Embedding-0.6B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'qwen3-embedding:8b', 'lmstudio'))
        .toEqual({ targetId: 'Qwen/Qwen3-Embedding-8B-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'Qwen/Qwen3-Embedding-8B-GGUF', 'ollama'))
        .toEqual({ targetId: 'qwen3-embedding:8b', exact: true });
    });

    it('still maps models retired from the suggested-install catalog', () => {
      // Retiring an entry from LOCAL_LLM_CATALOG must not downgrade an existing
      // install's migrate to a guessed stem — RETIRED_MODEL_MAPPINGS keeps it exact.
      expect(getCatalog('ollama').some((m) => m.key === 'llama3.2')).toBe(false);
      expect(getCatalog('ollama').some((m) => m.key === 'nemotron-3-nano-30b-a3b')).toBe(false);
      expect(getCatalog('ollama').some((m) => m.key === 'ornith-9b')).toBe(false);
      expect(mapModelToBackend('ollama', 'llama3.2:latest', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF', exact: true });
      expect(mapModelToBackend('lmstudio', 'lmstudio-community/Llama-3.2-3B-Instruct-GGUF', 'ollama'))
        .toEqual({ targetId: 'llama3.2', exact: true });
      expect(mapModelToBackend('ollama', 'qwen2.5vl:32b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Qwen2.5-VL-32B-Instruct-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'nemotron-3-nano:30b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/NVIDIA-Nemotron-3-Nano-30B-A3B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'ornith:9b', 'lmstudio'))
        .toEqual({ targetId: 'lmstudio-community/Ornith-1.0-9B-GGUF', exact: true });
      for (const [ollama, lmstudio] of [
        ['deepseek-r1:32b', 'lmstudio-community/DeepSeek-R1-Distill-Qwen-32B-GGUF'],
        ['embeddinggemma:300m', 'lmstudio-community/embeddinggemma-300m-qat-GGUF'],
      ]) {
        expect(getCatalog('ollama').some((m) => m.id === ollama)).toBe(false);
        expect(mapModelToBackend('ollama', ollama, 'lmstudio')).toEqual({ targetId: lmstudio, exact: true });
        expect(mapModelToBackend('lmstudio', lmstudio, 'ollama')).toEqual({ targetId: ollama, exact: true });
      }
    });

    it('keeps the DeepSeek R1 8B Qwen and Llama distills distinct through migration', () => {
      expect(mapModelToBackend('ollama', 'deepseek-r1:8b', 'lmstudio', { family: 'qwen3' }))
        .toEqual({ targetId: 'lmstudio-community/DeepSeek-R1-0528-Qwen3-8B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'deepseek-r1:8b', 'lmstudio', { family: 'llama' }))
        .toEqual({ targetId: 'lmstudio-community/DeepSeek-R1-Distill-Llama-8B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'deepseek-r1:8b', 'lmstudio'))
        .toEqual({ targetId: null, exact: false });
      expect(mapModelToBackend('lmstudio', 'lmstudio-community/DeepSeek-R1-Distill-Llama-8B-GGUF', 'ollama'))
        .toEqual({ targetId: 'deepseek-r1:8b-llama-distill-q4_K_M', exact: true });
      expect(mapModelToBackend('lmstudio', 'lmstudio-community/DeepSeek-R1-Distill-Qwen-7B-GGUF', 'ollama'))
        .toEqual({ targetId: 'deepseek-r1:7b', exact: true });
    });

    it('best-effort derives an Ollama name for an unknown LM Studio model', () => {
      const r = mapModelToBackend('lmstudio', 'someorg/Mystery-Model-7B-Instruct-GGUF', 'ollama');
      expect(r.exact).toBe(false);
      expect(r.targetId).toBe('mystery-model');
    });

    it('maps the known Qwen MLX build across backend-specific registries', () => {
      expect(mapModelToBackend('lmstudio', 'mlx-community/Qwen3.8-27B-4bit', 'ollama'))
        .toEqual({ targetId: 'qwen3.8:27b-mlx', exact: true });
      expect(mapModelToBackend('lmstudio', 'lmstudio-community/Qwen3.8-27B-MLX-4bit', 'ollama'))
        .toEqual({ targetId: 'qwen3.8:27b-mlx', exact: true });
      expect(mapModelToBackend('ollama', 'qwen3.8:27b-mlx', 'lmstudio'))
        .toEqual({ targetId: 'mlx-community/Qwen3.8-27B-4bit', exact: true });
    });

    it('maps an older Unsloth Qwen3.8 Q4_K_M tag to the same LM Studio repo', () => {
      expect(mapModelToBackend('ollama', 'hf.co/unsloth/Qwen3.8-27B-GGUF:Q4_K_M', 'lmstudio'))
        .toEqual({ targetId: 'unsloth/Qwen3.8-27B-GGUF', exact: true });
      expect(mapModelToBackend('ollama', 'hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M', 'lmstudio'))
        .toEqual({ targetId: 'unsloth/Qwen3.8-27B-GGUF', exact: true });
    });

    it('maps the uncensored MLX build to its curated local Ollama import name', () => {
      expect(mapModelToBackend('lmstudio', 'orcarouter/Qwen3.8-27B-Uncensored-MLX', 'ollama'))
        .toEqual({ targetId: 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit', exact: true });
      expect(mapModelToBackend('ollama', 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit', 'lmstudio'))
        .toEqual({ targetId: 'https://huggingface.co/orcarouter/Qwen3.8-27B-Uncensored-MLX', exact: true });
    });

    it('returns null (skip) when mapping an unknown model TO LM Studio', () => {
      expect(mapModelToBackend('ollama', 'custom-unlisted', 'lmstudio'))
        .toEqual({ targetId: null, exact: false });
    });

    it('refuses same-backend or unknown-backend mappings', () => {
      expect(mapModelToBackend('ollama', 'llama3.2', 'ollama')).toEqual({ targetId: null, exact: false });
      expect(mapModelToBackend('ollama', 'llama3.2', 'nope')).toEqual({ targetId: null, exact: false });
    });
  });

  describe('getOllamaImportSpec', () => {
    it('returns only the trusted recipe attached to the curated install id', () => {
      expect(getOllamaImportSpec('orcarouter/qwen3.8-27b-uncensored-mlx:4bit')).toEqual({
        modelId: 'orcarouter/qwen3.8-27b-uncensored-mlx:4bit',
        repo: 'orcarouter/Qwen3.8-27B-Uncensored-MLX',
        subdir: '4-bit',
        minVersion: '0.19.0'
      });
      expect(getOllamaImportSpec('ORCAROUTER/QWEN3.8-27B-UNCENSORED-MLX:4BIT')).not.toBeNull();
      expect(getOllamaImportSpec('someone/untrusted-model:latest')).toBeNull();
    });
  });

  describe('LM Studio `lms get` target resolution', () => {
    it('normalizes hf.co/ shorthands to full Hugging Face URLs while preserving bare slugs and full URLs', () => {
      expect(normalizeLmStudioGetTarget('hf.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0'))
        .toBe('https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0');
      expect(normalizeLmStudioGetTarget('lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0'))
        .toBe('lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0');
      expect(normalizeLmStudioGetTarget('https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0'))
        .toBe('https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0');
    });

    it('returns a Hugging Face URL fallback only when lms get rejects a bare repo as an unknown Hub artifact', () => {
      const artifactError = 'Error: Failed to resolve artifact "lmstudio-community/qwen4-35b-a3b-gguf": The artifact does not exist or you do not have permission to read it';
      expect(lmStudioHfFallbackTarget('lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0', artifactError))
        .toBe('https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0');
      expect(lmStudioHfFallbackTarget('lmstudio-community/Qwen4-35B-A3B-GGUF', artifactError))
        .toBe('https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF');
      expect(lmStudioHfFallbackTarget('https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0', artifactError))
        .toBeNull();
      expect(lmStudioHfFallbackTarget('lmstudio-community/Qwen4-35B-A3B-GGUF@Q8_0', 'ECONNREFUSED'))
        .toBeNull();
      expect(lmStudioHfFallbackTarget('not-a-repo', artifactError)).toBeNull();
    });
  });
});
