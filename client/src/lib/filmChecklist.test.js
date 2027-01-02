import { describe, expect, it } from 'vitest';
import { filmFinishingFingerprint } from '../../../server/lib/film/filmCutStatus.js';
import { filmChecklist, filmCutIsStale } from './filmChecklist.js';

const still = { src: '/data/images/a.png', filename: 'a.png', video: false, review: null };
const clip = { src: '/data/videos/a.mp4', filename: 'a.mp4', video: true, review: null };
const shot = (sceneId, number, takes, extra = {}) => ({ sceneId, number, startSec: (number - 1) * 4, endSec: number * 4, estimated: false, takes, ...extra });
const open = (items) => items.filter((item) => !item.done).map((item) => item.id);
const revision = { id: 'd1', contentHash: 'h1', soundtrack: { revision: 's1' }, finishing: { revision: 'f1' } };
const cut = (extra = {}) => ({ projectId: 'p', draftId: 'd1', contentHash: 'h1', soundtrackRevision: 's1', finishingRevision: 'f1', chapterId: null,
  lastRender: { historyId: 'r1', filename: 'film.mp4' }, ...extra });

describe('filmChecklist', () => {
  it('requires a finishing revision to trust a legacy cut at the same size when a crop is requested', () => {
    const old = cut({ finishingRevision: undefined, canvas: { width: 1920, height: 1080 } });
    expect(filmCutIsStale(old, revision)).toBe(false);
    for (const settings of [{ frame: { fit: 'crop' } }, { shots: { a: { framing: { fit: 'crop', x: 10, y: 50 } } } }]) {
      const active = { ...revision, finishing: { ...revision.finishing, ...settings } };
      expect(filmCutIsStale(old, active)).toBe(true);
      expect(filmCutIsStale(cut(), active)).toBe(false);
    }
  });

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

  it('judges a short clip as the cut does: the shot\'s first usable clip, its start, speed and hold', () => {
    const scenes = [shot('a', 1, [clip, { ...clip, filename: 'b.mp4' }])];
    const short = (finishing, delivered = { 'a.mp4': 3 }) => filmChecklist({ scenes }, {
      revision: { ...revision, finishing: { shots: { a: finishing } } },
      shortfalls: new Map(Object.entries(delivered).map(([file, sec]) => [file, { seconds: { asked: 5, delivered: sec } }])),
    }).find((item) => item.id === 'short').shots.map((item) => item.text);
    expect(short({})).toEqual(['Clip runs 3 s in a 4 s shot']);
    // Half speed needs 2 s, a held last frame covers the rest, and an alternate take does not play.
    expect(short({ speedFps: -12 })).toEqual([]);
    expect(short({ holdLastFrame: true })).toEqual([]);
    expect(short({}, { 'b.mp4': 1 })).toEqual([]);
    // 4.5 s covers the shot, but not from 1 s in or at double speed.
    expect(short({ clipStartSec: 1 }, { 'a.mp4': 4.5 })).toEqual(['Clip runs 3.5 s in a 4 s shot']);
    expect(short({ speedFps: 24 }, { 'a.mp4': 4.5 })).toEqual(['Clip runs 2.25 s in a 4 s shot']);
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

  it('asks for the MP4 itself: a cut alone, or one with an older MP4, leaves the item open (#28730)', () => {
    const scenes = [shot('a', 1, [still])];
    const cutItem = (extra) => filmChecklist({ scenes }, { cuts: [cut(extra)], revision }).find((item) => item.id === 'cut');
    expect(cutItem({ managed: true })).toMatchObject({ label: 'The finished MP4 is current', done: true });
    const stopped = { done: false, detail: 'The last render did not finish. Use Render & export.' };
    expect(cutItem({ managed: true, lastRender: undefined })).toMatchObject(stopped);
    expect(cutItem({ managed: true, lastRender: { historyId: 'r0', olderCut: true } })).toMatchObject(stopped);
    expect(cutItem({ managed: true, lastRender: undefined, activeRenderJobId: 'job' })).toMatchObject({ done: false, detail: 'The MP4 is rendering now.' });
    // A cut prepared by hand was never sent to a render.
    expect(cutItem({ lastRender: undefined })).toMatchObject({ done: false, detail: 'The saved cut has no current MP4 yet. Use Render & export.' });
  });

  it('is open after a setting changed, and done again without a render when it is put back (#28730)', () => {
    const scenes = [shot('a', 1, [still])];
    const finishing = { revision: 'f1', shots: { a: { mirror: true } }, cameras: [] };
    const rendered = cut({ finishingFingerprint: filmFinishingFingerprint(finishing) });
    const openAfter = (change) => open(filmChecklist({ scenes }, { cuts: [rendered], revision: { ...revision, finishing: { ...finishing, revision: 'f2', ...change } } }));
    expect(openAfter({ shots: { a: { mirror: true, speedFps: 12 } } })).toEqual(['cut']);
    expect(openAfter({})).toEqual([]);
    expect(openAfter({ cameras: [{ id: 'cam', name: 'Wide' }], shots: { a: { mirror: true, camera: { setupId: 'cam' } } } })).toEqual([]);
  });

  describe('files that are not here (#28729)', () => {
    const named = (filename, name = filename) => ({ ...clip, filename, name });
    const scenes = ['door', 'hands', 'face', 'sea'].map((id, index) => shot(id, index + 1, [named(`${id}.mp4`, `Take of ${id}`), named('unused.mp4')]));
    const filesItem = (missingFiles, tracks) => filmChecklist({ scenes }, { missingFiles, tracks }).find(({ id }) => id === 'files');

    it('names each shot whose take is missing, and says so when only another machine has it', () => {
      expect(filesItem([{ kind: 'video', filename: 'hands.mp4' }])).toMatchObject({
        done: false, shots: [{ sceneId: 'hands', label: 'Shot 2', text: 'The clip "Take of hands" is missing' }],
      });
      expect(filesItem([{ kind: 'video', filename: 'hands.mp4', elsewhere: true }]).shots[0].text).toBe('The clip "Take of hands" is only on another machine');
      expect(filesItem(scenes.map(({ sceneId }) => ({ kind: 'video', filename: `${sceneId}.mp4` }))).shots.map(({ sceneId }) => sceneId))
        .toEqual(['door', 'hands', 'face', 'sea']);
    });

    it('names a missing sound by its track and opens Soundtrack', () => {
      const tracks = [{ role: 'voiceover', id: 'v1', filename: 'voice.wav' }, { role: 'score', filename: 'score.wav' }];
      expect(filesItem([{ kind: 'music', filename: 'voice.wav' }], tracks)).toMatchObject({
        done: false, shots: [], action: { anchor: 'soundtrack' },
        detail: 'Voiceover: the sound file "voice.wav" is missing. Bring the file back or choose another sound in Soundtrack.',
      });
    });

    it('is done when nothing is missing, or only a file the film no longer plays, and absent while no one looked', () => {
      expect(filesItem([])).toMatchObject({ done: true });
      expect(filesItem([{ kind: 'video', filename: 'unused.mp4' }, { kind: 'music', filename: 'old.wav' }], [])).toMatchObject({ done: true });
      expect(filesItem(undefined)).toBeUndefined();
    });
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
