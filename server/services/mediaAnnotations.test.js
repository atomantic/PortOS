import { describe, it, expect, vi, beforeEach } from 'vitest';
import { posixPath as toPosix } from '../lib/testHelper.js';

const fileStore = new Map();
let writeDelay = 0;

vi.mock('../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  PATHS: { data: '/mock/data' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn(async (path, data) => {
    if (writeDelay) await new Promise((resolve) => setTimeout(resolve, writeDelay));
    fileStore.set(toPosix(path), data);
  }),
  readJSONFile: vi.fn(async (path, fallback) => (fileStore.has(toPosix(path)) ? fileStore.get(toPosix(path)) : fallback)),
}));

// Stable identity for tests — bypass the disk-backed instance identity leaf.
const LOCAL_INSTANCE = 'local-instance-id';
vi.mock('./instanceIdentity.js', () => ({
  getInstanceId: vi.fn(async () => LOCAL_INSTANCE),
  UNKNOWN_INSTANCE_ID: 'unknown',
}));
vi.mock('./sharing/annotationIdentity.js', () => ({
  resolveLocalAuthorName: vi.fn(async () => 'Local User'),
}));

const svc = await import('./mediaAnnotations.js');

const STATE_PATH = '/mock/data/media-annotations.json';

describe('mediaAnnotations service (multi-author)', () => {
  beforeEach(() => {
    fileStore.clear();
    writeDelay = 0;
  });

  it('serializes concurrent local and peer read-modify-write cycles', async () => {
    writeDelay = 5;
    await Promise.all([
      svc.setAnnotation('image:local.png', { starred: true }),
      svc.mergePeerAnnotations({
        instanceId: 'peer-1',
        authorName: 'Peer',
        annotations: {
          'image:peer.png': { starred: true, note: 'kept', updatedAt: '2026-01-01T00:00:00.000Z' },
        },
      }),
    ]);
    expect(Object.keys(fileStore.get(STATE_PATH).annotations)).toEqual([
      'image:local.png',
      'image:peer.png',
    ]);
  });

  it('listAnnotations returns {} for fresh state', async () => {
    expect(await svc.listAnnotations()).toEqual({});
  });

  it('setAnnotation writes local author entry and returns { own, others }', async () => {
    const r = await svc.setAnnotation('image:foo.png', { starred: true });
    expect(r.own).toMatchObject({ starred: true, note: '', authorName: 'Local User' });
    expect(r.others).toEqual([]);
    const all = await svc.listAnnotations();
    expect(all['image:foo.png'].own.starred).toBe(true);
  });

  it('setAnnotation partial-merges within the local author entry', async () => {
    await svc.setAnnotation('image:a.png', { starred: true });
    const r = await svc.setAnnotation('image:a.png', { note: 'looks great' });
    expect(r.own.starred).toBe(true);
    expect(r.own.note).toBe('looks great');
  });

  it('setAnnotation prunes the local author entry when both fields empty', async () => {
    await svc.setAnnotation('image:a.png', { starred: true, note: 'hi' });
    const r = await svc.setAnnotation('image:a.png', { starred: false, note: '' });
    expect(r.own).toBeNull();
    expect(r.others).toEqual([]);
    const all = await svc.listAnnotations();
    expect(all['image:a.png']).toBeUndefined();
  });

  it('setAnnotation keeps a good/bad rating on its own, clears it with null, and refuses other values', async () => {
    const rated = await svc.setAnnotation('image:a.png', { rating: 'bad' });
    expect(rated.own).toMatchObject({ starred: false, note: '', rating: 'bad' });
    expect((await svc.setAnnotation('image:a.png', { starred: true })).own.rating).toBe('bad');
    expect((await svc.setAnnotation('image:a.png', { rating: null })).own).not.toHaveProperty('rating');
    expect((await svc.setAnnotation('image:a.png', { starred: false })).own).toBeNull();
    await expect(svc.setAnnotation('image:a.png', { rating: 'rejected' })).rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('rates and notes the other creative outputs and lists them by kind', async () => {
    await svc.setAnnotation('track:trk-1', { rating: 'bad', note: 'Drums too busy' });
    await svc.setAnnotation('html-page:htmlpages-1~0', { rating: 'good' });
    const songs = await svc.listAnnotations({ kind: 'track' });
    expect(Object.keys(songs)).toEqual(['track:trk-1']);
    expect(songs['track:trk-1'].own).toMatchObject({ rating: 'bad', note: 'Drums too busy' });
    await expect(svc.setAnnotation('song:trk-1', { rating: 'good' })).rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('lists the refs of one kind this machine rated good or bad', async () => {
    await svc.setAnnotation('sprite:robot', { rating: 'good' });
    await svc.setAnnotation('sprite:cat', { rating: 'bad' });
    await svc.setAnnotation('sprite:dog', { starred: true });
    await svc.setAnnotation('story-session:stb-1', { rating: 'good' });
    expect(await svc.listRatedRefs('sprite', 'good')).toEqual(['robot']);
    expect(await svc.listRatedRefs('sprite', 'bad')).toEqual(['cat']);
  });

  it('rates a reference sheet under image-ref:, kept apart from a same-named gallery image', async () => {
    await svc.setAnnotation('image-ref:sheet.png', { rating: 'good' });
    const all = await svc.listAnnotations();
    expect(all['image-ref:sheet.png'].own.rating).toBe('good');
    expect(all['image:sheet.png']).toBeUndefined();
    await expect(svc.setAnnotation('catalog-image:image-refs:sheet.png', { rating: 'good' })).rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('mergePeerAnnotations takes a peer rating, and an older peer without ratings still reads its stars', async () => {
    await svc.mergePeerAnnotations({ instanceId: 'peer-1', authorName: 'Sam', annotations: {
      'image:a.png': { starred: false, note: '', rating: 'good', updatedAt: '2026-01-01T00:00:00.000Z' },
      'image:b.png': { starred: true, note: '', updatedAt: '2026-01-01T00:00:00.000Z' },
      'image:c.png': { starred: false, note: '', rating: 'rejected', updatedAt: '2026-01-01T00:00:00.000Z' },
    } });
    const all = await svc.listAnnotations();
    expect(all['image:a.png'].others[0]).toMatchObject({ rating: 'good' });
    expect(all['image:b.png'].others[0]).not.toHaveProperty('rating');
    expect(all['image:c.png']).toBeUndefined();
  });

  it('tells of each like or dislike given or taken back, here or on another machine, and of no other change', async () => {
    const heard = [];
    const stop = svc.onMediaRating((change) => { heard.push(change); });
    const peer = (entry, minute) => svc.mergePeerAnnotations({ instanceId: 'peer-1', authorName: 'Sam', annotations: {
      'image:a.png': { starred: false, note: '', ...entry, updatedAt: `2026-01-01T00:0${minute}:00.000Z` },
    } });
    await peer({ starred: true }, 1);
    await peer({ starred: true, rating: 'good', note: 'More fog' }, 2);
    await peer({ rating: 'good', note: 'More fog' }, 3);
    await peer({}, 4);
    await svc.setAnnotation('image:a.png', { starred: true });
    await svc.setAnnotation('image:a.png', { rating: 'bad' });
    await svc.setAnnotation('image:a.png', { rating: 'good' }, { quiet: true });
    await svc.setAnnotationsBulk(['image:a.png', 'image:b.png'], { rating: null });
    stop();
    expect(heard.map(({ key, rating, note, before }) => [key, rating, note, before])).toEqual([
      ['image:a.png', 'good', 'More fog', null], ['image:a.png', null, '', 'good'],
      ['image:a.png', 'bad', '', null], ['image:a.png', null, '', 'good'],
    ]);
    expect(heard[0].at).toBe('2026-01-01T00:02:00.000Z');
  });

  it('setAnnotation preserves peer authors when local entry is pruned', async () => {
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:a.png': {
          authors: {
            'peer-1': { authorName: 'Peer', starred: true, note: 'keep me', updatedAt: '2026-01-01T00:00:00.000Z' },
            [LOCAL_INSTANCE]: { authorName: 'Local User', starred: true, note: '', updatedAt: '2026-01-02T00:00:00.000Z' },
          },
        },
      },
    });
    const r = await svc.setAnnotation('image:a.png', { starred: false });
    expect(r.own).toBeNull();
    expect(r.others).toHaveLength(1);
    expect(r.others[0]).toMatchObject({ instanceId: 'peer-1', note: 'keep me' });
  });

  it('mergePeerAnnotations applies a peer record without touching local', async () => {
    await svc.setAnnotation('image:a.png', { note: 'my note' });
    const result = await svc.mergePeerAnnotations({
      instanceId: 'peer-1',
      authorName: 'Sam',
      annotations: {
        'image:a.png': { starred: true, note: 'peer note', updatedAt: '2099-01-01T00:00:00.000Z' },
      },
    });
    expect(result.changed).toEqual(['image:a.png']);
    const all = await svc.listAnnotations();
    expect(all['image:a.png'].own.note).toBe('my note');
    expect(all['image:a.png'].others[0]).toMatchObject({ authorName: 'Sam', starred: true, note: 'peer note' });
  });

  it('mergePeerAnnotations is per-author LWW (older payload ignored)', async () => {
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:a.png': {
          authors: {
            'peer-1': { authorName: 'Sam', starred: true, note: 'newer', updatedAt: '2026-02-01T00:00:00.000Z' },
          },
        },
      },
    });
    await svc.mergePeerAnnotations({
      instanceId: 'peer-1',
      authorName: 'Sam',
      annotations: {
        'image:a.png': { starred: false, note: 'older', updatedAt: '2026-01-01T00:00:00.000Z' },
      },
    });
    const all = await svc.listAnnotations();
    expect(all['image:a.png'].others[0].note).toBe('newer');
  });

  it('mergePeerAnnotations refuses an older tombstone (tombstones go through LWW)', async () => {
    // Critical correctness invariant: a stale or replayed tombstone must NOT
    // erase a newer prior peer entry. Without the LWW gate on the tombstone
    // branch, any garbage-collected delete from the past would clobber live
    // state.
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:a.png': {
          authors: {
            'peer-1': { authorName: 'Sam', starred: true, note: 'live', updatedAt: '2026-02-01T00:00:00.000Z' },
          },
        },
      },
    });
    const result = await svc.mergePeerAnnotations({
      instanceId: 'peer-1',
      authorName: 'Sam',
      annotations: {
        // Tombstone (starred:false, note:'') with an older timestamp.
        'image:a.png': { starred: false, note: '', updatedAt: '2026-01-01T00:00:00.000Z' },
      },
    });
    expect(result.changed).toEqual([]);
    const all = await svc.listAnnotations();
    expect(all['image:a.png'].others[0].note).toBe('live');
  });

  it('mergePeerAnnotations applies a newer tombstone (tombstones win when fresher)', async () => {
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:a.png': {
          authors: {
            'peer-1': { authorName: 'Sam', starred: true, note: 'stale', updatedAt: '2026-01-01T00:00:00.000Z' },
          },
        },
      },
    });
    const result = await svc.mergePeerAnnotations({
      instanceId: 'peer-1',
      authorName: 'Sam',
      annotations: {
        'image:a.png': { starred: false, note: '', updatedAt: '2026-02-01T00:00:00.000Z' },
      },
    });
    expect(result.changed).toEqual(['image:a.png']);
    const all = await svc.listAnnotations();
    expect(all['image:a.png']).toBeUndefined();
  });

  it('mergePeerAnnotations refuses to write under local instanceId', async () => {
    const result = await svc.mergePeerAnnotations({
      instanceId: LOCAL_INSTANCE,
      authorName: 'Spoofed',
      annotations: {
        'image:a.png': { starred: true, note: 'spoofed', updatedAt: '2099-01-01T00:00:00.000Z' },
      },
    });
    expect(result.changed).toEqual([]);
  });

  it('mergePeerAnnotations refuses peerInstanceId of "unknown"', async () => {
    const result = await svc.mergePeerAnnotations({
      instanceId: 'unknown',
      authorName: 'Anon',
      annotations: {
        'image:a.png': { starred: true, note: 'note', updatedAt: '2026-01-01T00:00:00.000Z' },
      },
    });
    expect(result.changed).toEqual([]);
  });

  it('mergePeerAnnotations refuses empty peerInstanceId', async () => {
    const result = await svc.mergePeerAnnotations({
      instanceId: '',
      authorName: 'Anon',
      annotations: {
        'image:a.png': { starred: true, note: 'note', updatedAt: '2026-01-01T00:00:00.000Z' },
      },
    });
    expect(result.changed).toEqual([]);
  });

  it('mergePeerAnnotations drops entries with missing updatedAt (strict on merge)', async () => {
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:a.png': {
          authors: {
            'peer-1': { authorName: 'Sam', starred: true, note: 'existing', updatedAt: '2026-02-01T00:00:00.000Z' },
          },
        },
      },
    });
    const result = await svc.mergePeerAnnotations({
      instanceId: 'peer-1',
      authorName: 'Sam',
      annotations: {
        // No updatedAt — must NOT win LWW by getting a fresh `now` stamp.
        'image:a.png': { starred: true, note: 'no-timestamp' },
      },
    });
    expect(result.changed).toEqual([]);
    const all = await svc.listAnnotations();
    expect(all['image:a.png'].others[0].note).toBe('existing');
  });

  it('mergePeerAnnotations drops entries with invalid updatedAt (strict on merge)', async () => {
    const result = await svc.mergePeerAnnotations({
      instanceId: 'peer-1',
      authorName: 'Sam',
      annotations: {
        'image:a.png': { starred: true, note: 'malformed', updatedAt: 'not-a-date' },
      },
    });
    expect(result.changed).toEqual([]);
  });

  it('mergePeerAnnotations clamps future-skewed peer updatedAt to local-now', async () => {
    // Peer clock is years ahead. Without clamping, every subsequent LWW round
    // for the same key would defer to this peer forever.
    const futureTs = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const beforeMerge = Date.now();
    await svc.mergePeerAnnotations({
      instanceId: 'peer-1',
      authorName: 'Sam',
      annotations: {
        'image:a.png': { starred: true, note: 'future-skewed', updatedAt: futureTs },
      },
    });
    const afterMerge = Date.now();
    const all = await svc.listAnnotations();
    const stored = all['image:a.png'].others[0];
    const storedMs = Date.parse(stored.updatedAt);
    expect(storedMs).toBeGreaterThanOrEqual(beforeMerge);
    expect(storedMs).toBeLessThanOrEqual(afterMerge);
  });

  it('heals authors.unknown → local instanceId on read (post-migration-014 phantom)', async () => {
    // Migration 014 wrote `'unknown'` as a phantom author key when it ran
    // before ensureSelf() created the local identity. readAll() must re-key
    // those into the real localInstanceId so they project as the user's own
    // (otherwise setAnnotation refuses to merge with them and the sharing
    // export silently drops them).
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:phantom.png': {
          authors: {
            unknown: { authorName: 'pre-id-host', starred: true, note: 'pre-id', updatedAt: '2026-01-01T00:00:00.000Z' },
          },
        },
      },
    });
    const all = await svc.listAnnotations();
    expect(all['image:phantom.png'].own).toMatchObject({ starred: true, note: 'pre-id' });
    expect(all['image:phantom.png'].others).toEqual([]);
    const mine = await svc.listLocalAuthorAnnotations();
    expect(mine['image:phantom.png']).toBeDefined();
  });

  it('heals authors.unknown but prefers an existing real local entry when both are present', async () => {
    // If a real local entry already exists, that's the source of truth — the
    // unknown phantom must be dropped, not merged or favored.
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:both.png': {
          authors: {
            unknown: { authorName: 'old-host', starred: true, note: 'phantom', updatedAt: '2026-01-01T00:00:00.000Z' },
            [LOCAL_INSTANCE]: { authorName: 'Local User', starred: false, note: 'real', updatedAt: '2026-02-01T00:00:00.000Z' },
          },
        },
      },
    });
    const all = await svc.listAnnotations();
    expect(all['image:both.png'].own).toMatchObject({ note: 'real', starred: false });
    expect(all['image:both.png'].others).toEqual([]); // unknown bucket dropped, not exposed as a peer
  });

  it('legacy single-author entries are lifted into the local author bucket on read', async () => {
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:legacy.png': { starred: true, note: 'old note', updatedAt: '2025-01-01T00:00:00.000Z' },
      },
    });
    const all = await svc.listAnnotations();
    expect(all['image:legacy.png'].own).toMatchObject({ starred: true, note: 'old note' });
    expect(all['image:legacy.png'].others).toEqual([]);
  });

  it('listLocalAuthorAnnotations returns only the local-instance entries', async () => {
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:mine.png': {
          authors: {
            [LOCAL_INSTANCE]: { authorName: 'Local User', starred: true, note: '', updatedAt: '2026-01-01T00:00:00.000Z' },
            'peer-1': { authorName: 'Sam', starred: false, note: 'peer', updatedAt: '2026-01-02T00:00:00.000Z' },
          },
        },
        'image:peers-only.png': {
          authors: {
            'peer-1': { authorName: 'Sam', starred: true, note: '', updatedAt: '2026-01-03T00:00:00.000Z' },
          },
        },
      },
    });
    const mine = await svc.listLocalAuthorAnnotations();
    expect(Object.keys(mine)).toEqual(['image:mine.png']);
    expect(mine['image:mine.png'].starred).toBe(true);
  });

  it('setAnnotation rejects invalid key (no colon)', async () => {
    await expect(svc.setAnnotation('foo.png', { starred: true }))
      .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('setAnnotation rejects unknown kind', async () => {
    await expect(svc.setAnnotation('audio:foo.mp3', { starred: true }))
      .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('setAnnotation rejects ref containing `:`', async () => {
    await expect(svc.setAnnotation('image:foo:bar.png', { starred: true }))
      .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('setAnnotation rejects empty patch', async () => {
    await expect(svc.setAnnotation('image:a.png', {}))
      .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('setAnnotation rejects note over max length', async () => {
    const long = 'x'.repeat(svc.NOTE_MAX_LENGTH + 1);
    await expect(svc.setAnnotation('image:a.png', { note: long }))
      .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('setAnnotation rejects non-boolean starred', async () => {
    await expect(svc.setAnnotation('image:a.png', { starred: 'yes' }))
      .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
  });

  it('listAnnotations filters out invalid keys and entries from disk', async () => {
    fileStore.set(STATE_PATH, {
      annotations: {
        'image:good.png': {
          authors: {
            [LOCAL_INSTANCE]: { authorName: 'Local User', starred: true, note: '', updatedAt: '2026-01-01T00:00:00.000Z' },
          },
        },
        'badkey': {
          authors: { [LOCAL_INSTANCE]: { starred: true } },
        },
        'audio:foo.mp3': {
          authors: { [LOCAL_INSTANCE]: { starred: true } },
        },
        'image:empty.png': {
          authors: { [LOCAL_INSTANCE]: { starred: false, note: '' } },
        },
      },
    });
    const all = await svc.listAnnotations();
    expect(Object.keys(all)).toEqual(['image:good.png']);
  });

  it('isValidKey accepts image:<ref> and video:<ref>', () => {
    expect(svc.isValidKey('image:foo.png')).toBe(true);
    expect(svc.isValidKey('video:uuid-1')).toBe(true);
    expect(svc.isValidKey('image:')).toBe(false);
    expect(svc.isValidKey(':foo')).toBe(false);
    expect(svc.isValidKey('imagefoo')).toBe(false);
    expect(svc.isValidKey(null)).toBe(false);
  });

  describe('setAnnotationsBulk', () => {
    it('applies a shared patch across 50 keys in 1 atomicWrite and 1 local-change notification', async () => {
      const { atomicWrite, readJSONFile } = await import('../lib/fileUtils.js');
      atomicWrite.mockClear();
      readJSONFile.mockClear();
      const onChange = vi.fn();
      const unsub = svc.onLocalAnnotationChange(onChange);

      try {
        const keys = Array.from({ length: 50 }, (_, i) => `image:bulk-${i}.png`);
        const entries = await svc.setAnnotationsBulk(keys, { starred: true });

        expect(Object.keys(entries)).toHaveLength(50);
        expect(entries['image:bulk-0.png'].own).toMatchObject({ starred: true, note: '', authorName: 'Local User' });
        expect(entries['image:bulk-49.png'].own).toMatchObject({ starred: true });
        expect(atomicWrite).toHaveBeenCalledTimes(1);
        expect(readJSONFile).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenCalledTimes(1);

        const all = await svc.listAnnotations();
        expect(Object.keys(all)).toHaveLength(50);
      } finally {
        unsub();
      }
    });

    it('partial-merges existing fields and prunes local author while preserving peer authors', async () => {
      fileStore.set(STATE_PATH, {
        annotations: {
          'image:keep-note.png': {
            authors: {
              [LOCAL_INSTANCE]: { authorName: 'Local User', starred: true, note: 'keep me', updatedAt: '2026-01-01T00:00:00.000Z' },
            },
          },
          'image:peer-only.png': {
            authors: {
              'peer-1': { authorName: 'Sam', starred: true, note: 'peer note', updatedAt: '2026-01-01T00:00:00.000Z' },
              [LOCAL_INSTANCE]: { authorName: 'Local User', starred: true, note: '', updatedAt: '2026-01-02T00:00:00.000Z' },
            },
          },
          'image:prune-all.png': {
            authors: {
              [LOCAL_INSTANCE]: { authorName: 'Local User', starred: true, note: '', updatedAt: '2026-01-02T00:00:00.000Z' },
            },
          },
        },
      });

      const entries = await svc.setAnnotationsBulk(
        ['image:keep-note.png', 'image:peer-only.png', 'image:prune-all.png'],
        { starred: false },
      );

      expect(entries['image:keep-note.png'].own).toMatchObject({ starred: false, note: 'keep me' });
      expect(entries['image:peer-only.png'].own).toBeNull();
      expect(entries['image:peer-only.png'].others).toHaveLength(1);
      expect(entries['image:prune-all.png']).toEqual({ own: null, others: [] });

      const all = await svc.listAnnotations();
      expect(all['image:prune-all.png']).toBeUndefined();
      expect(all['image:peer-only.png'].others[0].note).toBe('peer note');
      expect(all['image:keep-note.png'].own.note).toBe('keep me');
    });

    it('rejects empty keys, >1000 keys, invalid keys, or invalid patch before touching the store', async () => {
      const { atomicWrite } = await import('../lib/fileUtils.js');
      atomicWrite.mockClear();

      await expect(svc.setAnnotationsBulk([], { starred: true }))
        .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
      await expect(svc.setAnnotationsBulk(Array.from({ length: svc.MEDIA_ANNOTATION_BULK_MAX + 1 }, (_, i) => `image:k-${i}.png`), { starred: true }))
        .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
      await expect(svc.setAnnotationsBulk(['image:good.png', 'badkey'], { starred: true }))
        .rejects.toMatchObject({ code: svc.ERR_VALIDATION });
      await expect(svc.setAnnotationsBulk(['image:good.png'], {}))
        .rejects.toMatchObject({ code: svc.ERR_VALIDATION });

      expect(atomicWrite).not.toHaveBeenCalled();
    });
  });

  describe('summary projection', () => {
    it('projects compact card fields without note text or others arrays when summary is true', async () => {
      await svc.setAnnotation('image:a.png', { starred: true, rating: 'good', note: 'local note text' });
      await svc.setAnnotation('track:trk-1', { rating: 'bad', note: 'creative note' });
      await svc.mergePeerAnnotations({
        instanceId: 'peer-1',
        authorName: 'Peer',
        annotations: {
          'image:a.png': { starred: false, note: 'peer comment', updatedAt: '2026-01-02T00:00:00.000Z' },
          'video:v1': { starred: false, note: 'peer only note', updatedAt: '2026-01-03T00:00:00.000Z' },
        },
      });

      const summary = await svc.listAnnotations({ kind: ['image', 'video'], summary: true });
      expect(Object.keys(summary).sort()).toEqual(['image:a.png', 'video:v1']);
      expect(summary['image:a.png']).toEqual({
        starred: true,
        rating: 'good',
        hasNote: true,
        updatedAt: expect.any(String),
      });
      expect(summary['image:a.png']).not.toHaveProperty('note');
      expect(summary['image:a.png']).not.toHaveProperty('own');
      expect(summary['image:a.png']).not.toHaveProperty('others');
      expect(summary['video:v1']).toEqual({
        starred: false,
        rating: null,
        hasNote: true,
        updatedAt: null,
      });

      // Default listAnnotations without summary keeps the full { own, others } structure.
      const full = await svc.listAnnotations({ kind: ['image', 'video'] });
      expect(full['image:a.png'].own).toMatchObject({ starred: true, rating: 'good', note: 'local note text' });
      expect(full['image:a.png'].others).toHaveLength(1);
      expect(full['image:a.png'].others[0].note).toBe('peer comment');
    });
  });
});
