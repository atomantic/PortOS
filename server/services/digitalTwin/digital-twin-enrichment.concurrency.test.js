/**
 * Enrichment writes share withMetaLock (#14159): overlapping answers for one
 * category must both land in the markdown, a repeated answer must not
 * duplicate or recount, and a list save must not interleave with an append.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ beforeWrite: null }));
const root = await mkdtemp(join(tmpdir(), 'digital-twin-enrichment-lock-'));
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, digitalTwin: root },
    atomicWrite: async (path, data) => { await state.beforeWrite?.(path); return actual.atomicWrite(path, data); } };
});
vi.mock('../provider/providers.js', () => ({ getActiveProvider: async () => null, getProviderById: async () => null }));
vi.mock('../promptService.js', () => ({ buildPrompt: async () => 'example prompt' }));
vi.mock('./digital-twin-context.js', () => ({
  getDigitalTwinForPrompt: async () => '',
  getDigitalTwinContextWithDocs: async () => ({ content: '', documentsUsed: [] })
}));
vi.mock('./digital-twin-analysis.js', async (original) => ({ applyConfidenceDimensions: (await original()).applyConfidenceDimensions, refreshLocalConfidence: vi.fn() }));
vi.mock('../../lib/databaseMaintenanceJournal.js', () => ({ assertDatabaseAdmission() {} }));

const { generateEnrichmentQuestion, processEnrichmentAnswer, saveEnrichmentListDocument, getEnrichmentListItems } = await import('./digital-twin-enrichment.js');
const { DEFAULT_META, cache, loadMeta, saveMeta, updateSettings } = await import('./digital-twin-meta.js');
const { ENRICHMENT_CATEGORIES, SCALE_QUESTIONS } = await import('./digital-twin-constants.js');
const { createPersona, updatePersona, deletePersona, setActivePersona } = await import('./digital-twin-personas.js');

const category = 'values';
const targetDoc = ENRICHMENT_CATEGORIES[category].targetDoc;
const readDoc = () => readFile(join(root, targetDoc), 'utf8');
const readMeta = async () => JSON.parse(await readFile(join(root, 'meta.json'), 'utf8'));
const answer = (question, text) => processEnrichmentAnswer({ category, question, answer: text });
const turn = () => new Promise(resolve => setImmediate(resolve));

beforeEach(async () => {
  state.beforeWrite = null;
  cache.meta.data = null; cache.meta.timestamp = 0;
  await rm(root, { recursive: true, force: true }); await mkdir(root);
  await writeFile(join(root, 'meta.json'), JSON.stringify(structuredClone(DEFAULT_META)));
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

describe('enrichment write serialization (#14159)', () => {
  it('keeps both overlapping answers and counts each once', async () => {
    // Stall the first markdown write so the second answer would read stale content without the lock.
    let stalled = false;
    state.beforeWrite = async path => {
      if (!stalled && path.endsWith(targetDoc)) { stalled = true; await turn(); await turn(); }
    };
    await Promise.all([answer('Q1', 'Answer one'), answer('Q2', 'Answer two')]);

    const doc = await readDoc();
    expect(doc).toContain('### Q1\n\nAnswer one');
    expect(doc).toContain('### Q2\n\nAnswer two');
    expect((await readMeta()).enrichment.questionsAnswered[category]).toBe(2);
  });

  it('does not duplicate or recount a repeated answer', async () => {
    await Promise.all([answer('Q1', 'Same'), answer('Q1', 'Same')]);
    await answer('Q1', 'Same');

    expect((await readDoc()).match(/### Q1/g)).toHaveLength(1);
    expect((await readMeta()).enrichment.questionsAnswered[category]).toBe(1);
  });

  it('applies a list save after an in-flight answer instead of interleaving', async () => {
    const firstWrite = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    let stalled = false;
    state.beforeWrite = async path => {
      if (!stalled && path.endsWith(targetDoc)) {
        stalled = true;
        firstWrite.resolve();
        await releaseFirst.promise;
      }
    };
    const first = answer('Q1', 'Answer one');
    // The answer first resolves its provider and acquires asynchronous backup
    // admission. Wait until it is actually writing under withMetaLock.
    await firstWrite.promise;
    const save = saveEnrichmentListDocument(category, '# Saved list\n', [{ title: 'A' }, { title: 'B' }]);
    try {
      await turn();
    } finally {
      releaseFirst.resolve();
      await Promise.all([first, save]);
    }

    expect(await readDoc()).toBe('# Saved list\n');
    expect((await readMeta()).enrichment.questionsAnswered[category]).toBe(2);
  });
});

describe('which question is offered next (#26299)', () => {
  const { questions } = ENRICHMENT_CATEGORIES[category];
  const next = (skipIndices) => generateEnrichmentQuestion(category, undefined, undefined, skipIndices, { structuredOnly: true });
  const rate = ({ id, text }) => processEnrichmentAnswer({
    category, questionType: 'scale', question: text, scaleQuestionId: id, scaleValue: 4,
  });
  const ratings = SCALE_QUESTIONS.filter(q => q.category === category);
  const startFrom = async (enrichment) => saveMeta({ ...await loadMeta(), enrichment: { completedCategories: [], lastSession: null, ...enrichment } });

  it('moves on after an answer and offers the skipped question in the next session', async () => {
    await answer((await next([0])).question, 'Second answer');

    expect(await next([0])).toMatchObject({ question: questions[2], questionIndex: 2 });
    expect(await next()).toMatchObject({ question: questions[0], questionIndex: 0, questionNumber: 2, totalQuestions: 3 });

    await answer(questions[0], 'First answer');
    await answer(questions[2], 'Third answer');
    expect(await next()).toMatchObject({ questionType: 'scale', scaleQuestionId: ratings[0].id });
  });

  it('keeps the text questions open while only ratings are answered', async () => {
    for (const rating of ratings) await rate(rating);

    expect((await readMeta()).enrichment.questionsAnswered[category]).toBe(ratings.length);
    expect(await next()).toMatchObject({ question: questions[0], questionNumber: 1 });
  });

  it('continues where a twin with only a count had stopped, not counting its ratings as text answers', async () => {
    await startFrom({ questionsAnswered: { [category]: 2 }, scaleQuestionsAnswered: { [ratings[0].id]: 3 } });
    expect(await next()).toMatchObject({ question: questions[1] });

    // The count must not be split a second time once the list exists.
    await rate(ratings[1]);
    await answer('A follow-up question', 'An answer');
    expect(await next()).toMatchObject({ question: questions[1] });
  });
});

async function expectMetaWriteFailure(write) {
  const cached = await loadMeta();
  const persisted = await readFile(join(root, 'meta.json'));
  state.beforeWrite = path => {
    if (path === join(root, 'meta.json')) throw new Error('injected meta failure');
  };
  try {
    await expect(write()).rejects.toThrow('injected meta failure');
  } finally {
    state.beforeWrite = null;
  }
  expect(cache.meta.data).toBe(cached);
  expect(await loadMeta()).toEqual(JSON.parse(persisted));
  expect(await readFile(join(root, 'meta.json'))).toEqual(persisted);
}

describe('enrichment metadata write failures (#17597)', () => {
  const cases = [
    {
      name: 'free-text answer',
      category,
      write: () => answer('Example question', 'Example answer'),
      content: '### Example question\n\nExample answer\n\n',
      metadata: { enrichment: { questionsAnswered: { values: 1 } }, confidence: { dimensions: { values: 0.15 } } },
    },
    {
      name: 'scale answer',
      category: 'communication',
      write: () => processEnrichmentAnswer({
        category: 'communication', questionType: 'scale', question: 'Example scale', scaleQuestionId: 'comm-f', scaleValue: 5,
      }),
      content: '### Example scale\n\nResponse: Very Formal (5/5)\n\n',
      metadata: {
        enrichment: { questionsAnswered: { communication: 1 }, scaleQuestionsAnswered: { 'comm-f': 5 } },
        confidence: { dimensions: { communication: 0.15 } },
        traits: { communicationProfile: { formality: 10 } },
      },
    },
    {
      name: 'list document',
      category: 'favorite_books',
      write: () => saveEnrichmentListDocument('favorite_books', '# Saved list\n', [{ title: 'Example book' }]),
      content: '# Saved list\n',
      metadata: {
        enrichment: {
          questionsAnswered: { favorite_books: 1 },
          completedCategories: ['favorite_books'],
          listItems: { favorite_books: [{ title: 'Example book' }] },
        },
      },
    },
  ];

  describe.each(cases)('$name', ({ category, write, content, metadata }) => {
    // An invalid UTF-8 byte makes accidental text decoding during rollback observable.
    it.each([null, Buffer.from('# Previous\r\n\xff', 'latin1')])('restores the prior file (%s) and persists a retry', async previous => {
      const filename = ENRICHMENT_CATEGORIES[category].targetDoc;
      const path = join(root, filename);
      const updatedAt = '2000-01-01T00:00:00.000Z';
      if (previous !== null) {
        await writeFile(path, previous);
        const existingDoc = { id: 'example-doc', filename, title: 'Example', category: 'enrichment', enabled: true, priority: 30, weight: 5, updatedAt };
        await saveMeta({ ...await loadMeta(), documents: [existingDoc] });
      }
      await expectMetaWriteFailure(write);

      if (previous === null) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(path)).toEqual(previous);

      await write();
      const markdown = await readFile(path, 'utf8');
      expect(markdown.split(content)).toHaveLength(2);
      const persisted = await readMeta();
      expect(persisted).toMatchObject(metadata);
      expect(persisted.documents).toEqual([expect.objectContaining({ filename })]);
      if (previous !== null) {
        expect(persisted.documents[0]).toMatchObject({ id: 'example-doc', updatedAt: expect.any(String) });
        expect(persisted.documents[0].updatedAt > updatedAt).toBe(true);
      }
      expect(await loadMeta()).toEqual(persisted);
    });
  });
});

describe('persona and settings metadata write failures (#17597)', () => {
  it.each([
    ['create persona', () => createPersona({ name: 'New persona', instructions: 'Example instructions' })],
    ['update persona', id => updatePersona(id, { name: 'Updated persona' })],
    ['delete persona', id => deletePersona(id)],
    ['clear active persona', () => setActivePersona(null)],
    ['update settings', () => updateSettings({ maxContextTokens: 5000 })],
  ])('preserves the cached and persisted metadata on %s', async (_name, write) => {
    const { id } = await createPersona({ name: 'Example persona', instructions: 'Example instructions' });
    await setActivePersona(id);
    await expectMetaWriteFailure(() => write(id));
  });
});

it('preserves saved list items through a cold metadata load and settings save', async () => {
  const items = [{ title: 'First book', note: 'A favorite' }, { title: 'Second book' }];
  await saveEnrichmentListDocument('favorite_books', '# Favorite books\n', items);

  const saved = await readMeta();
  expect(saved.enrichment.listItems).toEqual({ favorite_books: items });
  expect(saved.enrichment.listItemsUpdatedAt).toEqual({ favorite_books: saved.enrichment.lastSession });
  // A nested default distinguishes a successful parse from the raw fallback.
  delete saved.settings.includePrivacyContext;
  await writeFile(join(root, 'meta.json'), JSON.stringify(saved));
  cache.meta.data = null;

  expect((await loadMeta()).settings.includePrivacyContext).toBe(false);
  expect(await getEnrichmentListItems('favorite_books')).toEqual(items);
  await updateSettings({ maxContextTokens: 6000 });
  expect((await readMeta()).enrichment.listItems).toEqual(saved.enrichment.listItems);

  cache.meta.data = null;
  expect(await getEnrichmentListItems('favorite_books')).toEqual(items);
});

it('saves a list on its own: no document is written and the category is not complete', async () => {
  await saveEnrichmentListDocument('favorite_books', undefined, [{ title: 'First book', note: '' }]);
  expect(await getEnrichmentListItems('favorite_books')).toEqual([{ title: 'First book', note: '' }]);
  const { enrichment, documents } = await readMeta();
  expect(enrichment.completedCategories).not.toContain('favorite_books');
  expect(documents.some(({ filename }) => filename === ENRICHMENT_CATEGORIES.favorite_books.targetDoc)).toBe(false);

  // Beside a saved document only the list changes.
  await saveEnrichmentListDocument('favorite_books', '# Favorite books\n', [{ title: 'First book' }]);
  await saveEnrichmentListDocument('favorite_books', undefined, []);
  expect(await getEnrichmentListItems('favorite_books')).toEqual([]);
  expect(await readFile(join(root, ENRICHMENT_CATEGORIES.favorite_books.targetDoc), 'utf-8')).toBe('# Favorite books\n');
});

describe('a question for a named dimension (#26509)', () => {
  const category = 'personality_assessments';
  const next = (dimension, skipIndices) =>
    generateEnrichmentQuestion(category, undefined, undefined, skipIndices, { structuredOnly: true, dimension });
  const ratings = SCALE_QUESTIONS.filter(q => q.category === category);
  const neurotic = ratings.flatMap((q, i) => (q.dimension === 'neuroticism' ? [i] : []));
  const { questions } = ENRICHMENT_CATEGORIES[category];

  it('offers its ratings first, and the present order without a dimension or once they are done', async () => {
    expect(await next('neuroticism')).toMatchObject({ scaleQuestionId: ratings[neurotic[0]].id, scaleIndex: neurotic[0] });
    expect(await next()).toMatchObject({ question: questions[0], questionIndex: 0 });
    const allSkipped = neurotic.map(i => -(i + 1));
    expect(await next('neuroticism', allSkipped)).toMatchObject({ question: questions[0] });

    for (const i of neurotic) {
      await processEnrichmentAnswer({
        category, questionType: 'scale', question: ratings[i].text, scaleQuestionId: ratings[i].id, scaleValue: 4,
      });
    }
    expect(await next('neuroticism')).toMatchObject({ question: questions[0] });
  });

  it('raises that dimension from a text answer, ignoring one the category does not rate', async () => {
    const answered = dimension => processEnrichmentAnswer({ category, question: `Q ${dimension}`, answer: 'A', dimension });

    expect(await answered('extraversion')).toMatchObject({ dimension: 'extraversion' });
    expect((await readMeta()).confidence.dimensions.extraversion).toBeGreaterThan(0);
    expect(await answered('values')).toMatchObject({ dimension: 'openness' });
  });
});
