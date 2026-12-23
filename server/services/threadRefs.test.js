import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
const getById = vi.fn();
const getAppById = vi.fn();
const getTaskById = vi.fn();
const getGoals = vi.fn();
const getMessage = vi.fn();

vi.mock('../lib/db.js', () => ({ query: (...args) => query(...args) }));
vi.mock('./brain/brainStorage.js', () => ({ getById: (...args) => getById(...args) }));
vi.mock('./apps.js', () => ({ getAppById: (...args) => getAppById(...args) }));
vi.mock('./identity/goals.js', () => ({ getGoals: (...args) => getGoals(...args) }));
vi.mock('./messageSync.js', () => ({ getMessage: (...args) => getMessage(...args) }));
vi.mock('./cos/cosTaskStore.js', () => ({
  getTaskById: (...args) => getTaskById(...args),
  firstLine: (s) => (s || '').split('\n').map((l) => l.trim()).find(Boolean) || '',
}));

const { resolveThreadRefs, resolveThreadRefsBatch } = await import('./threadRefs.js');

beforeEach(() => {
  query.mockReset();
  getById.mockReset();
  getAppById.mockReset();
  getTaskById.mockReset();
  getGoals.mockReset();
  getMessage.mockReset();
  query.mockResolvedValue({ rows: [] });
  getById.mockResolvedValue(null);
  getAppById.mockResolvedValue(null);
  getTaskById.mockResolvedValue(null);
  getGoals.mockResolvedValue({ goals: [] });
  getMessage.mockResolvedValue(null);
});

describe('resolveThreadRefs — hydration', () => {
  it('hydrates a Brain-backed ref from its entity store', async () => {
    getById.mockResolvedValue({ id: 'idea-1', title: 'Ship the bullet journal' });
    const [ref] = await resolveThreadRefs([{ kind: 'brain.idea', id: 'idea-1' }]);
    expect(getById).toHaveBeenCalledWith('ideas', 'idea-1');
    expect(ref).toMatchObject({
      kind: 'brain.idea',
      id: 'idea-1',
      label: 'Ship the bullet journal',
      kindLabel: 'Idea',
      url: '/brain/ideas/ideas/idea-1',
      state: 'live',
      resolved: true,
    });
  });

  it('hydrates a Postgres-backed ref and uses its context for the route', async () => {
    // A catalog ingredient lives at /catalog/:type/:id, and the type is only
    // knowable once the row has been read — the reason `threadRefUrl` takes a
    // context at all.
    query.mockResolvedValue({ rows: [{ id: 'ing-1', title: 'Ada', context: 'character' }] });
    const [ref] = await resolveThreadRefs([{ kind: 'catalog.ingredient', id: 'ing-1' }]);
    expect(ref).toMatchObject({
      label: 'Ada',
      url: '/catalog/character/ing-1',
      state: 'live',
      resolved: true,
    });
  });

  it('routes a screenplay work to Film using the row kind', async () => {
    query.mockResolvedValue({ rows: [{ id: 'w1', title: 'Salt Run', context: 'screenplay' }] });
    const [ref] = await resolveThreadRefs([{ kind: 'work', id: 'w1' }]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('kind AS context FROM writers_room_works'), [['w1']]);
    expect(ref).toMatchObject({ label: 'Salt Run', url: '/film/w1', resolved: true });
  });

  it('resolves a Creative Director project by its stored name', async () => {
    query.mockResolvedValue({ rows: [{ id: 'cd1', title: 'Cut One' }] });
    const [ref] = await resolveThreadRefs([{ kind: 'creative-director', id: 'cd1' }]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("NULLIF(data->>'name', '')"), [['cd1']]);
    expect(ref).toMatchObject({ label: 'Cut One', resolved: true });
  });

  it.each([
    ['code-animation-film', 'code_animation_projects', "COALESCE(data->>'kind', 'package') = 'film'", '/code-animation/production/films/p1/shots'],
    ['story-builder', 'story_builder_sessions', 'deleted = FALSE', '/story-builder/p1'],
  ])('hydrates a %s ref from its own table, filtered to live targets', async (kind, table, liveClause, url) => {
    query.mockResolvedValue({ rows: [{ id: 'p1', title: 'Salt Run' }] });
    const [ref] = await resolveThreadRefs([{ kind, id: 'p1' }]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining(`FROM ${table} WHERE id = ANY($1::text[]) AND ${liveClause}`), [['p1']]);
    expect(ref).toMatchObject({ label: 'Salt Run', url, state: 'live', resolved: true });
  });

  it('hydrates a service-backed ref through its lazy import', async () => {
    getAppById.mockResolvedValue({ id: 'app-1', name: 'PortOS' });
    const [ref] = await resolveThreadRefs([{ kind: 'app', id: 'app-1' }]);
    expect(ref).toMatchObject({ label: 'PortOS', url: '/apps/app-1', resolved: true });
  });

  it('labels a CoS task with the first line of its description', async () => {
    // A task's text lives in `description` (there is no `text` field), and that
    // description is multi-line — a generator folds the body in below line 1.
    getTaskById.mockResolvedValue({ id: 'task-1', description: 'Renew the cert\nlong body here' });
    const [ref] = await resolveThreadRefs([{ kind: 'cos.task', id: 'task-1' }]);
    expect(ref).toMatchObject({ label: 'Renew the cert', url: '/cos/tasks', resolved: true });
  });
  it('keys a journal off its date id, which is the only name it has', async () => {
    getById.mockResolvedValue({ id: '2026-09-19', entries: [] });
    const [ref] = await resolveThreadRefs([{ kind: 'brain.journal', id: '2026-09-19' }]);
    expect(ref).toMatchObject({ label: '2026-09-19', url: '/brain/daily-log?date=2026-09-19' });
  });

  it('prefers the live target title over the ref cached label', async () => {
    // The cached label exists so a LIST render needs no resolver; once we have
    // resolved the target, a stale cached copy must not win.
    getById.mockResolvedValue({ id: 'idea-1', title: 'Renamed' });
    const [ref] = await resolveThreadRefs([{ kind: 'brain.idea', id: 'idea-1', label: 'Old name' }]);
    expect(ref.label).toBe('Renamed');
  });
});

