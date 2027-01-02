import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const readFileHook = vi.hoisted(() => ({ wrap: null }));
vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    readFile: (...args) => (readFileHook.wrap ? readFileHook.wrap(actual.readFile, ...args) : actual.readFile(...args)),
  };
});
const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-film-take-usage-' });
vi.mock('../../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../../lib/paths.js', async original => makeProxy(await original()));
const store = vi.hoisted(() => ({ works: [] }));
vi.mock('./store.js', () => ({ writersRoomStore: () => ({ listWorks: async () => store.works, listWorkHeaders: async () => store.works }) }));
const { PATHS } = await import('../../lib/fileUtils.js');
const { wrDraftPath } = await import('./_shared.js');
const { contentHash } = await import('./textIndex.js');
const { listFilmTakeOutcomes, listFilmTakeUsageRows } = await import('./filmTakeUsage.js');
afterAll(cleanup);

const workId = 'wr-work-00000000-0000-4000-8000-000000000001';
const active = 'wr-draft-00000000-0000-4000-8000-0000000000a1';
const older = 'wr-draft-00000000-0000-4000-8000-0000000000a2';

const script = (...notes) => `INT. HARBOR - DAY\n\n[[SHOT s1 4s | wide]]\nThe boat drifts in.\n${notes.join('\n')}\n\n[[SHOT s2 3s]]\nA gull lands.\n`;

async function seed(bodies, { kind = 'screenplay', activeId = active } = {}) {
  await mkdir(join(PATHS.data, 'writers-room', 'works', workId, 'drafts'), { recursive: true });
  for (const [draftId, body] of Object.entries(bodies)) {
    await writeFile(join(PATHS.data, 'writers-room', 'works', workId, 'drafts', `${draftId}.md`), body);
  }
  store.works = [{ id: workId, title: 'Example Film', kind, activeDraftVersionId: activeId, drafts: Object.keys(bodies).map(id => ({ id })) }];
}

beforeEach(() => {
  store.works = [];
  readFileHook.wrap = null;
});

