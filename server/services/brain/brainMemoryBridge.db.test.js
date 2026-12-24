/**
 * Postgres-backed proof that a start takes the Google Calendar and Gmail lines out of the memory copies of old Daily
 * Log days (#26186), and the Activity Digest out of their history (#26184).
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`.
 * Placeholder data; the Daily Log is in a temp data root. The days are in a year no other suite writes to.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.stubEnv('MEMORY_BACKEND', 'postgres');
vi.mock('../../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('brain-bridge-db-') }));
vi.mock('../memory/memoryEmbeddings.js', () => ({
  generateMemoryEmbedding: vi.fn(async () => null),
  getActiveEmbeddingModel: vi.fn(async () => 'nomic-embed-text'),
}));
afterAll(cleanupTempDataRoots);

import { DIGEST_MARKERS, joinDigestParts } from '../../lib/brain/activityDigestSection.js';
import { replaceMarkedSection } from '../../lib/markedSection.js';
import { DEFAULT_MEMORY_CONFIG } from '../memory/memoryConfig.js';
import { archiveMemory, createMemory, getMemoryVersions, purgeMemory, updateMemory, upsertBrainMemory } from '../memory/memoryDB.js';
import { generateMemoryEmbedding } from '../memory/memoryEmbeddings.js';
import { repointBrainMemoryScraps } from '../catalogDB/scraps.js';
import { adoptBrainMemories, bridgeKey, brainRecordToMemory, refreshDailyLogMemories } from './brainMemoryBridge.js';
import * as journal from './brainJournal.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('services/brain/brainMemoryBridge.db.test', dbReady, skipReason);

const DAYS = "bridge_key LIKE 'journals:2017-05-%'";
const removeRows = async () => {
  await query(`DELETE FROM memories WHERE id IN (SELECT memory_id FROM brain_memory_links WHERE ${DAYS})`);
  await query(`DELETE FROM brain_memory_links WHERE ${DAYS}`);
};
afterAll(async () => {
  if (!dbReady) return;
  await removeRows().catch(() => {});
  await close();
});

const vector = Array.from({ length: DEFAULT_MEMORY_CONFIG.embeddingDimension }, (_, i) => (i === 7 ? 1 : 0));
const oldDigest = '## Activity Digest\n- Example clinic visit\n- Example design review';
const newDigest = joinDigestParts({ forModels: '- Example design review', google: '- Example clinic visit' });
const withDigest = (digest) => replaceMarkedSection('My own note', digest, DIGEST_MARKERS);
const summaryOf = (content) => (content.length > 200 ? `${content.slice(0, 197)}...` : content);

/** Store a day, and its memory copy as the bridge wrote it before #26115: the whole entry. */
async function oldCopy(day, entryText, copiedText = entryText) {
  await journal.setJournalContent(day, entryText);
  const content = `Daily Log — ${day}\n${copiedText}`;
  const data = { ...brainRecordToMemory('journals', { id: day, date: day, content: '' }), content, summary: summaryOf(content) };
  return (await upsertBrainMemory(bridgeKey('journals', day), data, vector)).id;
}
// `xmin` changes with every write of the row, also one that changes no value.
const row = async (id) => (await query(
  'SELECT xmin::text, content, summary, status, embedding::text AS embedding FROM memories WHERE id = $1', [id],
)).rows[0];

describe.skipIf(!runDb)('refreshDailyLogMemories (#26186)', () => {
  it('leaves only what a model may read in old copies, keeps the vector, and writes nothing the next time', async () => {
    await removeRows();
    const ids = {
      googleOnly: await oldCopy('2017-05-01', withDigest(oldDigest)),
      redrafted: await oldCopy('2017-05-02', withDigest(newDigest), withDigest(oldDigest)),
      plain: await oldCopy('2017-05-03', 'My own note, edited since', 'My own note'),
      entryGone: await oldCopy('2017-05-04', withDigest(oldDigest)),
      archived: await oldCopy('2017-05-05', withDigest(oldDigest)),
    };
    await journal.deleteJournal('2017-05-04');
    await archiveMemory(ids.archived, {});
    const rows = async () => Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => [name, await row(id)])));
    const before = await rows();

    await refreshDailyLogMemories();

    const after = await rows();
    expect(after.googleOnly.content).toBe('Daily Log — 2017-05-01\nMy own note');
    expect(after.googleOnly.summary).toBe(after.googleOnly.content);
    expect(after.redrafted.content).toContain('My own note');
    expect(after.redrafted.content).toContain('- Example design review');
    expect(JSON.stringify(after.redrafted)).not.toContain('Example clinic visit');
    expect(after.plain).toEqual(before.plain);
    expect(after.entryGone).toEqual(before.entryGone);
    expect(after.archived).toMatchObject({ content: 'Daily Log — 2017-05-05\nMy own note', status: 'archived' });
    for (const name of Object.keys(ids)) expect(after[name].embedding).toBe(before[name].embedding);
    expect(generateMemoryEmbedding).not.toHaveBeenCalled();

    await refreshDailyLogMemories();
    expect(await rows()).toEqual(after);
  });
});