describe('resolveThreadRefs — degradation (never drops a ref)', () => {
  it('reports an unknown kind rather than throwing or omitting it', async () => {
    // A peer running newer code can sync a thread naming a kind this build has
    // never heard of; the thread must still render.
    const [ref] = await resolveThreadRefs([{ kind: 'some.future.kind', id: 'x' }]);
    expect(ref).toMatchObject({ resolved: false, reason: 'unknown-kind', url: null });
    expect(ref.label).toBe('some.future.kind');
  });

  it('reports a deleted target as missing-target, not as absent', async () => {
    getById.mockResolvedValue(null);
    const [ref] = await resolveThreadRefs([{ kind: 'brain.idea', id: 'gone', label: 'Deleted idea' }]);
    expect(ref).toMatchObject({ resolved: false, reason: 'missing-target', url: null });
    // Falls back to the cached label so the chip still says what it pointed at.
    expect(ref.label).toBe('Deleted idea');
  });

  it('reports a ref with no id', async () => {
    const [ref] = await resolveThreadRefs([{ kind: 'brain.idea' }]);
    expect(ref).toMatchObject({ resolved: false, reason: 'missing-ref-id' });
  });

  it('returns one entry per input ref, in input order', async () => {
    getById.mockResolvedValue(null);
    const out = await resolveThreadRefs([
      { kind: 'brain.idea', id: 'a' },
      { kind: 'nope', id: 'b' },
      { kind: 'url', id: 'https://example.com/c' },
    ]);
    expect(out.map((r) => r.id)).toEqual(['a', 'b', 'https://example.com/c']);
  });

  it('never lets a store failure read as a deleted target', async () => {
    // Sentinel discipline (AGENTS.md): "the store was unreachable" must not be
    // recorded as "the target is gone", which would strike a live ref off a
    // thread. The error bubbles instead.
    getById.mockRejectedValue(new Error('store unavailable'));
    await expect(resolveThreadRefs([{ kind: 'brain.idea', id: 'a' }]))
      .rejects.toThrow('store unavailable');
  });
});

describe('resolveThreadRefs — external kinds', () => {
  it('passes a safe external URL through without probing anything', async () => {
    const [ref] = await resolveThreadRefs([
      { kind: 'github.issue', id: 'https://github.com/o/r/issues/7', label: 'o/r#7' },
    ]);
    expect(ref).toMatchObject({
      label: 'o/r#7',
      kindLabel: 'GitHub issue',
      url: 'https://github.com/o/r/issues/7',
      // Nothing local says whether the issue is still open — Phase 4's sync
      // records that on the thread, not on the ref.
      state: 'unknown',
      resolved: true,
    });
    expect(query).not.toHaveBeenCalled();
    expect(getById).not.toHaveBeenCalled();
  });

  it('refuses an external id that must never become an href', async () => {
    const [ref] = await resolveThreadRefs([{ kind: 'url', id: 'javascript:alert(1)' }]);
    expect(ref).toMatchObject({ resolved: false, reason: 'unsafe-url', url: null });
  });
});

