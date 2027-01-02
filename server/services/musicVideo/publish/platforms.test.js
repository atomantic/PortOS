/**
 * Where the director posts (#9287): platforms are opt-in, the account check
 * only fires when both sides are known, and post ratings roll up per platform.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';
import { vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS } from '../../../lib/fileUtils.js';

vi.mock('../../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-platforms-'),
}));

const { getPublishPlatforms, updatePublishPlatforms, assertAccount, assertPlatformEnabled, publishHistory, uniqueReleaseReceipts } = await import('./platforms.js');

afterAll(() => cleanupTempDataRoots());

describe('publishing platforms (#9287)', () => {
  it('remembers the DistroKid checkbox preference independently of release answers', async () => {
    expect((await getPublishPlatforms()).distrokid.fillMandatoryChecks).toBe(false);
    await updatePublishPlatforms({ distrokid: { fillMandatoryChecks: true } });
    expect((await getPublishPlatforms()).distrokid.fillMandatoryChecks).toBe(true);
    await updatePublishPlatforms({ distrokid: { fillMandatoryChecks: false } });
    expect((await getPublishPlatforms()).distrokid.fillMandatoryChecks).toBe(false);
  });

  it('starts with every platform off and saves toggles and accounts', async () => {
    const initial = await getPublishPlatforms();
    expect(Object.values(initial).every((p) => p.enabled === false && p.account === null)).toBe(true);
    const saved = await updatePublishPlatforms({ x: { enabled: true, account: '@antic' }, reddit: { enabled: false }, myspace: { enabled: true } });
    expect(saved.x).toEqual({ enabled: true, account: 'antic' });
    expect(saved.myspace).toBeUndefined();
    expect((await getPublishPlatforms()).x).toEqual({ enabled: true, account: 'antic' });
    expect((await updatePublishPlatforms({ x: { account: '' } })).x).toEqual({ enabled: true, account: null });
  });

  it('keeps the DistroKid answers that repeat across releases, one at a time, and forgets a cleared one', async () => {
    expect((await getPublishPlatforms()).distrokid.defaults).toEqual({});
    await updatePublishPlatforms({ distrokid: { defaults: { songwriterFirst: ' Alice ', language: 'Spanish' } } });
    const saved = await updatePublishPlatforms({ distrokid: { defaults: { songwriterLast: 'Example', language: null, newArtistProfile: true } } });
    expect(saved.distrokid.defaults).toEqual({ songwriterFirst: 'Alice', songwriterLast: 'Example' });
    expect((await getPublishPlatforms()).distrokid.defaults).toEqual({ songwriterFirst: 'Alice', songwriterLast: 'Example' });
    expect(saved.x).not.toHaveProperty('defaults');
  });

  it('refuses disabled platforms and a known-wrong account only', () => {
    expect(() => assertPlatformEnabled({ x: { enabled: false } }, 'x')).toThrow(expect.objectContaining({ code: 'PUBLISH_PLATFORM_DISABLED' }));
    expect(() => assertPlatformEnabled({ x: { enabled: true } }, 'x')).not.toThrow();
    const platforms = { x: { enabled: true, account: 'antic' }, tiktok: { enabled: true, account: null } };
    expect(() => assertAccount(platforms, 'x', 'other')).toThrow(expect.objectContaining({ code: 'PUBLISH_WRONG_ACCOUNT' }));
    expect(() => assertAccount(platforms, 'x', '@ANTIC')).not.toThrow();
    expect(() => assertAccount(platforms, 'x', null)).not.toThrow(); // the adapter can't tell
    expect(() => assertAccount(platforms, 'tiktok', 'anyone')).not.toThrow(); // no account configured
  });

  it('deduplicates inherited version receipts regardless of row order, preserving the newest rating', async () => {
    const old = { url: 'https://example.org/posted', postedAt: '2026-01-01', ratedAt: '2026-01-02', reception: 'poor' };
    const original = { id: 'legacy', name: 'Original', posts: { youtube: old } };
    const canonical = { id: 'owner', name: 'Current', posts: { youtube: { ...old, ratedAt: '2026-01-03', reception: 'good' } }, inherited: 'legacy',
      versions: [{ name: 'Older', publishKit: { posts: { youtube: { url: 'https://example.org/older', postedAt: '2025-01-01' } } } }] };
    for (const rows of [[original, canonical], [canonical, original]]) {
      const history = await publishHistory(uniqueReleaseReceipts(rows));
      expect(history.youtube).toMatchObject({ posts: 2, good: 1, poor: 0 });
    }
  });

  it('rolls post ratings up per platform, newest notes first', async () => {
    const history = await publishHistory([
      { name: 'Song A', publishKit: { posts: { reddit: { url: 'u', reception: 'poor', notes: 'downvoted', ratedAt: '2026-01-01' }, x: { url: 'u', reception: 'good', ratedAt: '2026-01-02' } } } },
      { name: 'Song B', publishKit: { posts: { reddit: { url: 'u', reception: 'mixed', notes: 'a few comments', ratedAt: '2026-02-01' }, youtube: { url: 'u' } } } },
      { name: 'Unposted rating', publishKit: { posts: { reddit: { reception: 'good' } } } },
      { name: 'No kit' },
    ]);
    expect(history.reddit).toMatchObject({ posts: 2, poor: 1, mixed: 1, good: 0 });
    expect(history.reddit.notes.map((n) => n.notes)).toEqual(['a few comments', 'downvoted']);
    expect(history.youtube).toMatchObject({ posts: 1, notes: [] });
    expect(history.x.good).toBe(1);
  });
});

describe('publishHistory reads post fields only', () => {
  it('rolls up posts from the publishPosts projection, never whole project records', async () => {
    const projects = await import('../projects/projects.js');
    const listProjects = vi.spyOn(projects, 'listProjects');
    const posted = await projects.createProject({ name: 'Posted video' });
    await projects.createProject({ name: 'No posts' });
    const stored = JSON.parse(readFileSync(join(PATHS.data, 'music-video-projects.json'), 'utf8'));
    stored.find((p) => p.id === posted.id).publishKit = { posts: { x: { reception: 'good', notes: 'Landed', postedAt: '2026-01-02T00:00:00.000Z' } } };
    writeFileSync(join(PATHS.data, 'music-video-projects.json'), JSON.stringify(stored));
    const history = await publishHistory();
    expect(history.x).toMatchObject({ posts: 1, good: 1 });
    expect(history.x.notes).toEqual([{ project: 'Posted video', reception: 'good', notes: 'Landed', at: '2026-01-02T00:00:00.000Z' }]);
    expect(listProjects).not.toHaveBeenCalled();
  });
});
