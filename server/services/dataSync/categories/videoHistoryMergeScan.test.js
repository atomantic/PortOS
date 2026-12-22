import { describe, it, expect, vi, afterAll } from 'vitest';
import { mockPathsDataRoot } from '../../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-vidmerge-scan-' });

vi.mock('../../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../../lib/fileUtils.js');
  return makeProxy(actual);
});
vi.mock('../../instances.js', async () => {
  const actual = await vi.importActual('../../instances.js');
  return { ...actual, getPeers: async () => [] };
});

const hosted = vi.hoisted(() => ({ index: {} }));
vi.mock('../../peer/peerHostedMedia.js', async () => {
  const actual = await vi.importActual('../../peer/peerHostedMedia.js');
  return { ...actual, listHostedEntries: async () => hosted.index };
});

const { mutateVideoHistory, loadHistory } = await import('../../videoGen/history.js');
const { mergeVideoRows } = await import('./videoHistory.js');
const { rowOwnerCandidates } = await import('../../../lib/mediaRowOwners.js');

// Counts full walks of the hosted index (Object.keys/entries hit `ownKeys`).
function countingIndex(entries) {
  const counter = { walks: 0 };
  const index = new Proxy(entries, { ownKeys(t) { counter.walks += 1; return Reflect.ownKeys(t); } });
  return { index, counter };
}

describe('mergeVideoRows hosted-index work', () => {
  it('merges one new row over many origin-less rows with a bounded number of index walks', async () => {
    const rows = [];
    const entries = {};
    for (let i = 0; i < 200; i += 1) {
      rows.push({ id: `old-${i}`, filename: `f${i}.mp4`, createdAt: '2026-01-01T00:00:00Z' });
      entries[`video:f${i}.mp4`] = { peerId: 'peer-b' };
    }
    await mutateVideoHistory((h) => { h.push(...rows); return h; }, { stampOrigin: false });
    const { index, counter } = countingIndex(entries);
    hosted.index = index;

    await mergeVideoRows([{ id: 'new-1', filename: 'n.mp4', createdAt: '2026-02-01T00:00:00Z', originInstanceId: 'peer-a' }], { peerId: 'peer-a' });

    expect((await loadHistory()).some((r) => r.id === 'new-1')).toBe(true);
    expect(counter.walks).toBeLessThanOrEqual(1);
  });

  it('still adopts the origin for an authorized sender and refuses an unauthorized one', async () => {
    await mutateVideoHistory((h) => { h.push({ id: 'adopt', filename: 'a.mp4', createdAt: '2026-01-01T00:00:00Z' }, { id: 'claim', filename: 'c.mp4', createdAt: '2026-01-01T00:00:00Z' }); return h; }, { stampOrigin: false });
    hosted.index = { 'video:a.mp4': { peerId: 'peer-a' }, 'video:c.mp4': { peerId: 'peer-z' } };
    await mergeVideoRows([
      { id: 'adopt', filename: 'a.mp4', createdAt: '2026-01-01T00:00:00Z', originInstanceId: 'peer-a' },
      { id: 'claim', filename: 'c.mp4', createdAt: '2026-01-01T00:00:00Z', originInstanceId: 'peer-a' },
    ], { peerId: 'peer-a' });
    const h = await loadHistory();
    expect(h.find((r) => r.id === 'adopt').originInstanceId).toBe('peer-a');
    expect(h.find((r) => r.id === 'claim').originInstanceId).toBeUndefined();
  });
});

describe('rowOwnerCandidates index', () => {
  it('keeps hosted order and de-dupes across kinds sharing a filename, building once per index', () => {
    const { index, counter } = countingIndex({
      'video:x.mp4': { peerId: 'p2' }, 'image:x.mp4': { peerId: 'p1' }, 'audio:x.mp4': { peerId: 'p2' }, 'video:y.mp4': { peerId: 'p9' },
    });
    const row = { filename: 'x.mp4', originInstanceId: 'p0', suppliedByInstanceId: 'p1' };
    expect(rowOwnerCandidates(row, index)).toEqual(['p0', 'p2', 'p1']);
    expect(rowOwnerCandidates({ filename: 'y.mp4' }, index)).toEqual(['p9']);
    expect(counter.walks).toBe(1);
  });
});

afterAll(cleanup);