describe('listFilmTakeUsageRows', () => {
  it('lists every take file of the active draft by shot, and marks the takes the shot does not use', async () => {
    await seed({ [active]: script('[[TAKE still-a.png | first]]', '[[TAKE clip-a.mp4 | clip | approved]]', '[[TAKE dud.png | miss | rejected]]') });
    expect(await listFilmTakeUsageRows()).toEqual([{ id: workId, title: 'Example Film', data: { shots: [
      { shotId: 's1', file: 'still-a.png', earlier: false },
      { shotId: 's1', file: 'clip-a.mp4', earlier: false },
      { shotId: 's1', file: 'dud.png', earlier: false, spare: { by: 'still-a.png' } },
    ] } }]);
  });

  it('marks takes only an older version lists as earlier, without repeating one the active draft keeps', async () => {
    await seed({
      [active]: script('[[TAKE still-a.png]]'),
      [older]: script('[[TAKE still-a.png]]', '[[TAKE old-take.png]]'),
    });
    const [row] = await listFilmTakeUsageRows();
    expect(row.data.shots).toEqual([
      { shotId: 's1', file: 'still-a.png', earlier: false },
      { shotId: 's1', file: 'old-take.png', earlier: true, spare: { by: 'still-a.png' } },
    ]);
  });

  it('counts a take as used when any saved version uses it, and a rejected take with no replacement as spare', async () => {
    await seed({
      [active]: script('[[TAKE new.png]]', '[[TAKE old.png]]', '[[TAKE dud.mp4 | x | rejected]]'),
      [older]: script('[[TAKE old.png]]'),
    });
    expect((await listFilmTakeUsageRows())[0].data.shots).toEqual([
      { shotId: 's1', file: 'new.png', earlier: false },
      { shotId: 's1', file: 'old.png', earlier: false },
      { shotId: 's1', file: 'dud.mp4', earlier: false, spare: { by: null } },
    ]);
  });

  it('lists the pictures a credits card names in any version, with or without a take note', async () => {
    const card = (credits, artworkImageId = null) => `[[CREDITS ${encodeURIComponent(JSON.stringify({ credits: { enabled: true, title: 'End', ...credits }, artworkImageId }))}]]`;
    await seed({
      [active]: script(card({ backgroundImageId: 'backdrop.png' }, 'art.png'), '[[TAKE art.png]]'),
      [older]: script(card({ backgroundImageId: 'old-backdrop.png' })),
    });
    expect((await listFilmTakeUsageRows())[0].data.shots).toEqual([
      { shotId: 's1', file: 'art.png', earlier: false },
      { shotId: 's1', file: 'backdrop.png', earlier: false, credits: 'background' },
      { shotId: 's1', file: 'old-backdrop.png', earlier: true, credits: 'background' },
    ]);
  });

  it('lists files that finishing or blocking names, so they count as used', async () => {
    await seed({ [active]: script() });
    store.works[0].drafts[0].previz = { shots: { s1: { plate: 'plate.png' } } };
    expect((await listFilmTakeUsageRows())[0].data).toEqual({ shots: [], edits: [{ shots: { s1: { plate: 'plate.png' } } }] });
  });

  it('skips works with no take notes, missing draft files and unusable draft ids', async () => {
    await seed({ [active]: script() });
    expect(await listFilmTakeUsageRows()).toEqual([]);
    store.works = [{ id: workId, title: 'Example Film', activeDraftVersionId: 'wr-draft-missing', drafts: [{ id: 'wr-draft-missing' }, { id: '../escape' }, {}] }];
    expect(await listFilmTakeUsageRows()).toEqual([]);
  });

  it('lists the chosen poster, with or without take notes', async () => {
    await seed({ [active]: script('[[TAKE still-a.png]]') });
    store.works[0].posterFile = 'poster-pick.png';
    expect((await listFilmTakeUsageRows())[0].data).toEqual({ shots: [{ shotId: 's1', file: 'still-a.png', earlier: false }], posterFile: 'poster-pick.png' });
    await seed({ [active]: script() });
    store.works[0].posterFile = 'poster-pick.png';
    expect(await listFilmTakeUsageRows()).toEqual([{ id: workId, title: 'Example Film', data: { shots: [], posterFile: 'poster-pick.png' } }]);
    store.works[0].posterFile = '../escape.png';
    expect(await listFilmTakeUsageRows()).toEqual([]);
  });

  it('marks a work whose active text is not the one its row describes, takes or not', async () => {
    await seed({ [active]: script() });
    store.works[0].drafts = [{ id: active, contentHash: 'hash-of-a-text-still-on-its-way' }];
    expect(await listFilmTakeUsageRows()).toEqual([{ id: workId, title: 'Example Film', data: { shots: [] }, textPending: true }]);
  });

  it('marks a work with an older version whose text is missing or not the one its row describes', async () => {
    await seed({ [active]: script(), [older]: script() });
    for (const id of [older, 'wr-draft-00000000-0000-4000-8000-0000000000a3']) {
      store.works[0].drafts = [{ id: active }, { id, contentHash: 'hash-of-a-text-still-on-its-way' }];
      expect(await listFilmTakeUsageRows()).toEqual([{ id: workId, title: 'Example Film', data: { shots: [] }, earlierTextPending: true }]);
    }
  });

  it('reads a story that Film opened as well as a screenplay', async () => {
    await seed({ [active]: script('[[TAKE still-a.png]]') }, { kind: 'short-story' });
    expect((await listFilmTakeUsageRows())[0].data.shots).toHaveLength(1);
  });

  it('shares one read between usage and outcomes, while draft revision and manifest changes stay visible', async () => {
    const first = script('[[TAKE new.png]]', '[[TAKE held.png]]');
    const previous = script('[[TAKE held.png]]');
    await seed({ [active]: first, [older]: previous });
    const read = vi.fn((actual, ...args) => actual(...args));
    readFileHook.wrap = read;

    // The older draft plays held.png, so the merged usage row clears its spare flag.
    expect((await listFilmTakeUsageRows())[0].data.shots[1]).not.toHaveProperty('spare');
    expect((await listFilmTakeOutcomes())[0].takes).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2);

    store.works[0].activeDraftVersionId = older;
    store.works[0].drafts[0].contentHash = contentHash(first);
    expect((await listFilmTakeUsageRows())[0].data.shots).toEqual([
      { shotId: 's1', file: 'held.png', earlier: false },
      { shotId: 's1', file: 'new.png', earlier: true },
    ]);
    const updated = script('[[TAKE replacement.png]]');
    await writeFile(wrDraftPath(workId, active), updated);
    const [row] = await listFilmTakeUsageRows();
    expect(row.earlierTextPending).toBe(true);
    expect(row.data.shots).toContainEqual({ shotId: 's1', file: 'replacement.png', earlier: true });
    store.works[0].drafts[0].contentHash = contentHash(updated);
    expect((await listFilmTakeUsageRows())[0]).not.toHaveProperty('earlierTextPending');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('reports unreadable drafts and retries failed reads', async () => {
    await seed({ [active]: script('[[TAKE still.png]]') });
    const path = wrDraftPath(workId, active);
    await rm(path);
    await mkdir(path);
    expect((await listFilmTakeUsageRows())[0]).toMatchObject({ unreadable: true });
    await rm(path, { recursive: true });
    await writeFile(path, script('[[TAKE recovered.png]]'));
    expect(await listFilmTakeUsageRows()).toEqual([{ id: workId, title: 'Example Film', data: {
      shots: [{ shotId: 's1', file: 'recovered.png', earlier: false }],
    } }]);
  });

  it('bounds concurrent draft reads within one work', async () => {
    const bodies = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
      `wr-draft-b0-${i}`, script(`[[TAKE bounded-${i}.png]]`),
    ]));
    await seed(bodies);
    let inFlight = 0;
    let peak = 0;
    readFileHook.wrap = async (actual, ...args) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return await actual(...args);
      } finally {
        inFlight -= 1;
      }
    };
    expect((await listFilmTakeUsageRows())[0].data.shots).toHaveLength(8);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('reads multiple works concurrently within its concurrency bound while preserving work order', async () => {
    const works = [];
    for (let i = 0; i < 16; i += 1) {
      const id = `wr-work-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const draftId = `wr-draft-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      await mkdir(join(PATHS.data, 'writers-room', 'works', id, 'drafts'), { recursive: true });
      await writeFile(
        join(PATHS.data, 'writers-room', 'works', id, 'drafts', `${draftId}.md`),
        script(`[[TAKE work-${i}-a.png]]`, `[[TAKE work-${i}-b.png]]`),
      );
      works.push({ id, title: `Film ${i}`, kind: 'screenplay', activeDraftVersionId: draftId, drafts: [{ id: draftId }] });
    }
    store.works = works;

    let inFlight = 0;
    let maxInFlight = 0;
    readFileHook.wrap = async (actualReadFile, ...args) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return await actualReadFile(...args);
      } finally {
        inFlight -= 1;
      }
    };

    const rows = await listFilmTakeUsageRows();
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(rows.map((r) => r.id)).toEqual(works.map((w) => w.id));
    expect(rows[0].data.shots).toEqual([
      { shotId: 's1', file: 'work-0-a.png', earlier: false },
      { shotId: 's1', file: 'work-0-b.png', earlier: false, spare: { by: 'work-0-a.png' } },
    ]);
    expect(rows[15].data.shots).toEqual([
      { shotId: 's1', file: 'work-15-a.png', earlier: false },
      { shotId: 's1', file: 'work-15-b.png', earlier: false, spare: { by: 'work-15-a.png' } },
    ]);
  });
});

