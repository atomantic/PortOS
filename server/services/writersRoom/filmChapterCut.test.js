import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { filmChapterCutPlan } from './filmChapterCut.js';
import { moveFilmTakeFirst } from '../../lib/film/filmScript.js';
import { filmLookPreset } from '../../lib/film/filmLook.js';
import { timelineFinishingSchema } from '../../lib/video/videoTimelineValidation.js';

const body = [
  '[[CHAPTER start | Start]]', 'INT. ROOM', '[[SHOT room 3s]]', '[[TAKE room.png]]', 'Ready.',
  '[[CHAPTER travel | Travel]]', 'EXT. ROAD', '[[SHOT street 2s]]', '[[TAKE walk.mp4]]', 'Walking.',
].join('\n');
const contentHash = createHash('sha256').update(body).digest('hex');
const draft = { id: 'wr-draft-1', contentHash, soundtrack: { revision: 'a', tracks: [
  { filename: 'score.wav', offsetSec: 0, gain: 0.5 },
  { filename: 'dialogue.wav', offsetSec: 4, gain: 0.8 },
  { filename: 'muted.wav', offsetSec: 0, gain: 1, muted: true },
] } };
const work = { title: 'The Journey', activeDraftVersionId: draft.id, drafts: [draft] };
const snapshot = { draftId: draft.id, contentHash, soundtrackRevision: 'a' };
const history = [{ id: 'upload-1234ab56', filename: 'walk.mp4', numFrames: 72, fps: 24 }];

it('prepares all shots in script order or the selected chapter with the soundtrack rebased', () => {
  const film = filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, history);
  const chapter = filmChapterCutPlan(work, body, { ...snapshot, target: 'chapter', chapterId: 'travel' }, history);
  expect(film.segments).toMatchObject([
    { type: 'still', assetFile: 'room.png', durationSec: 3 },
    { type: 'clip', clipId: 'upload-1234ab56', inSec: 0, outSec: 2 },
  ]);
  expect(chapter.segments).toEqual(film.segments.slice(1));
  expect(chapter.audio.tracks).toMatchObject([
    { assetFile: 'score.wav', offsetSec: 3, startSec: 0, durationSec: 2, volume: 0.5 },
    { assetFile: 'dialogue.wav', offsetSec: 0, startSec: 1, durationSec: 1, volume: 0.8 },
  ]);
});

it('fails closed on stale snapshots, unknown chapters and missing or too-short takes', () => {
  expect(() => filmChapterCutPlan(work, body + '\nchanged', { ...snapshot, target: 'film' }, history)).toThrow(/changed/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, soundtrackRevision: 'older', target: 'film' }, history)).toThrow(/changed/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, target: 'chapter', chapterId: 'absent' }, history)).toThrow(/no longer/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, [])).toThrow(/Media History/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, [{ ...history[0], numFrames: 24 }])).toThrow(/longer/);
});

it('carries the Film Look and shot looks onto the cut with shot windows in cut time', () => {
  const finishing = { revision: 'f1', filmLook: filmLookPreset('kodak-double-x'), shots: {
    room: { filmLook: filmLookPreset('polaroid'), transitionOut: 'vhs-glitch' },
    street: { filmLook: filmLookPreset('super8-trix'), wipeIn: { style: 'iris' } },
  } };
  const finished = { ...work, drafts: [{ ...draft, finishing }] };
  const film = filmChapterCutPlan(finished, body, { ...snapshot, target: 'film' }, history);
  const chapter = filmChapterCutPlan(finished, body, { ...snapshot, target: 'chapter', chapterId: 'travel' }, history);
  expect(film.finishing).toEqual({ filmLook: filmLookPreset('kodak-double-x'), scenes: [
    { startSec: 0, endSec: 3, filmLook: filmLookPreset('polaroid') },
    { startSec: 3, endSec: 5, filmLook: filmLookPreset('super8-trix') },
  ] });
  // The chapter cut starts at zero, so its one shot's look covers 0–2 s and nothing of the other shot comes along.
  expect(chapter.finishing.scenes).toEqual([{ startSec: 0, endSec: 2, filmLook: filmLookPreset('super8-trix') }]);
  expect(timelineFinishingSchema.parse(chapter.finishing)).toEqual(chapter.finishing);
});

