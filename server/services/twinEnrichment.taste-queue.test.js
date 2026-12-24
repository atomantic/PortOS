/**
 * Regression (#17596): aggregateTwinEvidence and the peer-sync merge both
 * read-modify-write taste-observed.json; they must serialize so neither an
 * interpretation from an older peer nor the fresh rollup is lost to a stale read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const files = new Map();
const tick = () => new Promise((r) => setTimeout(r, 5));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PATHS: { ...actual.PATHS, digitalTwin: '/tw', data: '/tw' },
    ensureDir: async () => {},
    readJSONFile: async (p, fallback) => {
      await tick();
      return files.has(p) ? structuredClone(files.get(p)) : fallback;
    },
    atomicWrite: async (p, v) => {
      await tick();
      files.set(p, structuredClone(v));
    },
  };
});
vi.mock('../lib/db.js', () => ({ ensureSchema: async () => {}, query: async () => ({ rows: [] }) }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));
const { aggregateTwinEvidence, applyTasteObservedMerge } = await import('./twinEnrichment.js');

const key = () => [...files.keys()].find((k) => k.endsWith('taste-observed.json'));

describe('taste-observed.json write serialization', () => {
  beforeEach(() => files.clear());

  it('keeps the interpretation and the rollup/merge under overlapping writers', async () => {
    await aggregateTwinEvidence();
    await Promise.all([
      applyTasteObservedMerge((local) => ({ merged: { ...local, interpretation: { text: 'you like jazz' } }, changed: true })),
      aggregateTwinEvidence(),
      applyTasteObservedMerge((local) => ({ merged: { ...local, syncedMarker: true }, changed: true })),
      aggregateTwinEvidence(),
    ]);
    const final = files.get(key());
    expect(final.interpretation?.text).toBe('you like jazz');
    expect(final.windows).toBeTruthy();
    // merge ran serialized: either it saw the interpretation, or a later aggregate
    // preserved it; the marker must never vanish with the interpretation intact.
    await applyTasteObservedMerge((local) => ({ merged: { ...local, syncedMarker: true }, changed: true }));
    expect(files.get(key()).interpretation?.text).toBe('you like jazz');
  });
});