describe.skipIf(!runDb)('the history of a Daily Log memory (#26184)', () => {
  const versions = async (id) => (await query(
    'SELECT xmin::text, version, content, summary FROM memory_versions WHERE memory_id = $1 ORDER BY version', [id])).rows;
  // A version as it was saved before the fix, when nothing took the digest out.
  const oldVersion = (id, version, content, summary) => query(
    `INSERT INTO memory_versions (memory_id, version, content, summary, type) VALUES ($1, $2, $3, $4, 'observation')`,
    [id, version, content, summary]);

  it('keeps every version with the text of the user, and removes the digest at the next start', async () => {
    await removeRows();
    const day = '2017-05-11';
    const longNote = `Daily Log — ${day}\n${'My own long note. '.repeat(20).trim()}`;
    const quoted = `${longNote}\n\n${DIGEST_MARKERS.start}\n${oldDigest}\n${DIGEST_MARKERS.end}\n\nA later note`;
    const short = `Daily Log — ${day}\n${withDigest(oldDigest)}`;
    const mirror = await oldCopy(day, 'My own note');
    await oldVersion(mirror, 101, short, summaryOf(short));
    await oldVersion(mirror, 102, quoted, summaryOf(quoted));
    await oldVersion(mirror, 103, short, 'A visit to the example clinic');
    await oldVersion(mirror, 104, 'My own note about nothing', 'My own summary');
    const gone = await oldCopy('2017-05-12', 'My own note');
    await oldVersion(gone, 101, short, summaryOf(short));
    await journal.deleteJournal('2017-05-12');
    const ordinary = await createMemory({ type: 'fact', content: short });
    await updateMemory(ordinary.id, { content: 'Second text' });
    await updateMemory(ordinary.id, { content: 'Third text' });
    const ordinaryBefore = await versions(ordinary.id);
    const before = await row(mirror);

    await refreshDailyLogMemories();

    const cleaned = await versions(mirror);
    expect(cleaned.map(({ version, content, summary }) => [version, content, summary])).toEqual([
      [101, `Daily Log — ${day}\nMy own note`, `Daily Log — ${day}\nMy own note`],
      [102, `${longNote}\n\nA later note`, summaryOf(longNote)],
      [103, `Daily Log — ${day}\nMy own note`, ''],
      [104, 'My own note about nothing', 'My own summary'],
    ]);
    expect((await versions(gone)).map((version) => version.content)).toEqual([`Daily Log — ${day}\nMy own note`]);
    expect(await row(mirror)).toEqual(before);
    expect(await versions(ordinary.id)).toEqual(ordinaryBefore);
    expect(await getMemoryVersions(ordinary.id)).toHaveLength(2);

    await refreshDailyLogMemories();
    expect(await versions(mirror)).toEqual(cleaned);
    await purgeMemory(ordinary.id);
  });
});

describe.skipIf(!runDb)('the memory copies of two records that became one', () => {
  const ids = ['adopt-test-old', 'adopt-test-kept', 'adopt-test-lone', 'adopt-test-survivor'];
  const keys = ids.map((id) => bridgeKey('memories', id));
  const [person, other, scrap] = ['00000000-0000-4000-8000-000000026541', '00000000-0000-4000-8000-000000026542', 'scr-adopt-test-26541'];
  const clean = async () => {
    await query('DELETE FROM memories WHERE id IN (SELECT memory_id FROM brain_memory_links WHERE bridge_key = ANY($1))', [keys]);
    await query('DELETE FROM brain_memory_links WHERE bridge_key = ANY($1)', [keys]);
    await query('DELETE FROM tribe_people WHERE id = ANY($1)', [[person, other]]);
    await query('DELETE FROM catalog_scraps WHERE id = $1', [scrap]);
  };
  afterAll(async () => { await clean(); });

  it('moves tribe links, memory links and scraps to the survivor, and can run again', async () => {
    await clean();
    const copy = (key, content) => upsertBrainMemory(key, brainRecordToMemory('memories', { title: 'Example', content }), vector);
    const old = await copy(keys[0], 'Old copy');
    const kept = await copy(keys[1], 'Kept copy');
    const lone = await copy(keys[2], 'Lone copy');
    await query("INSERT INTO tribe_people (id, name) VALUES ($1, 'Example A'), ($2, 'Example B')", [person, other]);
    const link = (who, memory, note) => query('INSERT INTO tribe_memory_links (person_id, memory_id, note) VALUES ($1, $2, $3)', [who, memory, note]);
    await link(person, old.id, 'from the old copy');
    await link(person, kept.id, 'from the kept copy');
    await link(other, lone.id, 'only here');
    await query("INSERT INTO memory_links (source_id, target_id) VALUES ($1, $2)", [old.id, lone.id]);
    await query("INSERT INTO catalog_scraps (id, raw_text, metadata) VALUES ($1, 'text', $2)",
      [scrap, { brainType: 'memories', brainId: ids[0] }]);
    const aliases = new Map([[ids[0], ids[1]], [ids[2], ids[3]]]);

    for (let round = 0; round < 2; round += 1) {
      await adoptBrainMemories(aliases);
      await repointBrainMemoryScraps(aliases);
    }

    const links = async (memory) => (await query('SELECT note FROM tribe_memory_links WHERE memory_id = $1 ORDER BY note', [memory])).rows.map((r) => r.note);
    expect(await links(kept.id)).toEqual(['from the kept copy\nfrom the old copy']);
    expect((await query('SELECT target_id FROM memory_links WHERE source_id = $1', [kept.id])).rows).toEqual([{ target_id: lone.id }]);
    expect((await query('SELECT 1 FROM memories WHERE id = $1', [old.id])).rows).toEqual([]);
    // A survivor without a copy of its own takes the old one over, with its links.
    const rows = (await query('SELECT bridge_key, memory_id FROM brain_memory_links WHERE bridge_key = ANY($1) ORDER BY bridge_key', [keys])).rows;
    expect(rows.filter((r) => r.bridge_key !== keys[0])).toEqual([
      { bridge_key: keys[1], memory_id: kept.id },
      { bridge_key: keys[3], memory_id: lone.id },
    ]);
    expect(await links(lone.id)).toEqual(['only here']);
    expect((await query("SELECT metadata->>'brainId' AS id FROM catalog_scraps WHERE id = $1", [scrap])).rows).toEqual([{ id: ids[1] }]);
  });
});
