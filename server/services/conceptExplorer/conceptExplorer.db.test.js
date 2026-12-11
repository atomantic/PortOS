import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import pg from 'pg';
import { mediaDdl } from '../../lib/db/schema/media.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { getExploreTree, listExploreBoard } from './conceptExplorer.js';

const state = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../lib/db.js', () => ({ query: (...args) => state.query(...args) }));

let client;
let available = false;
beforeAll(async () => {
  if (process.env.PGDATABASE !== 'portos_test') {
    requireDbOrSkip('concept explorer lineage', false, 'requires portos_test');
    return;
  }
  client = new pg.Client({ database: 'portos_test', host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER || 'portos',
    password: process.env.PGPASSWORD || 'portos', options: '', connectionTimeoutMillis: 2000 });
  await client.connect();
  // A session-private table shadows the index: no live rows are read or written.
  const ddl = mediaDdl.filter(sql => /(?:TABLE IF NOT EXISTS media_assets|INDEX IF NOT EXISTS idx_media_assets_)/.test(sql));
  for (const sql of ddl) await client.query(sql.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE'));
  let tail = Promise.resolve();
  state.query.mockImplementation((...args) => {
    const result = tail.then(() => client.query(...args));
    tail = result.catch(() => {});
    return result;
  });
  const at = minute => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const image = (filename, minute, explore, extra = {}) => ({ filename, createdAt: at(minute), width: 1024, height: 576, ...(explore ? { explore } : {}), ...extra });
  const images = [
    image('root.png', 0, { kind: 'place', parent: null, idea: 'A flooded arcade.' }),
    image('a.png', 1, { kind: 'place', parent: 'root.png', variation: 'Neon still lit.' }),
    image('b.png', 2, { kind: 'place', parent: 'root.png', variation: 'Overgrown.' }),
    image('hidden.png', 3, { kind: 'place', parent: 'root.png' }, { hidden: true }),
    image('a1.png', 4, { kind: 'place', parent: 'a.png' }),
    image('hidden-child.png', 4, { kind: 'place', parent: 'hidden.png' }),
    // Its parent was deleted from the gallery, so it heads its own tree.
    image('orphan.png', 5, { kind: 'object', parent: 'deleted.png' }),
    image('orphan-child.png', 6, { kind: 'object', parent: 'orphan.png' }),
    // A cycle must terminate.
    image('loop-x.png', 7, { kind: 'object', parent: 'loop-y.png' }),
    image('loop-y.png', 8, { kind: 'object', parent: 'loop-x.png' }),
    image('second-root.png', 9, { kind: 'character', parent: null }),
    image('plain.png', 10, null),
  ];
  await client.query(`INSERT INTO pg_temp.media_assets (media_key, kind, ref, data, created_at)
    SELECT 'image:' || (data->>'filename'), 'image', data->>'filename', data, (data->>'createdAt')::timestamptz
    FROM jsonb_array_elements($1::jsonb) AS data`, [JSON.stringify(images)]);
  available = true;
});
afterAll(async () => { await client?.end(); });

const names = nodes => nodes.map(node => node.filename);

it('returns the whole visible tree from the furthest ancestor, whichever node is opened', async context => {
  if (!available) return context.skip();
  const fromLeaf = await getExploreTree('a1.png');
  expect(fromLeaf).toMatchObject({ root: 'root.png', focus: 'a1.png', truncated: false });
  expect(names(fromLeaf.nodes)).toEqual(['root.png', 'a.png', 'b.png', 'a1.png']);
  expect(fromLeaf.nodes[1]).toMatchObject({ parent: 'root.png', kind: 'place', variation: 'Neon still lit.', width: 1024, height: 576 });
  expect(names((await getExploreTree('root.png')).nodes)).toEqual(names(fromLeaf.nodes));
  // A hidden ancestor cuts the branch out of the root's tree; the opened image heads what is left.
  expect(await getExploreTree('hidden-child.png')).toMatchObject({ root: 'hidden-child.png', nodes: [{ filename: 'hidden-child.png' }] });
});

it('treats a child of a deleted image as the root of its own tree, and an untagged image as a tree of one', async context => {
  if (!available) return context.skip();
  expect(await getExploreTree('orphan-child.png')).toMatchObject({ root: 'orphan.png' });
  expect(names((await getExploreTree('orphan.png')).nodes)).toEqual(['orphan.png', 'orphan-child.png']);
  expect(names((await getExploreTree('plain.png')).nodes)).toEqual(['plain.png']);
  await expect(getExploreTree('missing.png')).rejects.toMatchObject({ status: 404 });
});

it('terminates on a lineage cycle', async context => {
  if (!available) return context.skip();
  expect(names((await getExploreTree('loop-x.png')).nodes).sort()).toEqual(['loop-x.png', 'loop-y.png']);
});

it('lists starting points newest first with visible branch counts, paged against one total', async context => {
  if (!available) return context.skip();
  const board = await listExploreBoard({ limit: 10, offset: 0 });
  expect(board.total).toBe(2);
  expect(board.items.map(node => [node.filename, node.children])).toEqual([['second-root.png', 0], ['root.png', 2]]);
  expect(await listExploreBoard({ limit: 1, offset: 1 })).toMatchObject({ total: 2, items: [{ filename: 'root.png' }] });
  expect(await listExploreBoard({ limit: 10, offset: 5 })).toMatchObject({ total: 2, items: [] });
});
