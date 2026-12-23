// An imported conversation, from the ChatGPT export file to the Writers Room draft, on real
// stores in a temp data root. All text here is invented.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rm } from 'fs/promises';
import { join } from 'path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeerSync, mockTestIdentity } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('conversation-story-'),
}));
vi.mock('../services/instanceIdentity.js', () => mockTestIdentity());
vi.mock('../services/sharing/peerSync.js', async (importOriginal) => mockNoPeerSync(await importOriginal()));

import * as brainStorage from '../services/brain/brainStorage.js';
import { importConversations, importedConversationText, parseExport, readArchivedConversation } from '../services/chatgptImport.js';
import { deleteWork } from '../services/writersRoom/local.js';
import { getWorkWithBody } from '../services/writersRoom/workManifest.js';
import crudRoutes from './brainCrud.js';

const app = express();
app.use(express.json());
app.use('/api/brain', crudRoutes);
app.use(errorMiddleware);

// Every paragraph is different, so a lost, repeated or moved one shows up.
const prose = (name, paragraphs) => Array.from({ length: paragraphs }, (_, n) =>
  `${name} ${n + 1}: the lamplighter counted ${n * 7} steps — “not one more,” she said, and the tide\tanswered  twice.`).join('\n\n');
const PART_ONE = `# The Salt Clock\n\n${prose('Part one', 300)}\n`;
const PART_TWO = `  ${prose('Part two', 200)}\n\n* * *\n\nThe end, for now.`;

const conversation = (id, title, messages) => {
  const mapping = { root: { id: 'root', message: null, parent: null, children: [`${id}-0`] } };
  messages.forEach(([role, text], n) => {
    mapping[`${id}-${n}`] = {
      id: `${id}-${n}`,
      message: { id: `${id}-${n}`, author: { role }, create_time: 1_600_000_000 + n, content: { content_type: 'text', parts: [text] } },
      parent: n ? `${id}-${n - 1}` : 'root',
      children: n < messages.length - 1 ? [`${id}-${n + 1}`] : [],
    };
  });
  return { id, title, create_time: 1_600_000_000, update_time: 1_600_000_100, mapping, current_node: `${id}-${messages.length - 1}` };
};

const SALT = conversation('salt', 'Story: The Salt Clock', [
  ['user', PART_ONE],
  ['assistant', 'A strong opening. Do you want notes?'],
  ['user', 'Not yet, here is the rest.'],
  ['user', PART_TWO],
]);

let story;
let question;
const open = (memory, body) => request(app).post(`/api/brain/memories/${memory.id}/story`).send(body);
const threadsAbout = async (memory) => (await brainStorage.getThreadListRows())
  .filter((thread) => thread.refs.some((ref) => ref.kind === 'brain.memory' && ref.id === memory.id));

beforeAll(async () => {
  await importConversations(parseExport([
    SALT,
    conversation('kettle', 'Kettle question', [['user', 'How long does an egg need?'], ['assistant', prose('Egg', 80)]]),
  ]));
  const memories = await brainStorage.getMemoryEntries();
  story = memories.find((memory) => memory.title === 'Story: The Salt Clock');
  question = memories.find((memory) => memory.title === 'Kettle question');
});
afterAll(cleanupTempDataRoots);

