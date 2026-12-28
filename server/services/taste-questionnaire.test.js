import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { MAX_TWIN_CONTENT_CHARS } from '../lib/digitalTwin/inputLimits.js';
import { mockPathsDataRoot, savedRunSources, seedRuns } from '../lib/mockPathsDataRoot.js';

// taste-questionnaire binds PATHS.digitalTwin at module load; makePathsProxy
// re-roots it (and every other data/-rooted member) into the temp tree so tests
// never touch the real install profile.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-taste-' });
const state = vi.hoisted(() => ({ failMetaWrite: false }));

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  const proxied = makeProxy(actual);
  return new Proxy(proxied, {
    get(target, prop, receiver) {
      if (prop === 'atomicWrite') {
        return async (path, data, ...rest) => {
          if (state.failMetaWrite && basename(String(path)) === 'meta.json') {
            throw new Error('injected meta failure');
          }
          return Reflect.get(target, prop, receiver)(path, data, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
});

// Avoid digitalTwinEvents side effects during answer submit
vi.mock('./digitalTwin/digital-twin-meta.js', async importOriginal => ({
  ...await importOriginal(),
  digitalTwinEvents: { emit: vi.fn() },
}));

// Drive the provider boundary directly so each "Go deeper" outcome is reachable
// without a live LLM. Re-imported per test because beforeEach resets the module
// registry, which mints fresh spies for each generation.
vi.mock('./aiProvider.js', () => ({
  resolveTextProvider: vi.fn(),
  callProviderAISimple: vi.fn(),
}));

beforeEach(() => {
  state.failMetaWrite = false;
  vi.resetModules();
});

afterAll(() => {
  cleanup();
});

const LIKE = {
  id: 'like-1', kind: 'like', domain: 'image', text: 'Window light, one lamp.', evidence: [], confidence: 3,
  source: 'owner', pinned: false, updatedAt: '2026-01-01T00:00:00.000Z', deletedAt: null,
};
const withLike = (memory) => ({ ...memory, entries: [LIKE] });

describe('getNextQuestion progress', () => {
  it('reports core index, not total responses, after follow-ups', async () => {
    const taste = await import('./taste-questionnaire.js');

    // Core Q1
    let next = await taste.getNextQuestion('food');
    expect(next.questionId).toBe('food-core-1');
    expect(next.progress).toEqual({
      current: 1,
      coreTotal: 3,
      totalAnswered: 0,
    });

    // Answer with a spice trigger so a follow-up is queued
    await taste.submitAnswer('food', 'food-core-1', 'I love intense spice and heat');

    next = await taste.getNextQuestion('food');
    expect(next.isFollowUp).toBe(true);
    expect(next.questionId).toBe('food-fu-spice');
    // Follow-up still anchors progress to the parent core question
    expect(next.progress.current).toBe(1);
    expect(next.progress.coreTotal).toBe(3);
    expect(next.progress.totalAnswered).toBe(1);

    await taste.submitAnswer('food', 'food-fu-spice', 'Thai and Sichuan especially');

    // Core Q2 — must be "2 of 3", not "3 of 3" (responses.length + 1)
    next = await taste.getNextQuestion('food');
    expect(next.questionId).toBe('food-core-2');
    expect(next.isFollowUp).toBe(false);
    expect(next.progress).toEqual({
      current: 2,
      coreTotal: 3,
      totalAnswered: 2,
    });

    await taste.submitAnswer(
      'food',
      'food-core-2',
      'I cook improvisationally, rarely following recipes'
    );

    next = await taste.getNextQuestion('food');
    // Improvisational answer triggers food-fu-improv
    expect(next.isFollowUp).toBe(true);
    expect(next.progress.current).toBe(2);
    expect(next.progress.coreTotal).toBe(3);

    await taste.submitAnswer('food', next.questionId, 'Yes, freestyle almost always');

    // Core Q3 after two cores + two follow-ups → still "3 of 3", never "5 of 3"
    next = await taste.getNextQuestion('food');
    expect(next.questionId).toBe('food-core-3');
    expect(next.isFollowUp).toBe(false);
    expect(next.progress).toEqual({
      current: 3,
      coreTotal: 3,
      totalAnswered: 4,
    });
    expect(next.progress.current).toBeLessThanOrEqual(next.progress.coreTotal);
  });

  it('starts at Question 1 of N with no prior responses', async () => {
    const taste = await import('./taste-questionnaire.js');
    await taste.resetSection('movies');

    const next = await taste.getNextQuestion('movies');
    expect(next.questionId).toBe('movies-core-1');
    expect(next.progress.current).toBe(1);
    expect(next.progress.coreTotal).toBe(3);
    expect(next.progress.totalAnswered).toBe(0);
  });
});

describe('skipping triggered taste follow-ups', () => {
  it('advances once, survives a reload, and leaves the answer transcript unchanged', async () => {
    const taste = await import('./taste-questionnaire.js');
    await taste.resetSection('food');
    await taste.submitAnswer('food', 'food-core-1', 'I like spicy miso broth');
    const aestheticsPath = join(tempRoot, 'digital-twin', 'AESTHETICS.md');
    const aestheticsBefore = await readFile(aestheticsPath, 'utf8');

    expect(await taste.getNextQuestion('food')).toMatchObject({ questionId: 'food-fu-spice' });
    await expect(taste.skipFollowUp('food', 'food-fu-umami')).rejects.toMatchObject({ status: 409 });
    for (const questionId of ['food-core-2', 'food-p25-example']) {
      await expect(taste.skipFollowUp('food', questionId)).rejects.toMatchObject({ status: 400 });
    }

    const skips = await Promise.all([
      taste.skipFollowUp('food', 'food-fu-spice'),
      taste.skipFollowUp('food', 'food-fu-spice'),
    ]);
    expect(skips[0]).toMatchObject({ nextQuestion: { questionId: 'food-fu-umami', progress: { totalAnswered: 1 } } });
    expect(skips[1]).toEqual(skips[0]);
    const stored = JSON.parse(await readFile(join(tempRoot, 'digital-twin', 'taste-profile.json'), 'utf8'));
    expect(stored.sections.food.skippedFollowUpIds).toEqual(['food-fu-spice']);
    expect(await taste.getSectionResponses('food')).toEqual([expect.objectContaining({ questionId: 'food-core-1' })]);
    expect((await taste.getTasteProfile()).sections.find(section => section.id === 'food').progress)
      .toMatchObject({ coreAnswered: 1, followUpsAnswered: 0 });
    expect(await readFile(aestheticsPath, 'utf8')).toBe(aestheticsBefore);

    vi.resetModules();
    const reopened = await import('./taste-questionnaire.js');
    expect(await reopened.getNextQuestion('food')).toEqual(skips[0].nextQuestion);

    await reopened.resetSection('food');
    expect(await reopened.getNextQuestion('food')).toMatchObject({ questionId: 'food-core-1' });
    expect(await reopened.submitAnswer('food', 'food-core-1', 'I like spicy food'))
      .toMatchObject({ nextQuestion: { questionId: 'food-fu-spice' } });
  });

  it('completes the section when the final pending follow-up is skipped', async () => {
    const taste = await import('./taste-questionnaire.js');
    await taste.resetSection('fashion');
    await taste.submitAnswer('fashion', 'fashion-core-1', 'I wear polyester');
    await taste.submitAnswer('fashion', 'fashion-core-2', 'I dress casually');
    expect(await taste.submitAnswer('fashion', 'fashion-core-3', 'I like vintage styles'))
      .toMatchObject({ sectionStatus: 'in_progress', nextQuestion: { questionId: 'fashion-fu-vintage' } });

    expect(await taste.skipFollowUp('fashion', 'fashion-fu-vintage')).toEqual({ nextQuestion: null });
    expect(await taste.getNextQuestion('fashion')).toBeNull();
    expect((await taste.getTasteProfile()).sections.find(section => section.id === 'fashion'))
      .toMatchObject({ status: 'completed', progress: { coreAnswered: 3, followUpsAnswered: 0 } });
    expect(await taste.submitAnswer('fashion', 'fashion-p25-example', 'I like tailored jackets', { source: 'personalized' }))
      .toMatchObject({ sectionStatus: 'completed', totalResponses: 4, nextQuestion: null });
  });
});

describe('generatePersonalizedTasteQuestion outcomes', () => {
  const PROVIDER = { id: 'provider-1', name: 'Example Provider', defaultModel: 'model-1' };

  // Identity context is aggregated partly from *other* sections' taste responses, so
  // answering in `food` is enough to make a `movies` question well-founded.
  const seedIdentityContext = (taste) =>
    taste.submitAnswer('food', 'food-core-1', 'Sichuan and Thai, the hotter the better');

  const clearIdentityContext = async (taste) => {
    for (const sectionId of Object.keys(taste.TASTE_SECTIONS)) {
      await taste.resetSection(sectionId);
    }
  };

  it('reports no-context — the one outcome that is really about missing documents', async () => {
    const taste = await import('./taste-questionnaire.js');
    await clearIdentityContext(taste);

    expect(await taste.generatePersonalizedTasteQuestion('movies')).toEqual({
      question: null,
      reason: 'no-context',
    });
  });

  it('reports unknown-section rather than borrowing the missing-documents reason', async () => {
    const taste = await import('./taste-questionnaire.js');

    expect(await taste.generatePersonalizedTasteQuestion('not-a-real-section')).toEqual({
      question: null,
      reason: 'unknown-section',
    });
  });

  it('reports no-provider rather than blaming the user documents that do exist', async () => {
    const { resolveTextProvider } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue(null);
    const taste = await import('./taste-questionnaire.js');
    await seedIdentityContext(taste);

    expect(await taste.generatePersonalizedTasteQuestion('movies')).toEqual({
      question: null,
      reason: 'no-provider',
    });
  });

  it('throws AI_PROVIDER_ERROR instead of collapsing a provider failure into "nothing to ask"', async () => {
    const { resolveTextProvider, callProviderAISimple } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue(PROVIDER);
    callProviderAISimple.mockResolvedValue({ error: 'Provider returned 401: invalid key' });
    const taste = await import('./taste-questionnaire.js');
    await seedIdentityContext(taste);

    // Must reject — a 200-null here is exactly what made a provider failure look
    // like "you haven't written enough identity documents" (#2733).
    await expect(taste.generatePersonalizedTasteQuestion('movies')).rejects.toMatchObject({
      code: 'AI_PROVIDER_ERROR',
      status: 502,
      // Load-bearing: warning severity keeps this off the global `error:notified`
      // channel, so useErrorNotifications doesn't red-toast it on top of the
      // ai:status toast that already named the provider's reason. Dropping it
      // silently restores the double toast #2669 removed.
      severity: 'warning',
      message: expect.stringContaining('invalid key'),
    });
  });

  it.each([false, true])('sends whole documents and accounts for overflow (%s)', async (overflow) => {
    const { resolveTextProvider, callProviderAISimple } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue(PROVIDER);
    callProviderAISimple.mockResolvedValue({ text: 'What film reminds you of that book?' });
    const taste = await import('./taste-questionnaire.js');
    const dir = join(tempRoot, 'digital-twin');
    const books = 'b'.repeat(5989) + ' End marker';
    const audio = 'a'.repeat(MAX_TWIN_CONTENT_CHARS);
    await mkdir(dir, { recursive: true });
    const docs = overflow ? { 'BOOKS.md': books, 'AUDIO.md': audio, 'CREATIVE.md': 'Omitted marker' } : { 'BOOKS.md': books };

    try {
      await Promise.all(Object.entries(docs).map(([name, content]) => writeFile(join(dir, name), content)));
      const { question } = await taste.generatePersonalizedTasteQuestion('movies');
      const prompt = callProviderAISimple.mock.calls[0][2];
      const context = prompt.split('## Identity Context\n')[1].split('\n\n## Previous')[0];

      expect(context).toContain(`## BOOKS.md\n${books}`);
      const [first, second, third] = question.identityContextUsed;
      expect(first).toEqual({ name: 'BOOKS.md', chars: 6000, sentChars: 6000 });
      if (overflow) {
        expect(context).toHaveLength(MAX_TWIN_CONTENT_CHARS);
        const [, sentAudio] = context.match(/## AUDIO\.md\n(a+)\n…/);
        expect(second).toEqual({ name: 'AUDIO.md', chars: audio.length, sentChars: sentAudio.length });
        expect(third).toEqual({ name: 'CREATIVE.md', chars: docs['CREATIVE.md'].length, sentChars: 0 });
        expect(context).not.toContain('Omitted marker');
      } else {
        expect(context).not.toContain('context trimmed');
      }

      await taste.submitAnswer('movies', question.questionId, 'An example film', {
        source: 'personalized',
        generatedQuestion: question.text,
        identityContextUsed: question.identityContextUsed,
      });
      expect(await taste.getSectionResponses('movies')).toContainEqual(expect.objectContaining({
        questionId: question.questionId,
        identityContextUsed: question.identityContextUsed,
      }));
    } finally {
      await Promise.all(Object.keys(docs).map(name => rm(join(dir, name), { force: true })));
    }
  });

  it('leaves switched-off documents out of the prompt, the sources and the provider call', async () => {
    const { resolveTextProvider, callProviderAISimple } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue(PROVIDER);
    callProviderAISimple.mockResolvedValue({ text: 'Which score stays with you?' });
    const taste = await import('./taste-questionnaire.js');
    await clearIdentityContext(taste);
    const dir = join(tempRoot, 'digital-twin');
    const docs = { 'MUSIC.md': 'Music marker', 'MOVIES.md': 'Movies marker', 'PERSONALITY.md': 'Private marker' };
    const { cache } = await import('./digitalTwin/digital-twin-meta.js');
    const writeMeta = async (content) => {
      await writeFile(join(dir, 'meta.json'), content);
      cache.meta.data = null;
    };
    // MOVIES.md has no entry on purpose: untracked files are still read.
    const metaWithDisabled = (disabled) => JSON.stringify({
      documents: ['MUSIC.md', 'PERSONALITY.md'].map(filename => ({ filename, enabled: !disabled.includes(filename) })),
    });

    try {
      await mkdir(dir, { recursive: true });
      await Promise.all(Object.entries(docs).map(([name, content]) => writeFile(join(dir, name), content)));
      await writeMeta(metaWithDisabled(['PERSONALITY.md']));

      const { question } = await taste.generatePersonalizedTasteQuestion('movies');
      const prompt = callProviderAISimple.mock.calls[0][2];
      expect(prompt).toContain('Music marker');
      expect(prompt).toContain('Movies marker');
      expect(prompt).not.toContain('Private marker');
      expect(question.identityContextUsed.map(source => source.name)).toEqual(['MUSIC.md', 'MOVIES.md']);

      callProviderAISimple.mockClear();
      await rm(join(dir, 'MOVIES.md'));
      await writeMeta(metaWithDisabled(['MUSIC.md', 'PERSONALITY.md']));
      expect(await taste.generatePersonalizedTasteQuestion('movies')).toEqual({ question: null, reason: 'no-context' });

      await writeMeta('{ broken');
      await expect(taste.generatePersonalizedTasteQuestion('movies')).rejects.toThrow('meta.json');
      expect(callProviderAISimple).not.toHaveBeenCalled();
    } finally {
      await Promise.all([...Object.keys(docs), 'meta.json'].map(name => rm(join(dir, name), { force: true })));
    }
  });

  it('returns the question with reason null on success', async () => {
    const { resolveTextProvider, callProviderAISimple } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue(PROVIDER);
    callProviderAISimple.mockResolvedValue({ text: '  Which film would you rewatch forever?  ' });
    const taste = await import('./taste-questionnaire.js');
    await seedIdentityContext(taste);

    const result = await taste.generatePersonalizedTasteQuestion('movies');
    expect(result.reason).toBeNull();
    expect(result.question).toMatchObject({
      text: 'Which film would you rewatch forever?',
      isPersonalized: true,
      section: 'movies',
    });
  });
});

// #9785: taste-profile.json has one write owner. A summary's provider call runs
// outside the mutation queue, so an accepted peer sync (or a local reset) can
// land mid-generation — the summary must never republish its pre-call snapshot.
describe('summary generation vs concurrent writers', () => {
  const PROVIDER = { id: 'provider-1', name: 'Example Provider', defaultModel: 'model-1' };
  const T0 = '2026-01-01T00:00:00.000Z';
  const T1 = '2026-01-02T00:00:00.000Z';

  const profilePath = () => join(tempRoot, 'digital-twin', 'taste-profile.json');
  const readDisk = async () => JSON.parse(await readFile(profilePath(), 'utf-8'));
  const answer = (questionId, text, answeredAt = T0) => ({ questionId, answer: text, answeredAt });
  const section = (responses) => ({ status: 'in_progress', responses, summary: null });

  const seedProfile = async (sections) => {
    await mkdir(join(tempRoot, 'digital-twin'), { recursive: true });
    await writeFile(profilePath(), JSON.stringify({
      version: '1.0.0', createdAt: T0, updatedAt: T0, profileSummary: null, lastSessionAt: T0, sections,
    }));
  };

  // A peer snapshot as `getDigitalTwinSnapshot` ships it; older updatedAt so the
  // only effect is the response union.
  const peerTaste = (sections) => ({ version: '1.0.0', updatedAt: T0, sections });

  // Hold the provider open until the test releases it, so writers can interleave.
  const holdProvider = async () => {
    const { resolveTextProvider, callProviderAISimple } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue(PROVIDER);
    let release;
    callProviderAISimple.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    return {
      started: () => vi.waitFor(() => expect(callProviderAISimple).toHaveBeenCalledTimes(1)),
      release: (text) => release({ text }),
    };
  };

  const loadModules = async () => ({
    taste: await import('./taste-questionnaire.js'),
    sync: await import('./digitalTwin/digital-twin-sync.js'),
  });

  it('keeps an answer synced during a section summary and rejects the stale summary', async () => {
    await seedProfile({ movies: section([answer('movies-core-1', 'Example Film One')]) });
    const { taste, sync } = await loadModules();
    const provider = await holdProvider();

    const pending = taste.generateSectionSummary('movies');
    pending.catch(() => {});
    await provider.started();

    // Completing while the provider is still held proves the LLM call is outside the queue.
    const synced = await sync.applyDigitalTwinRemote({
      taste: peerTaste({ movies: section([answer('movies-core-2', 'Example Genre', T1)]) }),
    });
    expect(synced.applied).toBe(true);

    provider.release('### Movies & Film Profile\n- stale');
    await expect(pending).rejects.toMatchObject({ status: 409, code: 'TASTE_SUMMARY_STALE' });

    const disk = await readDisk();
    expect(disk.sections.movies.responses.map(r => r.questionId).sort()).toEqual(['movies-core-1', 'movies-core-2']);
    expect(disk.sections.movies.summary).toBeNull();
    expect((await taste.getSectionResponses('movies')).map(r => r.questionId).sort())
      .toEqual(['movies-core-1', 'movies-core-2']);
  });

  it('saves an unchanged-input summary onto the latest record without dropping a concurrent sync', async () => {
    await seedProfile({
      movies: section([answer('movies-core-1', 'Example Film One')]),
      food: section([]),
    });
    const { taste, sync } = await loadModules();
    const provider = await holdProvider();

    const pending = taste.generateSectionSummary('movies');
    await provider.started();
    await sync.applyDigitalTwinRemote({
      taste: peerTaste({ food: section([answer('food-core-1', 'Example Cuisine', T1)]) }),
    });
    provider.release('### Movies & Film Profile\n- fresh');

    await expect(pending).resolves.toEqual({ section: 'movies', summary: '### Movies & Film Profile\n- fresh' });
    const disk = await readDisk();
    expect(disk.sections.movies.summary).toBe('### Movies & Film Profile\n- fresh');
    expect(disk.sections.food.responses.map(r => r.questionId)).toEqual(['food-core-1']);
    expect((await taste.getSectionResponses('food')).map(r => r.questionId)).toEqual(['food-core-1']);
  });

  it('serializes a cold local answer with an overlapping peer merge so neither is lost', async () => {
    await seedProfile({ food: section([]) });
    const { taste, sync } = await loadModules();

    await Promise.all([
      taste.submitAnswer('food', 'food-core-1', 'Example Cuisine'),
      sync.applyDigitalTwinRemote({
        taste: peerTaste({ food: section([answer('food-core-2', 'Example Cooking Style', T1)]) }),
      }),
    ]);

    const ids = (await readDisk()).sections.food.responses.map(r => r.questionId).sort();
    expect(ids).toEqual(['food-core-1', 'food-core-2']);
    expect((await taste.getSectionResponses('food')).map(r => r.questionId).sort()).toEqual(ids);
  });

  it('refuses to mutate over a corrupt profile instead of rewriting defaults', async () => {
    await mkdir(join(tempRoot, 'digital-twin'), { recursive: true });
    await writeFile(profilePath(), '{ not json');
    const { taste } = await loadModules();

    await expect(taste.submitAnswer('food', 'food-core-1', 'Example Cuisine'))
      .rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(await readFile(profilePath(), 'utf-8')).toBe('{ not json');
  });
});

// Peer sync replaces a document body whose peer stamp is strictly newer, so each
// AESTHETICS.md writer must stamp its meta entry (#14224).
describe('AESTHETICS.md stamping vs newer-peer document sync', () => {
  const OLD = '2020-01-01T00:00:00.000Z';
  const twinDir = () => join(tempRoot, 'digital-twin');
  const metaPath = () => join(twinDir(), 'meta.json');

  beforeEach(() => rm(twinDir(), { recursive: true, force: true }));

  // Local meta carrying an old AESTHETICS.md stamp, as after a prior editor save.
  const seedStaleMeta = async () => {
    await mkdir(twinDir(), { recursive: true });
    await writeFile(metaPath(), JSON.stringify({
      version: '1.0.0',
      documents: [{ id: 'aesthetics-doc', filename: 'AESTHETICS.md', title: 'Aesthetic Preferences', category: 'creative', enabled: true, priority: 30, createdAt: OLD, updatedAt: OLD }],
      deletedDocuments: [],
    }));
  };
  const stampOf = async () => {
    const meta = JSON.parse(await readFile(metaPath(), 'utf-8'));
    return meta.documents.find(d => d.filename === 'AESTHETICS.md').updatedAt;
  };
  // A peer whose AESTHETICS.md edit is stamped between OLD and the local write.
  const peerSnapshot = (stamp) => ({
    meta: {
      version: '1.0.0',
      documents: [{ id: 'aesthetics-doc', filename: 'AESTHETICS.md', title: 'Aesthetic Preferences', category: 'creative', enabled: true, priority: 30, createdAt: OLD, updatedAt: stamp }],
      deletedDocuments: [],
    },
    documents: { 'AESTHETICS.md': '# Aesthetic Preferences\n\nPeer body.\n' },
  });

  it('submitAnswer stamps the entry so an older peer stamp cannot replace the answer', async () => {
    await seedStaleMeta();
    const taste = await import('./taste-questionnaire.js');
    const sync = await import('./digitalTwin/digital-twin-sync.js');
    await taste.submitAnswer('movies', 'movies-core-1', 'Example Film One');

    expect(await stampOf() > OLD).toBe(true);
    await sync.applyDigitalTwinRemote(peerSnapshot('2020-06-01T00:00:00.000Z'));
    const body = await readFile(join(twinDir(), 'AESTHETICS.md'), 'utf-8');
    expect(body).toContain('Example Film One');
    expect(body).not.toContain('Peer body');
  });

  it('a changed aesthetic memory stamps the entry', async () => {
    await seedStaleMeta();
    const taste = await import('./taste-questionnaire.js');
    await taste.changeTasteMemory(withLike);
    expect(await stampOf() > OLD).toBe(true);
  });

  it('a concurrent submitAnswer and applyDigitalTwinRemote both complete', async () => {
    await seedStaleMeta();
    const taste = await import('./taste-questionnaire.js');
    const sync = await import('./digitalTwin/digital-twin-sync.js');
    await Promise.all([
      taste.submitAnswer('movies', 'movies-core-1', 'Example Film One'),
      sync.applyDigitalTwinRemote(peerSnapshot('2020-06-01T00:00:00.000Z')),
    ]);
    expect(await stampOf() > OLD).toBe(true);
  });
});

// A failed meta save must not leave AESTHETICS.md ahead of its stamp or publish
// that stamp into the hot cache. The taste profile commits first, so a retry
// republishes the same answer once (#17643).
describe('AESTHETICS.md metadata write failures (#17643)', () => {
  const OLD = '2020-01-01T00:00:00.000Z';
  const ANSWER = 'Example Film One';
  const twinDir = () => join(tempRoot, 'digital-twin');
  const aestheticsPath = () => join(twinDir(), 'AESTHETICS.md');
  const metaPath = () => join(twinDir(), 'meta.json');
  const profilePath = () => join(twinDir(), 'taste-profile.json');
  const readProfile = async () => JSON.parse(await readFile(profilePath(), 'utf8'));
  const existingDoc = {
    id: 'aesthetics-doc',
    filename: 'AESTHETICS.md',
    title: 'Aesthetic Preferences',
    category: 'creative',
    enabled: true,
    priority: 30,
    createdAt: OLD,
    updatedAt: OLD,
  };

  async function seedTwin(previous) {
    await rm(twinDir(), { recursive: true, force: true });
    await mkdir(twinDir(), { recursive: true });
    if (previous !== null) {
      await writeFile(aestheticsPath(), previous);
      if (process.platform !== 'win32') await chmod(aestheticsPath(), 0o644);
    }
    const { cache, saveMeta } = await import('./digitalTwin/digital-twin-meta.js');
    cache.meta.data = null;
    cache.meta.timestamp = 0;
    await saveMeta({
      version: '1.0.0',
      documents: previous === null ? [] : [existingDoc],
      deletedDocuments: [],
    });
    return cache;
  }

  async function expectMetaFailure(run) {
    const { cache, loadMeta } = await import('./digitalTwin/digital-twin-meta.js');
    const cached = cache.meta.data;
    const persisted = await readFile(metaPath());
    state.failMetaWrite = true;
    try {
      await expect(run()).rejects.toThrow('injected meta failure');
    } finally {
      state.failMetaWrite = false;
    }
    expect(cache.meta.data).toBe(cached);
    expect(await loadMeta()).toEqual(JSON.parse(persisted.toString('utf8')));
    expect(await readFile(metaPath())).toEqual(persisted);
  }

  async function expectAgreedPublication(previous) {
    if (process.platform !== 'win32') {
      expect((await stat(aestheticsPath())).mode & 0o777).toBe(0o600);
      expect((await stat(profilePath())).mode & 0o777).toBe(0o600);
    }
    const { loadMeta } = await import('./digitalTwin/digital-twin-meta.js');
    const meta = JSON.parse(await readFile(metaPath(), 'utf8'));
    expect(await loadMeta()).toEqual(meta);
    const docs = meta.documents.filter((doc) => doc.filename === 'AESTHETICS.md');
    expect(docs).toHaveLength(1);
    if (previous !== null) {
      expect(docs[0].id).toBe('aesthetics-doc');
      expect(docs[0].updatedAt > OLD).toBe(true);
    }
  }

  // An invalid UTF-8 byte makes a text rewrite during rollback observable.
  const priorBodies = [
    ['absent', null],
    ['prior bytes', Buffer.from('# Previous\r\n\xff', 'latin1')],
  ];

  it.each(priorBodies)('restores aesthetics bytes (%s) when an answer cannot save metadata, then retries once', async (_label, previous) => {
    await seedTwin(previous);
    const taste = await import('./taste-questionnaire.js');
    await expectMetaFailure(() => taste.submitAnswer('movies', 'movies-core-1', ANSWER));

    if (previous === null) await expect(readFile(aestheticsPath())).rejects.toMatchObject({ code: 'ENOENT' });
    else {
      expect(await readFile(aestheticsPath())).toEqual(previous);
      if (process.platform !== 'win32') expect((await stat(aestheticsPath())).mode & 0o777).toBe(0o600);
    }
    expect((await readProfile()).sections.movies.responses.map((response) => response.answer)).toEqual([ANSWER]);

    await taste.submitAnswer('movies', 'movies-core-1', ANSWER);
    expect((await readFile(aestheticsPath(), 'utf8')).split(ANSWER)).toHaveLength(2);
    expect((await readProfile()).sections.movies.responses).toHaveLength(1);
    await expectAgreedPublication(previous);
  });

  it('does not repeat an answer already stored in the profile and markdown', async () => {
    await seedTwin(null);
    const taste = await import('./taste-questionnaire.js');
    await taste.submitAnswer('movies', 'movies-core-1', ANSWER);
    const body = await readFile(aestheticsPath());
    const { cache } = await import('./digitalTwin/digital-twin-meta.js');
    const meta = JSON.parse(await readFile(metaPath(), 'utf8'));
    meta.documents.find((doc) => doc.filename === 'AESTHETICS.md').updatedAt = OLD;
    await writeFile(metaPath(), JSON.stringify(meta));
    cache.meta.data = null;
    cache.meta.timestamp = 0;

    await taste.submitAnswer('movies', 'movies-core-1', ANSWER);

    expect(await readFile(aestheticsPath())).toEqual(body);
    expect((await readProfile()).sections.movies.responses).toHaveLength(1);
    await expectAgreedPublication(null);
    const stamped = JSON.parse(await readFile(metaPath(), 'utf8'));
    expect(stamped.documents[0].updatedAt > OLD).toBe(true);
  });

  it.each(priorBodies)('restores aesthetics bytes (%s) when a memory change cannot save metadata, then retries once', async (_label, previous) => {
    await seedTwin(previous);
    const taste = await import('./taste-questionnaire.js');
    await expectMetaFailure(() => taste.changeTasteMemory(withLike));

    if (previous === null) await expect(readFile(aestheticsPath())).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(aestheticsPath())).toEqual(previous);
    expect((await readProfile()).memory.entries).toEqual([LIKE]);

    await taste.changeTasteMemory(withLike);
    expect((await readFile(aestheticsPath(), 'utf8')).split(LIKE.text)).toHaveLength(2);
    expect((await readProfile()).memory.entries).toEqual([LIKE]);
    await expectAgreedPublication(previous);
  });
});

describe('personalized question text and unknown synced sections (#23832)', () => {
  const PROVIDER = { id: 'provider-1', name: 'Example Provider', defaultModel: 'model-1' };
  const T0 = '2026-01-01T00:00:00.000Z';
  const twinDir = () => join(tempRoot, 'digital-twin');
  const profilePath = () => join(twinDir(), 'taste-profile.json');
  const aestheticsPath = () => join(twinDir(), 'AESTHETICS.md');
  const PERSONALIZED_ID = 'movies-p25-example';
  const PERSONALIZED_TEXT = 'Which example film changed how you watch?';

  beforeEach(() => rm(twinDir(), { recursive: true, force: true }));

  const seedProfile = async (sections) => {
    await mkdir(twinDir(), { recursive: true });
    await writeFile(profilePath(), JSON.stringify({
      version: '1.0.0', createdAt: T0, updatedAt: T0, profileSummary: null, lastSessionAt: T0, sections,
    }));
  };
  const personalizedResponse = () => ({
    questionId: PERSONALIZED_ID, answer: 'Example Film Two', answeredAt: T0,
    source: 'personalized', generatedQuestion: PERSONALIZED_TEXT,
  });

  it('writes the generated question text, not its id, when a personalized answer is submitted', async () => {
    const taste = await import('./taste-questionnaire.js');
    await taste.submitAnswer('movies', PERSONALIZED_ID, 'Example Film Two', {
      source: 'personalized', generatedQuestion: PERSONALIZED_TEXT,
    });
    const body = await readFile(aestheticsPath(), 'utf-8');
    expect(body).toContain(`### ${PERSONALIZED_TEXT}`);
    expect(body).not.toContain(PERSONALIZED_ID);
  });

  it('feeds the generated question text into the section summary prompt and AESTHETICS.md', async () => {
    await seedProfile({ movies: { status: 'completed', summary: null, responses: [personalizedResponse()] } });
    const { resolveTextProvider, callProviderAISimple } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue(PROVIDER);
    callProviderAISimple.mockResolvedValue({ text: '### Summary\n- fine' });
    const taste = await import('./taste-questionnaire.js');

    await taste.generateSectionSummary('movies');
    expect(callProviderAISimple.mock.calls[0][2]).toContain(`Q: ${PERSONALIZED_TEXT}`);
    expect(callProviderAISimple.mock.calls[0][2]).not.toContain(PERSONALIZED_ID);

    await taste.changeTasteMemory(withLike);
    const body = await readFile(aestheticsPath(), 'utf-8');
    expect(body).toContain(`### ${PERSONALIZED_TEXT}`);
    expect(body).not.toContain(PERSONALIZED_ID);
  });

  it('keeps one block per question when an answer is edited', async () => {
    const taste = await import('./taste-questionnaire.js');
    await taste.submitAnswer('movies', 'movies-core-1', 'Example Film One');
    await taste.submitAnswer('movies', 'movies-core-2', 'Slow and quiet');
    await taste.submitAnswer('movies', 'movies-core-1', 'Example Film Edited');
    const body = await readFile(aestheticsPath(), 'utf-8');
    expect(body).toContain('Example Film Edited');
    expect(body).not.toContain('Example Film One');
    expect(body).toContain('Slow and quiet');
    expect(body.match(/^### /gm)).toHaveLength(2);
  });

  it('renders an unknown synced section instead of throwing after the memory persisted', async () => {
    await seedProfile({
      future_section: { status: 'completed', summary: null, responses: [{ questionId: 'future-1', answer: 'Example Answer', answeredAt: T0 }] },
    });
    const taste = await import('./taste-questionnaire.js');

    await taste.changeTasteMemory(withLike);
    const body = await readFile(aestheticsPath(), 'utf-8');
    expect(body).toContain('## future_section');
    expect(body).toContain('### future-1');
  });
});

describe('resetting a section (#26505)', () => {
  const twinDir = () => join(tempRoot, 'digital-twin');
  const readDoc = () => readFile(join(twinDir(), 'AESTHETICS.md'), 'utf-8');

  beforeEach(() => rm(twinDir(), { recursive: true, force: true }));

  const answerTwoSections = async (taste) => {
    await taste.submitAnswer('movies', 'movies-core-1', 'Example Film One\n\nSecond paragraph.');
    await taste.submitAnswer('movies', 'movies-p25-x', 'Example Film Two', {
      source: 'personalized', generatedQuestion: 'Why that example?',
    });
    await taste.submitAnswer('food', 'food-core-1', 'Example Dish');
    await taste.changeTasteMemory(withLike);
  };

  it('takes only that section\'s answers out of AESTHETICS.md', async () => {
    const taste = await import('./taste-questionnaire.js');
    await answerTwoSections(taste);
    const added = 'A note the user wrote.';
    await writeFile(join(twinDir(), 'AESTHETICS.md'), (await readDoc()).replace('Second paragraph.\n\n', `Second paragraph.\n\n${added}\n\n`));

    await taste.resetSection('movies');

    const body = await readDoc();
    expect(body).not.toContain('Example Film');
    expect(body).not.toContain('Second paragraph');
    expect(body).not.toContain('Why that example?');
    expect(body).toContain(added);
    expect(body).toContain('Example Dish');
    expect(body).toContain(LIKE.text);
  });

  it('cleans a newer peer document that never saw the reset and keeps later answers', async () => {
    const taste = await import('./taste-questionnaire.js');
    const sync = await import('./digitalTwin/digital-twin-sync.js');
    await answerTwoSections(taste);
    const before = (await sync.getDigitalTwinSnapshot()).data;
    await taste.resetSection('movies');
    await taste.submitAnswer('movies', 'movies-core-2', 'Example Later Answer');

    const peer = structuredClone(before);
    for (const doc of peer.meta.documents) doc.updatedAt = '2999-01-01T00:00:00.000Z';
    peer.documents['AESTHETICS.md'] += '## Peer heading\n\nPeer text.\n\n### Why that example?\n\nExample Film Two\n\n';
    await sync.applyDigitalTwinRemote(peer);

    const body = await readDoc();
    expect(body).toContain('Peer text.');
    expect(body).not.toContain('Example Film');
    expect(body).not.toContain('Why that example?');
    expect(body).toContain('Example Dish');
    const responses = await taste.getSectionResponses('movies');
    expect(responses.map((r) => r.answer)).toEqual(['Example Later Answer']);
  });

  it('leaves another section\'s block and a live answer that starts like a reset one', async () => {
    const taste = await import('./taste-questionnaire.js');
    const sync = await import('./digitalTwin/digital-twin-sync.js');
    const same = { source: 'personalized', generatedQuestion: 'Why that example?' };
    await taste.submitAnswer('movies', 'movies-p25-x', 'Shared start', same);
    await taste.submitAnswer('food', 'food-p25-x', 'Example Dish', same);
    const before = (await sync.getDigitalTwinSnapshot()).data;
    await taste.resetSection('movies');
    expect(await readDoc()).toContain('Example Dish');

    await taste.submitAnswer('movies', 'movies-p25-x', 'Shared start\nand more', same);
    await sync.applyDigitalTwinRemote({ ...before, documents: {} });

    expect(await readDoc()).toContain('Shared start\nand more');
  });

  it('a later reset and later answers sort past a reset from a fast clock', async () => {
    const taste = await import('./taste-questionnaire.js');
    const resetAt = '2999-01-01T00:00:00.000Z';
    await taste.applyTasteProfileMerge(() => ({ merged: { sections: { movies: { status: 'pending', responses: [], resetAt } } }, changed: true }));
    await taste.resetSection('movies');
    const second = (await taste.readTasteSections()).movies.resetAt;
    expect(second > resetAt).toBe(true);

    await taste.submitAnswer('movies', 'movies-core-1', 'Example Film One');
    expect((await taste.readTasteSections()).movies.responses[0].answeredAt > second).toBe(true);
  });
});

describe('answers from two machines in AESTHETICS.md after a sync (#26521)', () => {
  const twinDir = () => join(tempRoot, 'digital-twin');
  const docPath = () => join(twinDir(), 'AESTHETICS.md');
  const readDoc = () => readFile(docPath(), 'utf-8');
  const stampOf = async () => JSON.parse(await readFile(join(twinDir(), 'meta.json'), 'utf-8'))
    .documents.find((doc) => doc.filename === 'AESTHETICS.md').updatedAt;

  beforeEach(() => Promise.all([twinDir(), join(tempRoot, 'machine-a'), join(tempRoot, 'machine-b')]
    .map((dir) => rm(dir, { recursive: true, force: true }))));

  const load = async () => ({
    taste: await import('./taste-questionnaire.js'),
    sync: await import('./digitalTwin/digital-twin-sync.js'),
  });

  // Both machines share one temp tree, so each one's twin directory is swapped out while the other runs.
  const machines = () => {
    const parked = (name) => join(tempRoot, `machine-${name}`);
    let active = 'a';
    return async (name) => {
      if (name !== active) {
        await rename(twinDir(), parked(active));
        if (existsSync(parked(name))) await rename(parked(name), twinDir());
        active = name;
      }
      vi.resetModules();
      return load();
    };
  };

  it.each([['a', 'b'], ['b', 'a']])('keeps both answers on both machines when %s syncs first, then settles', async (first, second) => {
    const use = machines();
    const answers = { a: ['movies-core-1', 'Example Film One'], b: ['movies-core-2', 'Slow and quiet'] };
    for (const name of ['a', 'b']) {
      const { taste } = await use(name);
      await taste.submitAnswer('movies', ...answers[name]);
    }
    const pull = async (to, from) => {
      const { data } = await (await use(from)).sync.getDigitalTwinSnapshot();
      await (await use(to)).sync.applyDigitalTwinRemote(data);
      return { body: await readDoc(), stamp: await stampOf() };
    };

    await pull(first, second);
    await pull(second, first);
    const settled = { [first]: await pull(first, second), [second]: await pull(second, first) };

    for (const name of ['a', 'b']) {
      expect(settled[name].body).toContain('Example Film One');
      expect(settled[name].body).toContain('Slow and quiet');
      expect(settled[name].body.match(/^### /gm)).toHaveLength(2);
    }
    expect(await pull(first, second)).toEqual(settled[first]);
    expect(await pull(second, first)).toEqual(settled[second]);
  });

  const FUTURE = '2999-01-01T00:00:00.000Z';
  const same = { source: 'personalized', generatedQuestion: 'Why that example?' };
  // A newer peer copy of this machine's data whose document is `body`.
  const peerWith = async (sync, body) => {
    const { data } = await sync.getDigitalTwinSnapshot();
    const peer = structuredClone(data);
    for (const doc of peer.meta.documents) doc.updatedAt = FUTURE;
    peer.documents['AESTHETICS.md'] = body;
    return peer;
  };

  it('adds only the missing blocks, in their own sections, and keeps peer text', async () => {
    const { taste, sync } = await load();
    await taste.submitAnswer('movies', 'movies-p25-x', 'Example Film Two', same);
    await taste.submitAnswer('food', 'food-p25-x', 'Example Dish', same);
    await taste.applyTasteProfileMerge((local) => ({
      merged: { ...local, sections: { ...local.sections, future_section: { responses: [{ questionId: 'future-1', answer: 'Example Later', answeredAt: FUTURE }] } } },
      changed: true,
    }));
    const { label } = taste.TASTE_SECTIONS.food;
    // The last line is open, and the movies answer with the same question is absent.
    const peerBody = `# Aesthetic Preferences\n\n## ${label}\n\n### Why that example?\n\nPeer wording of the dish.\n\n## Peer heading\n\nPeer text.`;

    await sync.applyDigitalTwinRemote(await peerWith(sync, peerBody));

    const body = await readDoc();
    expect(body.startsWith(peerBody)).toBe(true);
    expect(body).toContain(`## ${taste.TASTE_SECTIONS.movies.label}\n\n### Why that example?\n\nExample Film Two\n`);
    expect(body).toContain('## future_section\n\n### future-1\n\nExample Later\n');
    expect(body).not.toContain('Example Dish');
  });

  it('leaves the bytes and stamp alone when nothing is missing, and a hand-removed block out when nothing arrived', async () => {
    const { taste, sync } = await load();
    await taste.submitAnswer('movies', 'movies-core-1', 'Example Film One\n\n## Notes inside an answer');
    await taste.submitAnswer('movies', 'movies-core-2', 'Slow and quiet');
    const complete = await readDoc();
    const stamp = await stampOf();
    const { data } = await sync.getDigitalTwinSnapshot();
    const peer = { ...data, taste: { ...data.taste, updatedAt: FUTURE, lastSessionAt: FUTURE } };

    await sync.applyDigitalTwinRemote(peer);
    expect(await readDoc()).toBe(complete);
    expect(await stampOf()).toBe(stamp);

    const trimmed = '# Aesthetic Preferences\n\nOnly my own words.\n';
    await writeFile(docPath(), trimmed);
    await sync.applyDigitalTwinRemote({ meta: { ...data.meta, documents: [] }, documents: { 'OTHER.md': 'Other\n' } });
    expect(await readDoc()).toBe(trimmed);
  });

  it('does not bring back a reset answer or a deleted document', async () => {
    const { taste, sync } = await load();
    await taste.submitAnswer('movies', 'movies-core-1', 'Example Film One');
    await taste.submitAnswer('food', 'food-core-1', 'Example Dish');
    const { data: before } = await sync.getDigitalTwinSnapshot();
    await taste.resetSection('movies');
    await taste.submitAnswer('movies', 'movies-core-2', 'Example Later Answer');

    await sync.applyDigitalTwinRemote(await peerWith(sync, '# Aesthetic Preferences\n'));
    const body = await readDoc();
    expect(body).toContain('Example Dish');
    expect(body).toContain('Example Later Answer');
    expect(body).not.toContain('Example Film');

    await rm(docPath());
    const peerAnswer = { questionId: 'food-core-2', answer: 'Example Method', answeredAt: FUTURE };
    const taste2 = structuredClone(before.taste);
    taste2.sections.food.responses.push(peerAnswer);
    const meta = structuredClone(before.meta);
    meta.documents = [];
    meta.deletedDocuments = [{ filename: 'AESTHETICS.md', deletedAt: FUTURE }];
    await sync.applyDigitalTwinRemote({ taste: taste2, meta, documents: {} });
    expect(existsSync(docPath())).toBe(false);
  });
});

describe('`##` lines inside a taste answer (#26527)', () => {
  const twinDir = () => join(tempRoot, 'digital-twin');
  const docPath = () => join(twinDir(), 'AESTHETICS.md');
  const readDoc = () => readFile(docPath(), 'utf-8');
  const LONG = 'Example Film One\n\n## Why it stays\n\nBecause of the ending.\n\n### A detail\n\nThe last shot.';
  const submit = (taste, answer, questionId = 'movies-core-1') => taste.submitAnswer('movies', questionId, answer);

  beforeEach(async () => {
    await rm(twinDir(), { recursive: true, force: true });
    // The meta cache outlives the directory; an earlier test leaves a future tombstone in it.
    const { cache } = await import('./digitalTwin/digital-twin-meta.js');
    cache.meta.data = null;
    cache.meta.timestamp = 0;
  });

  const block = (taste, questionId, answer) =>
    `### ${taste.TASTE_SECTIONS.movies.questions.find((q) => q.id === questionId).text}\n\n${answer}\n`;

  it('keeps the answer whole when another is added, and edits remove all of it', async () => {
    const taste = await import('./taste-questionnaire.js');
    await submit(taste, LONG);
    await submit(taste, 'Slow and quiet', 'movies-core-2');
    expect(await readDoc()).toContain(`${block(taste, 'movies-core-1', LONG)}\n${block(taste, 'movies-core-2', 'Slow and quiet')}`);

    // The new answer is the first line of the old one.
    await submit(taste, 'Example Film One');
    const body = await readDoc();
    expect(body).toContain(`${block(taste, 'movies-core-1', 'Example Film One')}\n${block(taste, 'movies-core-2', 'Slow and quiet')}`);
    expect(body).not.toMatch(/Why it stays|ending|A detail|last shot/);
  });

  it('keeps a section the user added below the new blocks, and an answer that repeats a section heading', async () => {
    const taste = await import('./taste-questionnaire.js');
    const heading = `Example\n## ${taste.TASTE_SECTIONS.movies.label}\n## ${taste.TASTE_SECTIONS.food.label}`;
    await submit(taste, heading);
    const added = '## My notes\n\nMy own words.\n';
    await writeFile(docPath(), `${await readDoc()}${added}`);
    await submit(taste, 'Slow and quiet', 'movies-core-2');
    await taste.submitAnswer('food', 'food-core-1', 'Example Dish');

    const body = await readDoc();
    expect(body).toContain(`${block(taste, 'movies-core-1', heading)}\n${block(taste, 'movies-core-2', 'Slow and quiet')}`);
    expect(body.indexOf('Slow and quiet')).toBeLessThan(body.indexOf(added));
    expect(body.indexOf(added)).toBeLessThan(body.indexOf('Example Dish'));
  });

  it('removes the old text when a failed edit is retried', async () => {
    const taste = await import('./taste-questionnaire.js');
    await submit(taste, LONG);
    state.failMetaWrite = true;
    await expect(submit(taste, 'Example Edited')).rejects.toThrow('injected meta failure');
    state.failMetaWrite = false;
    await submit(taste, 'Example Edited');

    const body = await readDoc();
    expect(body.match(/^### /gm)).toHaveLength(1);
    expect(body).toContain('Example Edited');
    expect(body).not.toMatch(/Why it stays|last shot/);
  });

  it('reads an answer in a document with CRLF line ends', async () => {
    const taste = await import('./taste-questionnaire.js');
    await submit(taste, LONG);
    const crlf = (await readDoc()).replaceAll('\n', '\r\n');
    await writeFile(docPath(), crlf);
    await submit(taste, 'Slow and quiet', 'movies-core-2');

    expect((await readDoc()).startsWith(crlf)).toBe(true);
  });

  it('replaces the block of an edited answer in a CRLF document', async () => {
    const taste = await import('./taste-questionnaire.js');
    await submit(taste, LONG);
    const added = '## My notes\r\n\r\nMy own words.\r\n';
    await writeFile(docPath(), `${(await readDoc()).replaceAll('\n', '\r\n')}${added}`);
    await submit(taste, 'Example Edited');

    const body = await readDoc();
    expect(body.match(/^### /gm)).toHaveLength(1);
    expect(body).toContain(`${block(taste, 'movies-core-1', 'Example Edited').replaceAll('\n', '\r\n')}\r\n${added}`);
    expect(body).not.toMatch(/Why it stays|last shot|[^\r]\n/);
    await submit(taste, 'Example Edited');
    expect(await readDoc()).toBe(body);
  });

  it('takes the answers of a reset section out of a CRLF document', async () => {
    const taste = await import('./taste-questionnaire.js');
    await submit(taste, LONG);
    await submit(taste, 'Slow and quiet', 'movies-core-2');
    await taste.submitAnswer('food', 'food-core-1', 'Example Dish');
    const note = 'A note the user wrote.';
    await writeFile(docPath(), (await readDoc()).replace('Slow and quiet\n', `Slow and quiet\n\n${note}\n`).replaceAll('\n', '\r\n'));

    await taste.resetSection('movies');

    const body = await readDoc();
    expect(body).not.toMatch(/Example Film|Why it stays|last shot|Slow and quiet|[^\r]\n/);
    expect(body).toContain(`${note}\r\n`);
    expect(body).toContain('Example Dish\r\n');
  });

  it('adds a synced block below the whole answer', async () => {
    const taste = await import('./taste-questionnaire.js');
    const sync = await import('./digitalTwin/digital-twin-sync.js');
    await submit(taste, LONG);
    const peerBody = `${await readDoc()}## My notes\n\nMy own words.\n`;
    await submit(taste, 'Slow and quiet', 'movies-core-2');
    const { data } = await sync.getDigitalTwinSnapshot();
    const peer = structuredClone(data);
    for (const doc of peer.meta.documents) doc.updatedAt = '2999-01-01T00:00:00.000Z';
    peer.documents['AESTHETICS.md'] = peerBody;

    await sync.applyDigitalTwinRemote(peer);

    const body = await readDoc();
    expect(body).toContain(`${block(taste, 'movies-core-1', LONG)}\n${block(taste, 'movies-core-2', 'Slow and quiet')}`);
    expect(body).toContain('## My notes\n\nMy own words.\n');
    expect(body.indexOf('Slow and quiet')).toBeLessThan(body.indexOf('## My notes'));
  });
});

describe('editing a saved answer (#26666)', () => {
  const T0 = '2026-01-01T00:00:00.000Z';
  const profilePath = () => join(tempRoot, 'digital-twin', 'taste-profile.json');

  it('flags an older summary, keeps the other answers and stored question metadata, until it is regenerated', async () => {
    await mkdir(join(tempRoot, 'digital-twin'), { recursive: true });
    // A summary and answers as an older version stored them: no summaryAt.
    await writeFile(profilePath(), JSON.stringify({
      version: '1.0.0', createdAt: T0, updatedAt: T0, profileSummary: null, lastSessionAt: T0,
      sections: {
        movies: {
          status: 'completed',
          summary: 'Example summary',
          responses: [
            { questionId: 'movies-p25-example', answer: 'Old answer', answeredAt: T0, source: 'personalized', generatedQuestion: 'Example question?', identityContextUsed: ['BOOKS.md'] },
            { questionId: 'movies-core-2', answer: 'Kept answer', answeredAt: T0 },
          ],
        },
      },
    }));
    const taste = await import('./taste-questionnaire.js');
    const movies = async () => (await taste.getTasteProfile()).sections.find((s) => s.id === 'movies');
    expect((await movies()).summaryOutdated).toBe(false);

    await taste.submitAnswer('movies', 'movies-p25-example', 'New answer');
    taste.invalidateCache();

    expect((await movies()).summaryOutdated).toBe(true);
    const stored = JSON.parse(await readFile(profilePath(), 'utf-8')).sections.movies.responses;
    expect(stored[0]).toMatchObject({ answer: 'New answer', answeredAt: T0, source: 'personalized', generatedQuestion: 'Example question?', identityContextUsed: ['BOOKS.md'] });
    expect(stored[1].answer).toBe('Kept answer');

    const { resolveTextProvider, callProviderAISimple } = await import('./aiProvider.js');
    resolveTextProvider.mockResolvedValue({ id: 'provider-1', defaultModel: 'model-1' });
    callProviderAISimple.mockResolvedValue({ text: 'New summary' });
    await taste.generateSectionSummary('movies');
    expect((await movies()).summaryOutdated).toBe(false);
  });
});

describe('saved AI runs of a reset taste section', () => {
  const runsDir = join(tempRoot, 'runs');
  const seed = () => seedRuns(runsDir, ['taste-summary', 'taste-deep-question', 'digital-twin']);

  it('purges the runs that quote taste answers', async () => {
    const taste = await import('./taste-questionnaire.js');
    seed();
    await taste.resetSection('food');
    expect(savedRunSources(runsDir)).toEqual(['digital-twin']);
  });

  it('purges for a reset from another machine, and not for synced answers', async () => {
    const taste = await import('./taste-questionnaire.js');
    const { applyDigitalTwinRemote } = await import('./digitalTwin/digital-twin-sync.js');
    const later = () => new Date(Date.now() + 60_000).toISOString();
    const section = (extra) => ({ taste: { sections: { music: { status: 'pending', responses: [], summary: null, ...extra } } } });
    await taste.resetSection('music');
    seed();

    await applyDigitalTwinRemote(section({ responses: [{ questionId: 'music-core-1', answer: 'made-up answer', answeredAt: later() }] }));
    expect(savedRunSources(runsDir)).toHaveLength(3);

    await applyDigitalTwinRemote(section({ resetAt: new Date(Date.now() + 120_000).toISOString() }));
    expect(savedRunSources(runsDir)).toEqual(['digital-twin']);
  });
});
