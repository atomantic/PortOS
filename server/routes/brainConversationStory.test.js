// An imported conversation, from the ChatGPT export file to the Writers Room draft, on real
// stores in a temp data root. All text here is invented.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeerSync, mockTestIdentity } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('conversation-story-'),
}));
vi.mock('../services/instanceIdentity.js', () => mockTestIdentity());
vi.mock('../services/sharing/peerSync.js', async (importOriginal) => mockNoPeerSync(await importOriginal()));
vi.mock('../services/brain/threadLinks.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, linkThroughThread: vi.fn(actual.linkThroughThread) };
});

import * as brainStorage from '../services/brain/brainStorage.js';
import { importConversations, importedConversationText, parseExport, readArchivedConversation } from '../services/chatgptImport.js';
import { linkThroughThread } from '../services/brain/threadLinks.js';
import { deleteWork, listWorks } from '../services/writersRoom/local.js';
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
  messages.forEach(([role, ...parts], n) => {
    mapping[`${id}-${n}`] = {
      id: `${id}-${n}`,
      message: { id: `${id}-${n}`, author: { role }, create_time: 1_600_000_000 + n, content: { content_type: 'text', parts } },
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

// Pasted from Windows: the archive holds CR LF (and one lone CR), the draft plain line ends.
const ODD_LINES = 'The 👩‍👩‍👧 family of 灯台守\n\n```js\nconst  tide = "in";\n\tturn();\n```\n\nEnd.\nAfter.';

let story;
let question;
let lines;
const open = (memory, body) => request(app).post(`/api/brain/memories/${memory.id}/story`).send(body);
const threadsAbout = async (memory) => (await brainStorage.getThreadListRows())
  .filter((thread) => thread.refs.some((ref) => ref.kind === 'brain.memory' && ref.id === memory.id));

beforeAll(async () => {
  await importConversations(parseExport([
    SALT,
    conversation('kettle', 'Kettle question', [['user', 'How long does an egg need?'], ['assistant', prose('Egg', 80)]]),
    conversation('lines', 'Odd lines', [
      ['user', ODD_LINES.replaceAll('\n', '\r\n').replace('End.\r\n', 'End.\r')],
      ['assistant', '   '],
      ['user', { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-door' }, 'The door, drawn by hand.'],
    ]),
  ]));
  const memories = await brainStorage.getMemoryEntries();
  story = memories.find((memory) => memory.title === 'Story: The Salt Clock');
  question = memories.find((memory) => memory.title === 'Kettle question');
  lines = memories.find((memory) => memory.title === 'Odd lines');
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

  it('creates another work only on request, one for each request that is repeated, and a new one after every work is deleted', async () => {
    const another = await open(story, { messageIds: ['salt-3'], besides: [workId] });
    expect(another.status).toBe(201);
    expect((await getWorkWithBody(another.body.work.id)).body).toBe(PART_TWO);

    // The answer got lost and the user clicks again: the page still names only the first work.
    const repeated = await open(story, { messageIds: ['salt-3'], besides: [workId] });
    expect(repeated.status).toBe(200);
    expect(repeated.body.work.id).toBe(another.body.work.id);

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

  it('leaves no work behind when the link cannot be stored, so the next try does not make a second one', async () => {
    const works = async () => (await listWorks()).map((work) => work.id).sort();
    const before = await works();
    linkThroughThread.mockRejectedValueOnce(new Error('disk full'));
    expect((await open(lines, { messageIds: ['lines-0'] })).status).toBe(500);
    expect(await works()).toEqual(before);
  });

  it('keeps emoji, wide characters and code, and turns Windows line ends into plain ones', async () => {
    const res = await open(lines, { messageIds: ['lines-0', 'lines-2'] });
    expect(res.status).toBe(201);
    expect((await getWorkWithBody(res.body.work.id)).body).toBe(`${ODD_LINES}\n\n[image]\nThe door, drawn by hand.`);
  });

  it('refuses instead of storing a part: an unknown message, or no archive on this machine', async () => {
    const before = (await threadsAbout(story)).length;
    const besides = (await listWorks()).map((work) => work.id);
    expect((await open(story, { messageIds: ['salt-0', 'gone'], besides })).status).toBe(409);
    expect((await open(story, { messageIds: [], besides })).status).toBe(400);

    const { PATHS } = await import('../lib/fileUtils.js');
    await rm(join(PATHS.brain, 'imports', 'chatgpt', story.sourceRef));
    const missing = await open(story, { messageIds: ['salt-0'], besides });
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

  it('keeps what the user wrote into the shortened entry, before the whole conversation', async () => {
    const memory = await brainStorage.getById('memories', story.id);
    for (const content of [`My note on top.\n\n${memory.content}`, `${memory.content}\n\nMy note below.`]) {
      const { text, cut } = await importedConversationText({ ...memory, content });
      expect(cut).toBe(false);
      expect(text.startsWith(content)).toBe(true);
      expect(text.endsWith(PART_TWO)).toBe(true);
    }
  });

  it('leaves an edited entry alone when it is so old that only its text names the revision', async () => {
    const edited = await brainStorage.updateMemoryEntry(story.id, { sourceUpdatedAt: null, title: 'My title', content: `Mine.\n\n${story.content}` });
    expect(await importConversations(parseExport([SALT]))).toMatchObject({ updated: 0, unchanged: 1 });
    expect(await brainStorage.getById('memories', story.id)).toEqual(edited);
    await brainStorage.updateMemoryEntry(story.id, { sourceUpdatedAt: story.sourceUpdatedAt, title: story.title, content: story.content });
  });

  it('replaces an archive that is older than the memory, and does not call it the whole conversation', async () => {
    const { PATHS } = await import('../lib/fileUtils.js');
    const file = join(PATHS.brain, 'imports', 'chatgpt', story.sourceRef);
    const archive = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...archive, updateTime: '2020-01-01T00:00:00.000Z', messages: archive.messages.slice(0, 1) }));
    const memory = await brainStorage.getById('memories', story.id);
    expect((await importedConversationText(memory)).cut).toBe(true);

    await importConversations(parseExport([SALT]));
    expect((await readArchivedConversation(story.sourceRef)).messages).toHaveLength(4);
    expect((await importedConversationText(memory)).cut).toBe(false);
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
    expect(all.body.total).toBe(3);
    expect((await request(app).get('/api/brain/memories?yourWriting=true&search=kettle')).body.total).toBe(0);
  });
});

describe('a shortened entry saved with LF line endings', () => {
  it('returns the whole conversation once, not the preview followed by it', async () => {
    await importConversations(parseExport([
      conversation('crlf', 'Story: CRLF lines', [['user', 'Tell it.'], ['assistant', PART_ONE.replaceAll('\n', '\r\n')], ['user', 'Noted.']]),
    ]));
    const memory = (await brainStorage.getMemoryEntries()).find((entry) => entry.sourceRef === 'crlf.json');
    expect(memory.content).toContain('\r\n');
    const saved = { ...memory, content: memory.content.replace(/\r\n/g, '\n') };

    const { text, cut } = await importedConversationText(saved);
    expect(cut).toBe(false);
    expect(text.split('Part one 1:')).toHaveLength(2);
    expect(text.endsWith('Noted.')).toBe(true);
  });
});
