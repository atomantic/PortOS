import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-taste-memory-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

// Only the stores with the evidence and the model are fakes; profile, document and briefing are real.
const fake = vi.hoisted(() => ({ annotationsError: null, annotations: {}, trackError: null, commissions: [], settings: {}, reply: null, prompts: [], provider: null }));
vi.mock('../creativeCommissions/store.js', () => ({ listCommissions: async () => fake.commissions }));
vi.mock('../creativeSketches/store.js', () => ({ listSketchTasteEvidence: async () => [] }));
vi.mock('../mediaAnnotations.js', () => ({ listAnnotations: async () => { if (fake.annotationsError) throw fake.annotationsError; return fake.annotations; } }));
vi.mock('../tracks/index.js', () => ({
  getTrack: async (id) => { if (fake.trackError) throw fake.trackError; return { id, title: 'Night drive', prompt: 'slow synth song' }; },
  listTracks: async () => [],
}));
vi.mock('../moodBoard/index.js', () => ({ listBoards: async () => [] }));
vi.mock('../musicVideo/projects/projects.js', () => ({ listProjectFields: async () => [] }));
vi.mock('../mediaAssetIndex/db.js', () => ({ listAssetPrompts: async () => new Map() }));
vi.mock('../twinEnrichment.js', () => ({ getTasteEvidence: async () => null, buildConsumptionBrief: () => '' }));
vi.mock('../settings.js', () => ({ getSettings: async () => fake.settings }));
vi.mock('../promptRunner.js', () => ({
  resolveProviderAndModel: async ({ model }) => ({ provider: fake.provider, selectedModel: model || 'example-model' }),
  assertProvider: () => {},
  runPromptThroughProvider: vi.fn(async (args) => {
    fake.prompts.push(args);
    return { text: JSON.stringify({ operations: await fake.reply(args.prompt) }) };
  }),
}));

const { runPromptThroughProvider } = await import('../promptRunner.js');
const memory = await import('./tasteMemory.js');
const { getActiveTwinBriefing } = await import('./digital-twin-context.js');
const taste = await import('../taste-questionnaire.js');
const { invalidateDigitalTwinCaches } = await import('./digital-twin-cache.js');