it('neither offers a 3D rehearsal as a spare take nor counts it as a failed try', async () => {
  await seed({ [active]: script('[[TAKE still-a.png]]', '[[TAKE block.mp4 | 3D rehearsal 1 #rehearsal | rejected]]') });
  expect((await listFilmTakeUsageRows())[0].data.shots).toEqual([
    { shotId: 's1', file: 'still-a.png', earlier: false }, { shotId: 's1', file: 'block.mp4', earlier: false },
  ]);
  expect((await listFilmTakeOutcomes())[0].takes.map((take) => take.assetId)).toEqual(['still-a.png']);
});

it('says which takes the active version uses and why the others were rejected', async () => {
  await seed({
    [active]: script('[[TAKE dud.png | miss #extra-people | rejected]]', '[[TAKE still-a.png | first]]', '[[TAKE still-b.png]]', '[[TAKE clip-a.mp4 | clip | approved]]'),
    [older]: script('[[TAKE old.png | old #talking-mouth | rejected]]'),
  });
  expect(await listFilmTakeOutcomes()).toEqual([{ id: workId, name: 'Example Film', takes: [
    { sceneId: 's1', kind: 'image', assetId: 'dud.png', status: 'rejected', reasons: ['extra-people'], selected: false },
    { sceneId: 's1', kind: 'image', assetId: 'still-a.png', status: 'candidate', reasons: [], selected: true },
    { sceneId: 's1', kind: 'image', assetId: 'still-b.png', status: 'candidate', reasons: [], selected: false },
    { sceneId: 's1', kind: 'video', assetId: 'clip-a', status: 'candidate', reasons: [], selected: true },
  ] }]);
});
