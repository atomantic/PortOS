import { describe, expect, it } from 'vitest';
import { filmChecklist, filmCutIsStale } from './filmChecklist.js';

const still = { src: '/data/images/a.png', filename: 'a.png', video: false, review: null };
const clip = { src: '/data/videos/a.mp4', filename: 'a.mp4', video: true, review: null };
const shot = (sceneId, number, takes, extra = {}) => ({ sceneId, number, startSec: (number - 1) * 4, endSec: number * 4, estimated: false, takes, ...extra });
const open = (items) => items.filter((item) => !item.done).map((item) => item.id);
const revision = { id: 'd1', contentHash: 'h1', soundtrack: { revision: 's1' }, finishing: { revision: 'f1' } };
const cut = (extra = {}) => ({ projectId: 'p', draftId: 'd1', contentHash: 'h1', soundtrackRevision: 's1', finishingRevision: 'f1', chapterId: null, ...extra });

describe('filmChecklist', () => {
  it('names the shots behind each open item and calls a finished film ready', () => {
    const scenes = [shot('a', 1, [still, clip]), shot('b', 2, []), shot('c', 3, []), shot('d', 4, [still, { ...clip, filename: 'd.mp4' }])];
    const items = filmChecklist({ scenes }, { voiceStatus: 'stale', cuts: [cut()], revision,
      shortfalls: new Map([['a.mp4', { seconds: { asked: 4, delivered: 2 } }]]) });
    expect(open(items)).toEqual(['pictures', 'short', 'dialogue']);
    expect(items.find((i) => i.id === 'pictures').shots.map((s) => s.sceneId)).toEqual(['b', 'c']);
    expect(items.find((i) => i.id === 'short').shots).toEqual([expect.objectContaining({ sceneId: 'a', text: 'Clip runs 2 s in a 4 s shot' })]);

    const done = filmChecklist({ scenes: [shot('a', 1, [still, clip])] }, { voiceStatus: 'current', cuts: [cut()], revision });
    expect(open(done)).toEqual([]);
  });

  it('asks for clips only once the film has one, and lists provisional lengths', () => {
    const stillsOnly = filmChecklist({ scenes: [shot('a', 1, [still], { estimated: true })] }, {});
    expect(stillsOnly.some((i) => i.id === 'clips')).toBe(false);
    expect(stillsOnly.find((i) => i.id === 'lengths').shots).toHaveLength(1);
    const mixed = filmChecklist({ scenes: [shot('a', 1, [still, clip]), shot('b', 2, [still])] }, {});
    expect(mixed.find((i) => i.id === 'clips').shots.map((s) => s.sceneId)).toEqual(['b']);
  });

  it('reports failed renders and never judges an unloaded cut list or unknown voice status', () => {
    const scenes = [shot('a', 1, [])];
    const items = filmChecklist({ scenes }, { failed: { stills: new Map([['a', { error: 'no credit' }]]), clips: new Map() } });
    expect(items.find((i) => i.id === 'failed').shots[0].text).toBe('The still failed: no credit');
    expect(items.some((i) => i.id === 'cut')).toBe(false);
    expect(items.find((i) => i.id === 'dialogue').done).toBe(true);
  });

  it('ignores a cut list that is not an array', () => {
    expect(filmChecklist({ scenes: [shot('a', 1, [still])] }, { cuts: { id: 'work' }, revision }).some((i) => i.id === 'cut')).toBe(false);
  });

  it('treats a stale or chapter-only cut list as no current cut', () => {
    const scenes = [shot('a', 1, [still])];
    expect(open(filmChecklist({ scenes }, { cuts: [cut({ contentHash: 'old' })], revision }))).toEqual(['cut']);
    expect(open(filmChecklist({ scenes }, { cuts: [cut({ chapterId: 'ch1' })], revision }))).toEqual(['cut']);
    expect(filmCutIsStale(cut(), revision)).toBe(false);
    // New version copies the body and revisions under a new draft id; the cut still matches.
    expect(filmCutIsStale(cut({ draftId: 'd0' }), revision)).toBe(false);
    expect(filmCutIsStale(cut({ contentHash: 'old' }), revision)).toBe(true);
  });
});