const { digitalTwin: twinDir, runs: runsDir } = (await import('../../lib/fileUtils.js')).PATHS;
let day = 0;
/** `count` new commission reactions, each a day after the last. */
function react(count, { rating = 'up', note = '', intent = 'worn tape footage' } = {}) {
  const feedback = Array.from({ length: count }, () => {
    day += 1;
    const at = new Date(Date.UTC(2026, 0, day)).toISOString();
    return { id: `cfeedback-run-${day}`, runId: `run-${day}`, rating, note, tags: [], at };
  });
  fake.commissions = [...fake.commissions, { id: `c-${day}`, name: `Commission ${day}`, targetAbility: 'video', brief: { intent: `${intent} ${day}` }, feedback }];
}
/** The prompt's id of the first reaction whose line contains `text`. */
const cite = (prompt, text) => prompt.split('\n').find((line) => /^r\d+ \[/.test(line) && line.includes(text)).split(' ')[0];
// An open question quotes the entry it is about, so match likes and dislikes only.
const entryId = (prompt, text) => prompt.split('\n').find((line) => /^m\d+ \[(like|dislike)/.test(line) && line.includes(text))?.split(' ')[0];
const add = (over) => ({ op: 'add', kind: 'like', domain: 'video', text: 'A camera held low and close.', evidence: ['r1'], confidence: 2, ...over });
const learn = () => memory.learnOnSchedule();
const texts = async () => (await memory.getTasteMemory()).entries.map(({ kind, text }) => `${kind}: ${text}`);

beforeEach(async () => {
  await rm(twinDir, { recursive: true, force: true });
  taste.invalidateCache();
  invalidateDigitalTwinCaches();
  runPromptThroughProvider.mockClear();
  Object.assign(fake, { annotationsError: null, annotations: {}, trackError: null, commissions: [], settings: {}, reply: () => [], prompts: [], provider: { id: 'example', name: 'Example', type: 'api', enabled: true } });
  day = 0;
});
afterAll(cleanup);

describe('learning', () => {
  it('makes no model call with fewer than five new reactions, and counts from the last run', async () => {
    react(4);
    expect(await learn()).toMatchObject({ status: 'too-few', newReactions: 4 });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    react(1);
    expect(await learn()).toMatchObject({ status: 'learned', newReactions: 5 });
    react(4);
    expect(await learn()).toMatchObject({ status: 'too-few', newReactions: 4 });
    expect(runPromptThroughProvider).toHaveBeenCalledTimes(1);
  });

  it('brings a dislike on one commission into the creative briefing of every other one', async () => {
    react(4);
    react(1, { rating: 'down', note: 'The motion is too stiff' });
    fake.reply = (prompt) => [add({ kind: 'dislike', text: 'Stiff, evenly timed motion.', evidence: [cite(prompt, 'too stiff')], confidence: 3 })];
    await learn();
    const briefing = await getActiveTwinBriefing({ creative: true });
    expect(briefing).toContain('## What I avoid');
    expect(briefing).toContain('- Video: Stiff, evenly timed motion.');
    const [entry] = (await memory.getTasteMemory()).entries;
    expect(entry).toMatchObject({ source: 'learned', evidence: [{ key: 'commission:run-5', link: '/creative-commission/c-5?run=run-5', label: 'The motion is too stiff' }] });
  });

  it('saves nothing without evidence that was sent, and keeps the good changes of the same reply', async () => {
    react(5);
    fake.reply = () => [add({ text: 'Made up.', evidence: ['r99'] }), add({ text: 'No evidence.', evidence: [] }), add({ text: 'Unknown kind.', kind: 'love' }), add()];
    expect((await learn()).counts).toMatchObject({ added: 1, dropped: 3 });
    expect(await texts()).toEqual(['like: A camera held low and close.']);
  });

  it('fails without moving on when the reply is unusable, so the same reactions are read again', async () => {
    react(5);
    fake.reply = () => [add({ evidence: ['r99'] })];
    await expect(learn()).rejects.toMatchObject({ code: 'TASTE_MEMORY_REPLY' });
    expect(await memory.getTasteMemory()).toMatchObject({ entries: [], evidenceThrough: null, learning: false, lastRun: { status: 'failed', error: expect.any(String) } });
  });

  it('never changes an edited or a pinned entry in ten runs, and asks once instead', async () => {
    react(5);
    fake.reply = () => [add({ text: 'Grain in still pictures.' }), add({ text: 'A slow first shot.' })];
    await learn();
    const [first, second] = (await memory.getTasteMemory()).entries;
    const edited = await memory.updateTasteEntry(first.id, { text: 'Heavy grain, only in stills.' });
    const pinned = await memory.updateTasteEntry(second.id, { pinned: true });
    for (let run = 0; run < 10; run += 1) {
      react(5);
      fake.reply = (prompt) => [
        { op: 'update', id: entryId(prompt, edited.text), text: 'No grain at all.', evidence: ['r1'], confidence: 3 },
        { op: 'retire', id: entryId(prompt, pinned.text), evidence: ['r2'] },
      ];
      await learn().catch(() => {});
    }
    const { entries } = await memory.getTasteMemory();
    expect(entries.filter(({ kind }) => kind !== 'question').sort((a, b) => a.text.localeCompare(b.text)))
      .toEqual([edited, pinned].sort((a, b) => a.text.localeCompare(b.text)));
    expect(entries.filter(({ kind }) => kind === 'question')).toHaveLength(2);
    expect(fake.prompts.at(-1).prompt).toContain('kept by the person] Heavy grain, only in stills.');
  });

  it('keeps an edit the user made while the model was working', async () => {
    react(5);
    fake.reply = () => [add()];
    await learn();
    const [{ id }] = (await memory.getTasteMemory()).entries;
    react(5);
    fake.reply = async (prompt) => {
      await memory.updateTasteEntry(id, { text: 'A camera held low, never close.' });
      return [{ op: 'update', id: entryId(prompt, 'low and close'), text: 'Something else.', evidence: ['r1'], confidence: 3 }];
    };
    // The change was about the old words, so it neither lands nor asks about the new ones.
    expect(await learn()).toMatchObject({ status: 'learned', counts: { skipped: 1, asked: 0 } });
    expect(await texts()).toEqual(['like: A camera held low, never close.']);
  });

  it('succeeds with nothing new when the reply only repeats what the memory holds', async () => {
    react(5);
    fake.reply = () => [add()];
    await learn();
    react(5);
    expect(await learn()).toMatchObject({ status: 'learned', counts: { skipped: 1, added: 0 } });
  });

  it('sends nothing and does not move on while a store cannot be read', async () => {
    react(5);
    fake.annotationsError = new Error('disk');
    await expect(learn()).rejects.toMatchObject({ code: 'TASTE_EVIDENCE_UNAVAILABLE' });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    fake.annotationsError = null;
    expect(await learn()).toMatchObject({ status: 'learned', newReactions: 5 });
  });

  it('does not move past a bare thumb on a track whose store cannot be read', async () => {
    fake.annotations = { 'track:t-1': { own: { starred: false, rating: 'bad', note: '', updatedAt: new Date(Date.UTC(2026, 0, day + 1)).toISOString() }, others: [] } };
    react(5);
    fake.trackError = new Error('db down');
    await expect(learn()).rejects.toMatchObject({ code: 'TASTE_EVIDENCE_UNAVAILABLE' });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    fake.trackError = null;
    expect(await learn()).toMatchObject({ status: 'learned', newReactions: 6 });
    expect(fake.prompts.at(-1).prompt).toContain('slow synth song');
  });

  it('does not learn again what the user deleted, and tells the model so', async () => {
    react(5);
    fake.reply = () => [add()];
    await learn();
    await memory.deleteTasteEntry((await memory.getTasteMemory()).entries[0].id);
    react(5);
    fake.reply = () => [add(), add({ text: 'Long takes.' })];
    await learn();
    expect(await texts()).toEqual(['like: Long takes.']);
    expect(fake.prompts.at(-1).prompt).toMatch(/Removed by the person:\n```text\n- \[like, video\] A camera held low and close\./);
  });

  it('keeps the exact prompt of the last run on this machine and runs without tools or a fallback', async () => {
    react(5);
    await learn();
    const [sent] = fake.prompts;
    expect(sent).toMatchObject({ toolFree: true, allowFallback: false, source: 'taste-memory' });
    expect((await memory.getTasteMemory()).lastRun).toMatchObject({ sentPrompt: sent.prompt, trigger: 'schedule', status: 'learned' });
    // A run that sends nothing says so and leaves the prompt of the one that did.
    await learn();
    expect((await memory.getTasteMemory()).lastRun).toMatchObject({ sentPrompt: sent.prompt, status: 'too-few', newReactions: 0 });
    expect(await readFile(join(twinDir, 'taste-profile.json'), 'utf-8')).not.toContain('commission:run-1"');
  });

  describe('after the user erased listening history (#26116)', () => {
    const savedRun = async (id, source) => {
      await mkdir(join(runsDir, id), { recursive: true });
      await writeFile(join(runsDir, id, 'metadata.json'), JSON.stringify({ id, source }));
    };
    const hasRun = (id) => existsSync(join(runsDir, id));

    it('removes the saved learning runs and the last prompt, and keeps the result of the last run', async () => {
      react(5);
      await learn();
      await savedRun('taste-run', 'taste-memory');
      await savedRun('other-run', 'insights-narrative');
      await memory.forgetSentPrompts();
      const { lastRun } = await memory.getTasteMemory();
      expect(lastRun).toMatchObject({ status: 'learned', newReactions: 5 });
      expect(lastRun).not.toHaveProperty('sentPrompt');
      expect(await readFile(join(twinDir, 'taste-memory-run.json'), 'utf-8')).not.toContain('sentPrompt');
      expect([hasRun('taste-run'), hasRun('other-run')]).toEqual([false, true]);
    });

    it('keeps a run that was waiting for its model from saving its prompt', async () => {
      react(5);
      let answer;
      fake.reply = () => new Promise((resolve) => { answer = resolve; });
      const run = learn();
      await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
      await memory.forgetSentPrompts();
      await savedRun('late-run', 'taste-memory');
      answer([add()]);
      expect(await run).toMatchObject({ status: 'learned' });
      expect((await memory.getTasteMemory()).lastRun).not.toHaveProperty('sentPrompt');
      expect(hasRun('late-run')).toBe(false);
      // The next run reads what is left, so its prompt is kept again.
      react(5);
      fake.reply = () => [];
      await learn();
      expect((await memory.getTasteMemory()).lastRun).toHaveProperty('sentPrompt');
    });
  });

  it('refuses a provider that can act on its own, and frees the next click', async () => {
    react(5);
    fake.provider = { id: 'agent', name: 'Example agent', type: 'tui', enabled: true };
    await expect(memory.startLearning()).rejects.toMatchObject({ status: 422 });
    await expect(memory.startLearning()).rejects.toMatchObject({ status: 422 });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});

describe('another machine of the user', () => {
  it('adds its likes and dislikes to this machine\'s document, not only to the profile', async () => {
    const { applyDigitalTwinRemote } = await import('./digital-twin-sync.js');
    const mine = await memory.addTasteEntry({ kind: 'like', domain: 'image', text: 'Window light.' });
    const theirs = { ...mine, id: 'ffffffff-theirs', kind: 'dislike', text: 'Oversharpened skin.' };
    const remote = { updatedAt: mine.updatedAt, sections: {}, memory: { entries: [theirs], learnedAt: null, evidenceThrough: null } };
    await applyDigitalTwinRemote({ taste: remote });
    const document = await readFile(join(twinDir, 'AESTHETICS.md'), 'utf-8');
    expect(document).toContain('Window light.');
    expect(document).toContain('Oversharpened skin.');
    expect((await applyDigitalTwinRemote({ taste: remote })).applied).toBe(false);
  });
});

describe('a document from another machine', () => {
  it('gets this machine\'s newer lines, keeps its hand-written ones and loses the old', async () => {
    const { applyDigitalTwinRemote } = await import('./digital-twin-sync.js');
    const { loadMeta } = await import('./digital-twin-meta.js');
    const path = join(twinDir, 'AESTHETICS.md');
    const old = await memory.addTasteEntry({ kind: 'like', domain: 'image', text: 'Window light.' });
    const theirProfile = JSON.parse(await readFile(join(twinDir, 'taste-profile.json'), 'utf-8'));
    const theirDocument = `${await readFile(path, 'utf-8')}## My notes\n\nWritten over there.\n`;
    await memory.updateTasteEntry(old.id, { text: 'Low window light.' });

    const meta = structuredClone(await loadMeta());
    meta.documents.find(({ filename }) => filename === 'AESTHETICS.md').updatedAt = new Date(Date.now() + 60_000).toISOString();
    await applyDigitalTwinRemote({ taste: theirProfile, meta, documents: { 'AESTHETICS.md': theirDocument } });
    const document = await readFile(path, 'utf-8');
    expect(document).toContain('Written over there.');
    expect(document).toContain('- Images: Low window light.');
    expect(document).not.toContain('- Images: Window light.');
  });
});

describe('a question of the Persistent Mind', () => {
  const ask = (text) => memory.askTasteQuestion({ domain: 'image', text, why: 'It decides whether the next picture has people.' });
  const questions = async () => (await memory.getTasteMemory()).entries.filter(({ kind }) => kind === 'question');

  it('waits with the others, at most three at a time, and becomes a like without its reason', async () => {
    for (const text of ['People\nin frame?', 'Hard light?', 'Wide lenses?']) await ask(text);
    await expect(ask('Any grain?')).rejects.toMatchObject({ status: 409 });
    expect((await questions()).map(({ text }) => text).sort()).toEqual(['Hard light?', 'People in frame?', 'Wide lenses?']);

    const [question] = await questions();
    expect(question).toMatchObject({ source: 'learned', why: expect.any(String), askedAt: expect.any(String) });
    const answered = await memory.updateTasteEntry(question.id, { kind: 'like', text: 'Always, and small.' });
    expect(answered).toMatchObject({ kind: 'like', source: 'owner', askedAt: question.askedAt });
    expect(answered).not.toHaveProperty('why');
    await ask('Any grain?');
    expect(await questions()).toHaveLength(3);
  });

  it('is never asked again once the user sent it away', async () => {
    await ask('People in frame?');
    await memory.deleteTasteEntry((await questions())[0].id);
    await expect(ask('people in frame')).rejects.toMatchObject({ code: 'TASTE_QUESTION' });
    expect(await questions()).toEqual([]);
  });

  it('goes away after two weeks without an answer, makes room, and is not asked again', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-01-01T12:00:00.000Z') });
    try {
      for (const text of ['People in frame?', 'Hard light?', 'Wide lenses?']) await ask(text);
      vi.setSystemTime(Date.parse('2026-01-15T11:00:00.000Z'));
      expect(await questions()).toHaveLength(3);
      vi.setSystemTime(Date.parse('2026-01-15T13:00:00.000Z'));
      expect(await questions()).toEqual([]);
      await expect(ask('people in frame')).rejects.toMatchObject({ code: 'TASTE_QUESTION' });
      await ask('Any grain?');
      expect((await questions()).map(({ text }) => text)).toEqual(['Any grain?']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the user\'s own changes', () => {
  it('turns an answered question into a like or a dislike of the user', async () => {
    react(5);
    fake.reply = () => [add({ kind: 'question', text: 'Is grain welcome in video too?', answers: [{ kind: 'dislike', text: 'Grain in moving footage.' }] })];
    await learn();
    const [question] = (await memory.getTasteMemory()).entries;
    expect(question.answers).toEqual([{ kind: 'dislike', text: 'Grain in moving footage.' }]);
    await expect(memory.updateTasteEntry(question.id, { pinned: true })).rejects.toMatchObject({ status: 400 });
    const answered = await memory.updateTasteEntry(question.id, question.answers[0]);
    expect(answered).toMatchObject({ id: question.id, kind: 'dislike', source: 'owner', text: 'Grain in moving footage.' });
    expect(answered).not.toHaveProperty('answers');
  });

  it('gives the answer about an entry to that entry, and closes the question when the entry changes', async () => {
    const mine = await memory.addTasteEntry({ kind: 'like', domain: 'video', text: 'Long takes.' });
    const ask = async () => {
      react(5);
      fake.reply = (prompt) => [{ op: 'update', id: entryId(prompt, 'takes'), text: `Short takes ${day}.`, evidence: ['r1'], confidence: 3 }];
      await learn();
      return (await memory.getTasteMemory()).entries.find(({ kind }) => kind === 'question');
    };
    const question = await ask();
    expect(await memory.updateTasteEntry(question.id, question.answers[0])).toMatchObject({ id: mine.id, text: 'Short takes 5.' });
    expect(await texts()).toEqual(['like: Short takes 5.']);

    expect(await ask()).toMatchObject({ about: mine.id });
    await memory.deleteTasteEntry(mine.id);
    expect(await texts()).toEqual([]);
  });

  it('puts likes and dislikes first in AESTHETICS.md and leaves the rest of the document alone', async () => {
    await taste.submitAnswer('food', 'food-core-1', 'Smoky and sour');
    const path = join(twinDir, 'AESTHETICS.md');
    await writeFile(path, `${await readFile(path, 'utf-8')}## My own notes\n\nNever lens flares.\n`);
    const { id } = await memory.addTasteEntry({ kind: 'like', domain: 'any', text: 'Asymmetry.' });
    await memory.addTasteEntry({ kind: 'dislike', domain: 'music', text: 'Loud, flat masters.' });
    const document = await readFile(path, 'utf-8');
    expect(document).toMatch(/^# Aesthetic Preferences\n\n## What I like\n\n- Everything: Asymmetry\.\n\n## What I avoid\n\n- Music: Loud, flat masters\.\n\n## /);
    expect(document).toContain('Smoky and sour');
    expect(document).toContain('## My own notes\n\nNever lens flares.');
    await memory.deleteTasteEntry(id);
    expect(await readFile(path, 'utf-8')).not.toContain('What I like');
  });

  it('keeps lines the user added to the lists, and a section of theirs with the same heading', async () => {
    const path = join(twinDir, 'AESTHETICS.md');
    await taste.submitAnswer('food', 'food-core-1', 'Smoky');
    await writeFile(path, `${await readFile(path, 'utf-8')}## What I like\n\n- Rain on tin roofs\n\nSince I was small.\n`);
    const { id } = await memory.addTasteEntry({ kind: 'like', domain: 'image', text: 'Window light.' });
    let document = await readFile(path, 'utf-8');
    expect(document).toContain('## What I like\n\n- Rain on tin roofs\n\nSince I was small.');

    await writeFile(path, document.replace('- Images: Window light.\n', '- Images: Window light.\n- Images: No text in pictures.\n'));
    await memory.updateTasteEntry(id, { text: 'Low window light.' });
    document = await readFile(path, 'utf-8');
    expect(document).toMatch(/^# Aesthetic Preferences\n\n## What I like\n\n- Images: Low window light\.\n- Images: No text in pictures\.\n\n/);
    expect(document).not.toContain('- Images: Window light.');
    expect(document).toContain('## What I like\n\n- Rain on tin roofs\n\nSince I was small.');
  });

  it('replaces its title, lists and old summary in a document with CRLF line ends', async () => {
    const path = join(twinDir, 'AESTHETICS.md');
    await taste.submitAnswer('food', 'food-core-1', 'Smoky');
    const old = '# Aesthetic Preferences\n\n## Taste Profile Summary\n\nGenerated text.\n\n---\n\n## Detailed Responses\n\nSmoky.\n';
    await writeFile(path, old.replaceAll('\n', '\r\n'));
    const { id } = await memory.addTasteEntry({ kind: 'like', domain: 'image', text: 'Window light.' });
    const document = (await readFile(path, 'utf-8')).replace('- Images: Window light.\n', '- Images: Window light.\n- Rain on tin roofs\n');
    await writeFile(path, document.replace(/\r?\n/g, '\r\n'));
    await memory.updateTasteEntry(id, { text: 'Low window light.' });

    expect((await readFile(path, 'utf-8')).replaceAll('\r\n', '\n')).toBe(
      '# Aesthetic Preferences\n\n## What I like\n\n- Images: Low window light.\n- Rain on tin roofs\n\n## Detailed Responses\n\nSmoky.\n\n');
  });

  it('replaces the generated summary of an older version once the memory has an entry', async () => {
    const old = '# Aesthetic Preferences\n\n## Taste Profile Summary\n\n### Unified Taste Profile\n\nGenerated text.\n\n---\n\n## Detailed Responses\n\n### Food\n\n**Q: What?**\n\nSmoky.\n\n';
    await taste.submitAnswer('food', 'food-core-1', 'Smoky');
    await writeFile(join(twinDir, 'AESTHETICS.md'), old);
    await memory.addTasteEntry({ kind: 'like', domain: 'image', text: 'Window light.' });
    expect(await readFile(join(twinDir, 'AESTHETICS.md'), 'utf-8')).toBe(
      '# Aesthetic Preferences\n\n## What I like\n\n- Images: Window light.\n\n## Detailed Responses\n\n### Food\n\n**Q: What?**\n\nSmoky.\n\n');
  });
});
