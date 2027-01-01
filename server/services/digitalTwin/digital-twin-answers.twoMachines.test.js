/**
 * Enrich answers given on two machines between syncs (#28237): the document is one text that the newer
 * side wins, so each answer is carried over by the record of its block. Runs the real services on two
 * data folders; the folder of the machine in use sits at the one path the modules captured at load.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-dt-two-machines-');
const twinDir = join(tempRoot, 'digital-twin');
const state = vi.hoisted(() => ({ failMetaWrite: false, reply: null }));

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  const atomicWrite = async (path, ...rest) => {
    if (state.failMetaWrite && basename(String(path)) === 'meta.json') throw new Error('injected meta failure');
    return actual.atomicWrite(path, ...rest);
  };
  return makePathsProxy(actual, { dataRoot: tempRoot, overrides: { atomicWrite } });
});
vi.mock('../provider/providers.js', () => ({ getActiveProvider: async () => (state.reply ? { enabled: true } : null), getProviderById: async () => null }));
vi.mock('../promptService.js', () => ({ buildPrompt: async () => 'example prompt' }));
vi.mock('./digital-twin-helpers.js', async (original) => ({ ...(await original()), callProviderAI: async () => ({ text: state.reply }) }));

const { processEnrichmentAnswer, generateEnrichmentQuestion } = await import('./digital-twin-enrichment.js');
const { updateDocument, deleteDocument } = await import('./digital-twin-documents.js');
const { DEFAULT_META, cache, loadMeta, saveMeta } = await import('./digital-twin-meta.js');
const { applyDigitalTwinRemote, getDigitalTwinSnapshot } = await import('./digital-twin-sync.js');
const { ENRICHMENT_CATEGORIES, SCALE_QUESTIONS } = await import('./digital-twin-constants.js');
const { documentContentStamp } = await import('../../lib/digitalTwin/syncMerge.js');

const CATEGORY = 'values';
const FILENAME = ENRICHMENT_CATEGORIES[CATEGORY].targetDoc;
const { questions } = ENRICHMENT_CATEGORIES[CATEGORY];
const docPath = join(twinDir, FILENAME);

let active;
/** Put the data folder of one machine in place. */
function on(machine) {
  if (machine === active) return;
  if (active) renameSync(twinDir, join(tempRoot, active));
  const own = join(tempRoot, machine);
  if (existsSync(own)) renameSync(own, twinDir);
  else {
    mkdirSync(twinDir);
    writeFileSync(join(twinDir, 'meta.json'), JSON.stringify(DEFAULT_META));
  }
  active = machine;
  cache.meta.data = null;
}

const at = (minute) => vi.setSystemTime(new Date(Date.UTC(2026, 0, 5, 9, minute)));
const answer = async (machine, question, text) => {
  on(machine);
  await processEnrichmentAnswer({ category: CATEGORY, question, answer: text });
};
const text = (machine) => { on(machine); return readFileSync(docPath, 'utf-8'); };
const snapshot = (machine) => { on(machine); return getDigitalTwinSnapshot().then((taken) => structuredClone(taken)); };
/** `machine` applies what its peer sends. */
const pull = async (machine, peer) => {
  const { data } = typeof peer === 'string' ? await snapshot(peer) : peer;
  on(machine);
  return applyDigitalTwinRemote(data);
};
const entry = async (machine) => { on(machine); return (await loadMeta()).documents.find((doc) => doc.filename === FILENAME); };
const edit = async (machine, change) => {
  const { id } = await entry(machine);
  await updateDocument(id, { content: change(text(machine)) });
};
const count = (content, part) => content.split(part).length - 1;

/** Both machines hold the same text and stamp, and another round reports nothing. */
async function expectSameText(first = 'laptop', second = 'desktop') {
  expect(text(second)).toBe(text(first));
  expect(documentContentStamp(await entry(second))).toBe(documentContentStamp(await entry(first)));
  expect(await pull(first, second)).toEqual({ applied: false, count: 0 });
  expect(await pull(second, first)).toEqual({ applied: false, count: 0 });
}

/** The same, and the two snapshots agree on everything else too. */
async function expectSettled(first = 'laptop', second = 'desktop') {
  await expectSameText(first, second);
  const [one, two] = [await snapshot(first), await snapshot(second)];
  expect(two.data).toEqual(one.data);
  expect(two.checksum).toBe(one.checksum);
}