describe('resolveThreadRefs — batching', () => {
  it('probes each distinct (kind, id) once', async () => {
    getById.mockResolvedValue({ id: 'idea-1', title: 'One' });
    await resolveThreadRefs([
      { kind: 'brain.idea', id: 'idea-1' },
      { kind: 'brain.idea', id: 'idea-1' },
      { kind: 'brain.idea', id: 'idea-1' },
    ]);
    expect(getById).toHaveBeenCalledTimes(1);
  });

  it('does not conflate two kinds that share an id', async () => {
    getById.mockImplementation(async (type) => ({ title: type === 'ideas' ? 'An idea' : 'A person' }));
    const out = await resolveThreadRefs([
      { kind: 'brain.idea', id: 'shared' },
      { kind: 'brain.person', id: 'shared' },
    ]);
    expect(out.map((r) => r.label)).toEqual(['An idea', 'A person']);
  });

  it('resolves the legacy writersRoom spelling to the canonical kind', async () => {
    query.mockResolvedValue({ rows: [{ id: 'w1', title: 'The Work' }] });
    const [ref] = await resolveThreadRefs([{ kind: 'writersRoom', id: 'w1' }]);
    expect(ref.kind).toBe('writers-room');
    expect(ref.url).toBe('/writers-room');
  });

  it('returns [] for an absent or empty ref list', async () => {
    expect(await resolveThreadRefs(undefined)).toEqual([]);
    expect(await resolveThreadRefs([])).toEqual([]);
  });
});

