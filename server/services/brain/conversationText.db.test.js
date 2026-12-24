/**
 * Full-text search of imported conversations: import → index → unified search and the Brain memory list,
 * against `portos_test`, with real archives in a temp data root.
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`, never the real `portos` DB.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFile, stat, utimes, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { request } from '../../lib/testHelper.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';

const state = vi.hoisted(() => ({ failIndex: false }));

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-conversation-text-') }));
vi.mock('../../lib/pgFileFacade.js', async (importOriginal) => ({ ...await importOriginal(), isFileBackend: () => false }));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('./conversationTextDb.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    replaceArchive: (...args) => (state.failIndex ? Promise.reject(new Error('index down')) : actual.replaceArchive(...args)),
    removeArchive: (...args) => (state.failIndex ? Promise.reject(new Error('index down')) : actual.removeArchive(...args)),
  };
});

const { importConversations, parseExport } = await import('../chatgptImport.js');
const { chatgptArchiveRoot } = await import('../chatgptArchive.js');
const { deleteMemoryEntry } = await import('./brain.js');
const { createMemoryEntry, listErasures } = await import('./brainStorage.js');
const { applyRemoteChanges } = await import('./brainSync.js');
const { eraseDeletedConversations, initConversationErasure } = await import('./conversationErasure.js');
const { fanOutSearch } = await import('../search.js');
const { fillConversationText, findConversationMatches } = await import('./conversationText.js');
const { default: brainCrudRoutes } = await import('../../routes/brainCrud.js');

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  else {
    await ensureSchema();
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('services/brain/conversationText.db.test', dbReady, skipReason);

// Unique per run: portos_test is shared, and cleanup touches only these names.
const RUN = `cvt${process.pid}x${Date.now().toString(36)}`;
const word = (name) => `${name}${RUN}`;
const archiveName = (id) => `${RUN}-${id}.json`;

const app = express();
app.use(express.json());
app.use('/api/brain', brainCrudRoutes);

function conversation(id, title, texts) {
  const mapping = {};
  texts.forEach((text, i) => {
    mapping[`n${i}`] = {
      id: `n${i}`,
      parent: i ? `n${i - 1}` : null,
      message: { id: `${id}-m${i}`, author: { role: i % 2 ? 'assistant' : 'user' }, content: { parts: [text] } },
    };
  });
  return {
    id: `${RUN}-${id}`, title, mapping, current_node: `n${texts.length - 1}`,
    create_time: 1_700_000_000, update_time: 1_700_000_100,
  };
}
const importAll = (...conversations) => importConversations(parseExport(conversations));

// Message 55 starts past character 50,000, far beyond the preview the memory entry keeps.
const LATE = 55;
const longTexts = (late) => Array.from({ length: 60 }, (_, i) => (
  `${'plain filler sentence about nothing. '.repeat(27)}${i === LATE ? late : ''}`
));

const rowsOf = async (id) => (await query(
  'SELECT chunk, file_stamp, title FROM conversation_text WHERE archive_name = $1 ORDER BY chunk',
  [archiveName(id)],
)).rows;
const brainHits = async (q) => (await fanOutSearch(q)).sources.find((source) => source.id === 'brain')?.results ?? [];
const listSearch = async (q) => (await request(app).get(`/api/brain/memories?search=${encodeURIComponent(q)}&limit=25`)).body;
const matchedNames = async (q) => [...(await findConversationMatches(q))?.names ?? []];
const archiveExists = (id) => stat(join(chatgptArchiveRoot(), archiveName(id))).then(() => true, () => false);
const deleteOnPeer = (id) => applyRemoteChanges([{
  op: 'delete', type: 'memories', id, record: { updatedAt: new Date(Date.now() + 60_000).toISOString() }, originInstanceId: 'peer-instance',
}]);
// A delete answers before its files are removed (conversationErasure.js). This waits for the removals.
const filesRemoved = () => eraseDeletedConversations();

afterAll(async () => {
  if (dbReady) {
    await query('DELETE FROM conversation_text WHERE archive_name LIKE $1', [`${RUN}-%`]).catch(() => {});
    await close();
  }
  cleanupTempDataRoots();
});

describe.skipIf(!runDb)('full-text search of imported conversations', () => {
  let imported;

  beforeAll(async () => {
    await initConversationErasure();
    imported = await importAll(
      conversation('long', 'A long walk', longTexts(`The keeper of the ${word('vellichor')} and/or the ${word('lantern')}.Then silence.`)),
      conversation('early', 'An early note', [`We met the ${word('heron')} at the start.`, 'It flew.']),
    );
  });

  const memoryId = (id) => imported.results.find((result) => result.id === `${RUN}-${id}`).memoryId;

  it('finds a word far beyond the preview and opens at its message', async () => {
    const archive = JSON.parse(await readFile(join(chatgptArchiveRoot(), archiveName('long')), 'utf8'));
    expect(archive.transcript.indexOf(word('vellichor'))).toBeGreaterThan(50_000);

    const [hit, ...rest] = await brainHits(word('vellichor').slice(0, -2));

    expect(rest).toEqual([]);
    expect(hit).toMatchObject({ id: memoryId('long'), type: 'memory-entry', title: 'A long walk' });
    expect(hit.url).toBe(`/brain/memory/memories/${memoryId('long')}?message=long-m${LATE}`);
    expect(hit.snippet).toContain(word('vellichor'));
  });

  it('finds words joined by punctuation, and only when every word is there', async () => {
    expect(await matchedNames(`${word('lantern')} then`)).toEqual([archiveName('long')]);
    expect(await matchedNames(`or ${word('lantern')}`)).toEqual([archiveName('long')]);
    expect(await matchedNames(`${word('heron')} ${word('lantern')}`)).toEqual([]);
  });

  it('lists a conversation that also matches by its preview once', async () => {
    const hits = await brainHits(word('heron'));

    expect(hits.map((hit) => hit.id)).toEqual([memoryId('early')]);
    expect(hits[0].url).toContain('?message=early-m0');
  });

  it('pages the same matches on the Brain memory list', async () => {
    const page = await listSearch(word('vellichor'));

    expect(page.total).toBe(1);
    expect(page.items).toEqual([expect.objectContaining({
      id: memoryId('long'),
      textMatch: expect.objectContaining({ messageId: `long-m${LATE}` }),
    })]);
    expect(page.items[0].content).not.toContain(word('vellichor'));
  });

  it('does not read a large conversation: the result keeps its preview and carries the words', async () => {
    // About 1.3 MB of archive; the word sits far beyond the preview.
    const [{ memoryId: id }] = (await importAll(conversation('big', 'A big talk', [
      'How it opened. ', 'plain filler sentence. '.repeat(30_000), `At last the ${word('gneiss')} café.`,
    ]))).results;
    const typed = `${word('gneiss')} & café`;

    const [hit] = await brainHits(typed);
    const page = await listSearch(typed);

    expect(hit.url).toBe(`/brain/memory/memories/${id}?find=${encodeURIComponent(typed)}`);
    expect(hit.snippet).toContain('Source: ChatGPT export');
    expect(page.items).toEqual([expect.objectContaining({ id, textMatch: { find: typed } })]);

    await deleteMemoryEntry(id);
    await filesRemoved();
  });

  it('does not take an archive of unknown size for a small one', async () => {
    await query("UPDATE conversation_text SET file_stamp = 'unknown' WHERE archive_name = $1", [archiveName('early')]);

    const [hit] = await brainHits(word('heron'));

    expect(hit.url).toBe(`/brain/memory/memories/${memoryId('early')}?find=${word('heron')}`);
    await query('DELETE FROM conversation_text WHERE archive_name = $1', [archiveName('early')]);
    await fillConversationText({ pauseMs: 0 });
  });

  it('answers any typed text without an error, and nothing under three characters', async () => {
    for (const q of [`'; DROP TABLE conversation_text; --`, `"quoted" & (this | !that):*`, '!!!...', '🎉🎉🎉', `\\'''`, '½½½']) {
      await expect(findConversationMatches(q), q).resolves.not.toThrow();
    }
    expect(await findConversationMatches('!!!')).toBeNull();
    expect(await findConversationMatches('he')).toBeNull();
    expect((await rowsOf('long')).length).toBe(1);
  });

  it('splits a conversation with very many words into rows and still matches across them', async () => {
    const many = Array.from({ length: 30_000 }, (_, i) => `${i.toString(36)}w${RUN}`);
    await importAll(conversation('huge', 'Every word once', [many.slice(0, 15_000).join(' '), `${many.slice(15_000).join(' ')}\u0000`]));

    expect((await rowsOf('huge')).length).toBeGreaterThan(1);
    expect(await matchedNames(`${many[0]} ${many.at(-1)}`)).toEqual([archiveName('huge')]);
  });

  it('keeps an import successful when the index cannot be written, and fills it later', async () => {
    state.failIndex = true;
    const result = await importAll(conversation('late', 'Indexed later', [`A ${word('quince')} appears.`]));
    state.failIndex = false;
    expect(result).toMatchObject({ ok: true, imported: 1 });
    expect(await rowsOf('late')).toEqual([]);

    await fillConversationText({ pauseMs: 0 });

    expect(await matchedNames(word('quince'))).toEqual([archiveName('late')]);
  });

  it('does not read an unchanged archive again, a damaged one included', async () => {
    const path = join(chatgptArchiveRoot(), archiveName('early'));
    const broken = join(chatgptArchiveRoot(), archiveName('broken'));
    await writeFile(broken, '{ not json');
    await fillConversationText({ pauseMs: 0 });
    const damagedRows = await rowsOf('broken');
    expect(damagedRows).toHaveLength(1);

    // A whole-second time can be set again exactly. Same size and time with other bytes: a read would drop the word.
    const at = new Date(1_700_000_000_000);
    await utimes(path, at, at);
    await fillConversationText({ pauseMs: 0 });
    const { size } = await stat(path);
    await writeFile(path, ' '.repeat(size));
    await utimes(path, at, at);
    await fillConversationText({ pauseMs: 0 });

    expect(await matchedNames(word('heron'))).toEqual([archiveName('early')]);
    expect(await rowsOf('broken')).toEqual(damagedRows);
  });

  it('removes the rows when the delete arrives from another machine', async () => {
    const [{ memoryId: id }] = (await importAll(conversation('synced', 'Deleted elsewhere', [`A ${word('marmot')} sleeps.`]))).results;
    expect(await matchedNames(word('marmot'))).toEqual([archiveName('synced')]);

    await deleteOnPeer(id);
    await filesRemoved();

    expect(await rowsOf('synced')).toEqual([]);
    expect(await archiveExists('synced')).toBe(false);
  });

  it('keeps the rows of an archive that another memory still names, until that one goes too', async () => {
    const [{ memoryId: first }] = (await importAll(conversation('twice', 'Imported twice', [`An ${word('ibex')} climbs.`]))).results;
    const second = await createMemoryEntry({ title: 'Imported twice', content: 'x', source: 'chatgpt-import', sourceRef: archiveName('twice') });

    await deleteMemoryEntry(first);
    await filesRemoved();

    expect(await archiveExists('twice')).toBe(true);
    expect(await matchedNames(word('ibex'))).toEqual([archiveName('twice')]);
    expect((await brainHits(word('ibex'))).map((hit) => hit.id)).toEqual([second.id]);

    await deleteOnPeer(second.id);
    await filesRemoved();
    expect(await rowsOf('twice')).toEqual([]);
    expect(await archiveExists('twice')).toBe(false);
  });

  it('deletes a conversation when the index cannot be written, and the fill drops its rows', async () => {
    const [{ memoryId: id }] = (await importAll(conversation('stuck', 'Stuck rows', [`A ${word('osprey')} dives.`]))).results;

    state.failIndex = true;
    await expect(deleteMemoryEntry(id)).resolves.toBe(true);
    await filesRemoved();
    state.failIndex = false;
    expect(await archiveExists('stuck')).toBe(false);
    expect((await rowsOf('stuck')).length).toBe(1);
    // The failure left nothing for the deletion to do again.
    expect(await listErasures()).toEqual([]);

    await fillConversationText({ pauseMs: 0 });
    expect(await rowsOf('stuck')).toEqual([]);
  });

  it('removes the rows of a deleted conversation and of an archive that is gone', async () => {
    await deleteMemoryEntry(memoryId('long'));
    await filesRemoved();

    expect(await rowsOf('long')).toEqual([]);
    expect(await brainHits(word('vellichor'))).toEqual([]);

    await rm(join(chatgptArchiveRoot(), archiveName('late')));
    await fillConversationText({ pauseMs: 0 });

    expect(await rowsOf('late')).toEqual([]);
  });
});