beforeEach(async () => {
  state.failMetaWrite = false;
  state.reply = null;
  active = undefined;
  for (const name of ['digital-twin', 'laptop', 'desktop', 'tablet']) rmSync(join(tempRoot, name), { recursive: true, force: true });
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  await answer('laptop', questions[0], 'Example zero');
  // An edit writes `version` on its own machine only, so both start with one.
  await edit('laptop', (content) => content);
  await pull('desktop', 'laptop');
  await pull('laptop', 'desktop');
});
afterAll(() => {
  vi.useRealTimers();
  rmSync(tempRoot, { recursive: true, force: true });
});

/** The laptop answers twice offline, then the desktop answers once. */
async function answerApart() {
  at(1);
  await answer('laptop', questions[1], 'Example one\n\n### A heading in the answer\n\nMore of one');
  at(2);
  await answer('laptop', questions[2], 'Example two');
  at(3);
  await answer('desktop', 'A generated question?', 'Example three');
}
const ALL = ['Example zero', 'Example one\n\n### A heading in the answer\n\nMore of one', 'Example two', 'Example three'];

describe('answers given on two machines between syncs', () => {
  it.each([['laptop', 'desktop'], ['desktop', 'laptop']])('keeps all four when the %s syncs first', async (first, second) => {
    await answerApart();
    await pull(first, second);
    await pull(second, first);

    for (const part of ALL) expect(count(text('laptop'), part)).toBe(1);
    await expectSettled();
    expect(await generateEnrichmentQuestion(CATEGORY, undefined, undefined, [], { structuredOnly: true }))
      .not.toMatchObject({ question: questions[1] });
  });

  it('reaches the same text when both apply what the other sent at the same time', async () => {
    await answerApart();
    const [laptop, desktop] = [await snapshot('laptop'), await snapshot('desktop')];
    await pull('laptop', desktop);
    await pull('desktop', laptop);

    for (const part of ALL) expect(count(text('desktop'), part)).toBe(1);
    await expectSettled();
  });

  it('keeps the answers of both when they have the same time', async () => {
    at(1);
    await answer('laptop', questions[1], 'Example one');
    await answer('desktop', questions[2], 'Example two');
    const [laptop, desktop] = [await snapshot('laptop'), await snapshot('desktop')];
    await pull('laptop', desktop);
    await pull('desktop', laptop);

    for (const part of ['Example zero', 'Example one', 'Example two']) expect(count(text('laptop'), part)).toBe(1);
    await expectSettled();
  });

  it('settles three machines that merge in turn', async () => {
    await pull('tablet', 'laptop');
    await answerApart();
    at(1);
    await answer('tablet', questions[1], 'Example from the tablet');
    await pull('tablet', 'desktop');
    await pull('laptop', 'desktop');
    for (const [machine, peer] of [['laptop', 'tablet'], ['tablet', 'laptop'], ['desktop', 'laptop']]) await pull(machine, peer);

    for (const part of [...ALL, 'Example from the tablet']) expect(count(text('desktop'), part)).toBe(1);
    expect(text('tablet')).toBe(text('desktop'));
    await expectSettled('tablet', 'desktop');
    await expectSettled();
  });

  it('keeps rating answers', async () => {
    const [first, second] = SCALE_QUESTIONS.filter((question) => question.category === CATEGORY);
    const rate = (machine, { id, text: question }, scaleValue) => {
      on(machine);
      return processEnrichmentAnswer({ category: CATEGORY, questionType: 'scale', question, scaleQuestionId: id, scaleValue });
    };
    at(1);
    await rate('laptop', first, 4);
    at(2);
    await rate('desktop', second, 2);
    await pull('laptop', 'desktop');
    await pull('desktop', 'laptop');

    expect(text('laptop')).toContain(`### ${first.text}\n\nResponse: Agree (4/5)`);
    expect(text('laptop')).toContain(`### ${second.text}\n\nResponse: Disagree (2/5)`);
    await expectSettled();
  });

  it('keeps an answer the provider rewrote, without the question in it', async () => {
    at(1);
    state.reply = '- An example rewritten by a model\n- With a second line\n';
    await answer('laptop', questions[1], 'Example one');
    state.reply = null;
    await answer('laptop', questions[2], 'Example two');
    at(2);
    await answer('desktop', 'A generated question?', 'Example three');
    await pull('laptop', 'desktop');
    await pull('desktop', 'laptop');

    expect(text('desktop')).toContain('\n\n- An example rewritten by a model\n- With a second line\n\n');
    expect(text('desktop')).toContain('Example two');
    await expectSettled();
  });

  it('keeps an answer beside a later edit by hand on a machine that recorded none', async () => {
    on('desktop');
    const meta = structuredClone(await loadMeta());
    delete meta.enrichment.answerBlocks;
    await saveMeta(meta);
    at(1);
    await answer('laptop', questions[1], 'Example one');
    at(2);
    await edit('desktop', (content) => `${content}A line by hand\r\n`);
    await pull('laptop', 'desktop');
    await pull('desktop', 'laptop');

    expect(text('laptop')).toContain('Example one');
    expect(text('laptop')).toContain('A line by hand');
    await expectSettled();
  });
});