describe('resolveThreadRefsBatch — cross-thread batching', () => {
  it('batches Postgres lookups into one ANY($1::text[]) query per distinct kind across all threads', async () => {
    query.mockImplementation(async (sql, [ids]) => {
      if (sql.includes('FROM universes')) {
        return { rows: ids.map((id) => ({ id, title: `Universe ${id}` })) };
      }
      if (sql.includes('FROM writers_room_works')) {
        return { rows: ids.map((id) => ({ id, title: `Work ${id}`, context: 'screenplay' })) };
      }
      return { rows: [] };
    });

    const results = await resolveThreadRefsBatch([
      [{ kind: 'universe', id: 'u1' }, { kind: 'work', id: 'w1' }],
      [{ kind: 'universe', id: 'u1' }, { kind: 'universe', id: 'u2' }],
      [{ kind: 'work', id: 'w1' }, { kind: 'work', id: 'w2' }],
    ]);

    // 2 distinct Postgres kinds across 3 threads and 6 refs -> exactly 2 SQL queries.
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM universes WHERE id = ANY($1::text[]) AND deleted = FALSE'),
      [['u1', 'u2']],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM writers_room_works WHERE id = ANY($1::text[]) AND deleted = FALSE'),
      [['w1', 'w2']],
    );

    expect(results).toHaveLength(3);
    expect(results[0].map((r) => [r.label, r.url])).toEqual([
      ['Universe u1', '/universes/u1'],
      ['Work w1', '/film/w1'],
    ]);
    expect(results[1].map((r) => r.label)).toEqual(['Universe u1', 'Universe u2']);
    expect(results[2].map((r) => r.url)).toEqual(['/film/w1', '/film/w2']);
  });

  it('deduplicates legacy kind aliases with canonical kinds across threads', async () => {
    query.mockResolvedValue({ rows: [{ id: 'w1', title: 'The Work' }] });

    const [first, second] = await resolveThreadRefsBatch([
      [{ kind: 'writersRoom', id: 'w1' }],
      [{ kind: 'writers-room', id: 'w1' }],
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM writers_room_works'), [['w1']]);
    expect(first[0]).toMatchObject({ kind: 'writers-room', id: 'w1', label: 'The Work', resolved: true });
    expect(second[0]).toMatchObject({ kind: 'writers-room', id: 'w1', label: 'The Work', resolved: true });
  });

  it('resolves catalog.ingredient alias IDs in a single unnest query with catalog_canonical_ingredient_id', async () => {
    query.mockResolvedValue({
      rows: [
        { id: 'alias-1', title: 'Ada', context: 'character' },
        { id: 'canon-2', title: 'Glass City', context: 'place' },
      ],
    });

    const [t1, t2] = await resolveThreadRefsBatch([
      [{ kind: 'catalog.ingredient', id: 'alias-1' }],
      [{ kind: 'catalog.ingredient', id: 'alias-1' }, { kind: 'catalog.ingredient', id: 'canon-2' }],
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM unnest($1::text[]) AS requested(id) JOIN catalog_ingredients ON catalog_ingredients.id = catalog_canonical_ingredient_id(requested.id) AND deleted = FALSE'),
      [['alias-1', 'canon-2']],
    );
    expect(t1[0]).toMatchObject({ id: 'alias-1', label: 'Ada', url: '/catalog/character/alias-1', resolved: true });
    expect(t2[1]).toMatchObject({ id: 'canon-2', label: 'Glass City', url: '/catalog/place/canon-2', resolved: true });
  });

  it('loads goals at most once per batch across multiple threads and multiple goal IDs', async () => {
    getGoals.mockResolvedValue({
      goals: [
        { id: 'g1', title: 'Ship v1' },
        { id: 'g2', title: 'Run a marathon' },
      ],
    });

    const results = await resolveThreadRefsBatch([
      [{ kind: 'goal', id: 'g1' }, { kind: 'goal', id: 'g2' }],
      [{ kind: 'goal', id: 'g1' }, { kind: 'goal', id: 'missing-goal', label: 'Old goal' }],
    ]);

    expect(getGoals).toHaveBeenCalledTimes(1);
    expect(results[0].map((r) => [r.label, r.url, r.resolved])).toEqual([
      ['Ship v1', '/goals/list/g1', true],
      ['Run a marathon', '/goals/list/g2', true],
    ]);
    expect(results[1][0]).toMatchObject({ label: 'Ship v1', resolved: true });
    expect(results[1][1]).toMatchObject({ label: 'Old goal', resolved: false, reason: 'missing-target', url: null });
  });

  it('does not call getGoals when no goal ref is present', async () => {
    getById.mockResolvedValue({ id: 'idea-1', title: 'Idea' });
    await resolveThreadRefsBatch([[{ kind: 'brain.idea', id: 'idea-1' }]]);
    expect(getGoals).not.toHaveBeenCalled();
  });

  it('deduplicates shared Brain and service targets across threads', async () => {
    getById.mockResolvedValue({ id: 'idea-1', title: 'Shared idea' });
    getAppById.mockResolvedValue({ id: 'app-1', name: 'PortOS' });
    getTaskById.mockResolvedValue({ id: 'task-1', description: 'First line\nbody' });
    getMessage.mockResolvedValue({ subject: 'Hello world' });

    const results = await resolveThreadRefsBatch([
      [
        { kind: 'brain.idea', id: 'idea-1' },
        { kind: 'app', id: 'app-1' },
        { kind: 'cos.task', id: 'task-1' },
        { kind: 'message', id: 'acct1:msg:1' },
      ],
      [
        { kind: 'brain.idea', id: 'idea-1' },
        { kind: 'app', id: 'app-1' },
        { kind: 'cos.task', id: 'task-1' },
        { kind: 'message', id: 'acct1:msg:1' },
      ],
    ]);

    expect(getById).toHaveBeenCalledTimes(1);
    expect(getAppById).toHaveBeenCalledTimes(1);
    expect(getTaskById).toHaveBeenCalledTimes(1);
    expect(getMessage).toHaveBeenCalledTimes(1);
    expect(getMessage).toHaveBeenCalledWith('acct1', 'msg:1');
    expect(results[0].map((r) => r.label)).toEqual(['Shared idea', 'PortOS', 'First line', 'Hello world']);
    expect(results[1].map((r) => r.label)).toEqual(['Shared idea', 'PortOS', 'First line', 'Hello world']);
  });

  it('bubbles database and store errors instead of degrading to missing-target', async () => {
    query.mockRejectedValue(new Error('db connection lost'));
    await expect(resolveThreadRefsBatch([
      [{ kind: 'universe', id: 'u1' }],
      [{ kind: 'universe', id: 'u2' }],
    ])).rejects.toThrow('db connection lost');

    query.mockResolvedValue({ rows: [] });
    getGoals.mockRejectedValue(new Error('goals store failed'));
    await expect(resolveThreadRefsBatch([
      [{ kind: 'goal', id: 'g1' }],
    ])).rejects.toThrow('goals store failed');
  });

  it('handles empty batches, absent ref lists, and per-ref cached label fallbacks', async () => {
    expect(await resolveThreadRefsBatch([])).toEqual([]);
    expect(await resolveThreadRefsBatch(undefined)).toEqual([]);

    const results = await resolveThreadRefsBatch([
      undefined,
      [],
      [{ kind: 'brain.idea', id: 'gone', label: 'Cached A' }],
      [{ kind: 'brain.idea', id: 'gone', label: 'Cached B' }, { kind: 'url', id: 'https://example.com' }],
    ]);

    expect(results[0]).toEqual([]);
    expect(results[1]).toEqual([]);
    expect(results[2][0]).toMatchObject({ label: 'Cached A', resolved: false, reason: 'missing-target' });
    expect(results[3][0]).toMatchObject({ label: 'Cached B', resolved: false, reason: 'missing-target' });
    expect(results[3][1]).toMatchObject({ url: 'https://example.com', state: 'unknown', resolved: true });
    expect(getById).toHaveBeenCalledTimes(1);
  });
});