describe('POST /api/brain/memories/:id/story', () => {
  let workId;

  it('opens the chosen messages whole, in order, character for character', async () => {
    // The memory holds only a preview; this story is several times longer.
    expect(story.content.length).toBeLessThan(10_000);
    expect(PART_ONE.length + PART_TWO.length).toBeGreaterThan(50_000);

    // Chosen in the wrong order on purpose: the conversation decides.
    const res = await open(story, { messageIds: ['salt-3', 'salt-0'] });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ created: true, work: { title: 'The Salt Clock' } });
    workId = res.body.work.id;
    expect(res.body.openPath).toBe(`/writers-room/works/${workId}`);
    const { manifest, body } = await getWorkWithBody(workId);
    expect(body).toBe(`${PART_ONE}\n\n${PART_TWO}`);
    expect(manifest.kind).toBe('short-story');
    expect(manifest.drafts[0].wordCount).toBe(body.split(/\s+/).filter(Boolean).length);
  });

  it('links the conversation and the work, and returns that work the next time', async () => {
    const threads = await threadsAbout(story);
    expect(threads).toHaveLength(1);
    expect(threads[0].refs.map(({ kind, id }) => ({ kind, id }))).toEqual([{ kind: 'brain.memory', id: story.id }, { kind: 'work', id: workId }]);

    await brainStorage.updateThread(threads[0].id, { status: 'done' });
    const [first, second] = await Promise.all([open(story, { messageIds: ['salt-0'] }), open(story, { messageIds: ['salt-3'] })]);

    for (const res of [first, second]) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ created: false, work: { id: workId } });
    }
    expect((await getWorkWithBody(workId)).body).toBe(`${PART_ONE}\n\n${PART_TWO}`);
  });

  it('creates another work only on request, and a new one after every work is deleted', async () => {
    const another = await open(story, { messageIds: ['salt-3'], another: true });
    expect(another.status).toBe(201);
    expect((await getWorkWithBody(another.body.work.id)).body).toBe(PART_TWO);

    await deleteWork(workId);
    await deleteWork(another.body.work.id);
    const again = await open(story, { messageIds: ['salt-0'] });
    expect(again.status).toBe(201);
    expect([workId, another.body.work.id]).not.toContain(again.body.work.id);
  });

  it('does not make a work look like the story of another conversation on a shared thread', async () => {
    await brainStorage.createThread({ title: 'Both', status: 'open', refs: [
      { kind: 'brain.memory', id: question.id }, { kind: 'brain.memory', id: story.id },
    ] });
    const eggs = await open(question, { messageIds: ['kettle-1'] });
    expect(eggs.status).toBe(201);
    const storyAgain = await open(story, { messageIds: ['salt-0'] });
    expect(storyAgain.body.work.id).not.toBe(eggs.body.work.id);
  });

  it('refuses instead of storing a part: an unknown message, or no archive on this machine', async () => {
    const before = (await threadsAbout(story)).length;
    expect((await open(story, { messageIds: ['salt-0', 'gone'], another: true })).status).toBe(409);
    expect((await open(story, { messageIds: [], another: true })).status).toBe(400);

    const { PATHS } = await import('../lib/fileUtils.js');
    await rm(join(PATHS.brain, 'imports', 'chatgpt', story.sourceRef));
    const missing = await open(story, { messageIds: ['salt-0'], another: true });
    expect(missing.status).toBe(409);
    expect(missing.body.code).toBe('CONVERSATION_NOT_HERE');
    expect(await importedConversationText(story)).toEqual({ text: story.content, cut: true });
    expect((await threadsAbout(story)).length).toBe(before);
  });
});

describe('importing the same export again', () => {
  it('brings a missing archive back, and leaves the memory as it is', async () => {
    const memory = await brainStorage.getById('memories', story.id);
    const again = await importConversations(parseExport([SALT]));
    expect(again).toMatchObject({ imported: 0, updated: 0, unchanged: 1 });
    expect((await readArchivedConversation(story.sourceRef)).messages[0].text).toBe(PART_ONE);
    expect(await brainStorage.getById('memories', story.id)).toEqual(memory);

    const whole = await importedConversationText(memory);
    expect(whole.cut).toBe(false);
    expect(whole.text).toContain(PART_ONE);
    expect(whole.text.endsWith(PART_TWO)).toBe(true);
  });
});

describe('GET /api/brain/memories?yourWriting=true', () => {
  it('lists the conversations with a long message of the user, not those where only ChatGPT wrote much', async () => {

    const res = await request(app).get('/api/brain/memories?yourWriting=true&limit=25');

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      title: 'Story: The Salt Clock',
      longestMessageWords: PART_ONE.split(/\s+/).filter(Boolean).length,
    });

    const all = await request(app).get('/api/brain/memories?limit=25');
    expect(all.body.total).toBe(2);
    expect((await request(app).get('/api/brain/memories?yourWriting=true&search=kettle')).body.total).toBe(0);
  });
});