describe('an answer taken out of the document', () => {
  it.each([['deleted', ''], ['edited', 'A corrected answer']])('stays %s', async (_, replacement) => {
    at(1);
    await answer('desktop', questions[1], 'Example one');
    at(2);
    await edit('laptop', (content) => content.replace('Example zero', replacement));
    await pull('laptop', 'desktop');
    await pull('desktop', 'laptop');

    for (const machine of ['laptop', 'desktop']) {
      expect(text(machine)).not.toContain('Example zero');
      expect(text(machine)).toContain(replacement);
      expect(text(machine)).toContain('Example one');
    }
    await expectSettled();
  });

  it('comes back when the same answer is given again later', async () => {
    at(1);
    await edit('laptop', (content) => content.slice(0, content.indexOf('### ')));
    await pull('desktop', 'laptop');
    at(2);
    await answer('desktop', questions[0], 'Example zero');
    at(3);
    await edit('laptop', (content) => `${content}A line by hand\n`);
    await pull('laptop', 'desktop');
    await pull('desktop', 'laptop');

    expect(count(text('laptop'), 'Example zero')).toBe(1);
    await expectSettled();
  });

  it('stays away with the rest of a deleted document that an answer creates again', async () => {
    at(1);
    await deleteDocument((await entry('laptop')).id);
    at(2);
    await answer('laptop', questions[1], 'Example one');
    at(3);
    await pull('desktop', 'laptop');
    await pull('laptop', 'desktop');

    expect(text('desktop')).toContain('Example one');
    expect(text('desktop')).not.toContain('Example zero');
    // A document that is made again has a new id on that machine alone, so the checksums differ.
    await expectSameText();
  });
});

describe('a sync that could not finish', () => {
  it.each(['laptop', 'desktop'])('keeps every answer when the %s stopped between the document and meta.json', async (machine) => {
    const peer = machine === 'laptop' ? 'desktop' : 'laptop';
    await answerApart();
    on(machine);
    const metaPath = join(twinDir, 'meta.json');
    const before = readFileSync(metaPath, 'utf-8');
    await pull(machine, peer);
    writeFileSync(metaPath, before);
    cache.meta.data = null;

    await pull(machine, peer);
    await pull(peer, machine);
    for (const part of ALL) expect(count(text(peer), part)).toBe(1);
    await expectSettled();
  });

  it('puts the text back when meta.json cannot be saved', async () => {
    await answerApart();
    const before = text('desktop');
    state.failMetaWrite = true;
    await expect(pull('desktop', 'laptop')).rejects.toThrow('injected meta failure');
    expect(text('desktop')).toBe(before);
  });

  it('does not take an answer for deleted when its document was not in the snapshot', async () => {
    at(1);
    await answer('laptop', questions[1], 'Example one');
    at(2);
    await answer('desktop', questions[2], 'Example two');
    const partial = await snapshot('laptop');
    delete partial.data.documents[FILENAME];
    await pull('desktop', partial);

    await pull('laptop', 'desktop');
    await pull('desktop', 'laptop');
    for (const part of ['Example one', 'Example two']) expect(text('desktop')).toContain(part);
    await expectSettled();
  });
});

describe('without recorded blocks', () => {
  it('takes the newer text of a peer from before the record, and keeps its own newer text', async () => {
    await answerApart();
    const older = await snapshot('desktop');
    delete older.data.meta.enrichment.answerBlocks;
    await pull('laptop', older);
    expect(text('laptop')).toBe(older.data.documents[FILENAME]);

    at(4);
    await answer('laptop', questions[1], 'Example four');
    const own = text('laptop');
    await pull('laptop', older);
    expect(text('laptop')).toBe(own);
  });

  it('gives both machines the newer text of a document that holds no recorded answers', async () => {
    at(1);
    on('laptop');
    const meta = structuredClone(await loadMeta());
    delete meta.enrichment.answerBlocks;
    await saveMeta(meta);
    await edit('laptop', () => '# Older\n');
    at(2);
    await edit('desktop', () => '# Newer\n');
    await pull('laptop', 'desktop');
    await pull('desktop', 'laptop');
    expect(text('laptop')).toBe('# Newer\n');
    expect(text('desktop')).toBe('# Newer\n');
  });
});