it('leaves finishing off a cut whose looks change nothing', () => {
  const clean = { revision: 'f2', filmLook: null, shots: { room: { filmLook: filmLookPreset('none') }, street: { transitionIn: 'vhs-glitch' } } };
  const cut = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing: clean }] }, body, { ...snapshot, target: 'film' }, history);
  expect(cut).not.toHaveProperty('finishing');
  expect(filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, history)).not.toHaveProperty('finishing');
  // A shot that opts out with Clean keeps its window so the film's look skips it.
  const optOut = { ...clean, filmLook: filmLookPreset('kodak-double-x') };
  const graded = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing: optOut }] }, body, { ...snapshot, target: 'film' }, history);
  expect(graded.finishing.scenes).toEqual([{ startSec: 0, endSec: 3, filmLook: filmLookPreset('none') }]);
});

it('cuts each shot with the take the director made its default', () => {
  const picked = moveFilmTakeFirst('[[SHOT room 3s]]\n[[TAKE room.png]]\n[[TAKE alt.png]]\nReady.', 'room', 'alt.png');
  const hash = createHash('sha256').update(picked).digest('hex');
  const saved = { ...work, drafts: [{ ...draft, contentHash: hash }] };
  const cut = filmChapterCutPlan(saved, picked, { ...snapshot, contentHash: hash, target: 'film' }, []);
  expect(cut.segments).toMatchObject([{ type: 'still', assetFile: 'alt.png', durationSec: 3 }]);
});

it('gives the cut the film frame as its canvas, defaulting to 16:9 at 1080 and sizing a stills-only cut', () => {
  const still = [
    '[[CHAPTER start | Start]]', 'INT. ROOM', '[[SHOT room 3s]]', '[[TAKE room.png]]', 'Ready.',
  ].join('\n');
  const hash = createHash('sha256').update(still).digest('hex');
  const snap = { draftId: draft.id, contentHash: hash, soundtrackRevision: 'a' };
  const cut = (finishing) => filmChapterCutPlan(
    { ...work, drafts: [{ ...draft, contentHash: hash, finishing }] }, still, { ...snap, target: 'film' }, [],
  );
  expect(cut(undefined).canvas).toEqual({ width: 1920, height: 1080 });
  expect(cut({ revision: 'f', frame: { aspect: '9:16', height: 720 } }).canvas).toEqual({ width: 406, height: 720 });
  expect(cut({ revision: 'f', frame: { aspect: '2.39:1', height: 1080 } }).canvas).toEqual({ width: 2582, height: 1080 });
});

it('cuts the first take that is not rejected and refuses a shot whose takes are all rejected', () => {
  const rejected = [
    'INT. ROOM', '[[SHOT room 3s]]', '[[TAKE walk.mp4 | Walk | rejected]]', '[[TAKE room.png]]', 'Ready.',
  ].join('\n');
  const plan = (text) => filmChapterCutPlan(
    { ...work, drafts: [{ ...draft, contentHash: createHash('sha256').update(text).digest('hex') }] },
    text,
    { ...snapshot, contentHash: createHash('sha256').update(text).digest('hex'), target: 'film' },
    history,
  );
  expect(plan(rejected).segments).toMatchObject([{ type: 'still', assetFile: 'room.png', durationSec: 3 }]);
  expect(() => plan(rejected.replace('[[TAKE room.png]]', '[[TAKE room.png | Room | rejected]]')))
    .toThrow('Shot room has only rejected takes. Approve one or add a take.');
});

it('cuts clips silent from their first frame by default and follows per-shot clip sound and start', () => {
  const plain = filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, history);
  expect(plain.segments[1]).toMatchObject({ type: 'clip', inSec: 0, outSec: 2, volume: 0 });
  const long = [{ ...history[0], numFrames: 240 }];
  const set = (shot) => ({ ...work, drafts: [{ ...draft, finishing: { revision: 'f3', shots: { street: shot } } }] });
  const cut = filmChapterCutPlan(set({ clipVolume: 0.5, clipStartSec: 1.5 }), body, { ...snapshot, target: 'film' }, long);
  expect(cut.segments[1]).toMatchObject({ inSec: 1.5, outSec: 3.5, volume: 0.5 });
  // 72 frames at 24 fps is 3 s: a 2 s shot fits from 0 but not from 1.5.
  expect(() => filmChapterCutPlan(set({ clipStartSec: 1.5 }), body, { ...snapshot, target: 'film' }, history)).toThrow(/longer than its video take/);
});
