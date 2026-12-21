import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { filmChapterCutPlan } from './filmChapterCut.js';
import { planTimelineFinish } from '../videoTimeline/finish.js';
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

it('refuses a cut prepared from a finishing revision that is no longer the saved one, and checks it only when supplied', () => {
  const finished = { ...work, drafts: [{ ...draft, finishing: { revision: 'f9', filmLook: filmLookPreset('polaroid') } }] };
  expect(() => filmChapterCutPlan(finished, body, { ...snapshot, finishingRevision: 'f8', target: 'film' }, history)).toThrow(/finishing changed/);
  expect(() => filmChapterCutPlan(finished, body, { ...snapshot, finishingRevision: null, target: 'film' }, history)).toThrow(/finishing changed/);
  expect(filmChapterCutPlan(finished, body, { ...snapshot, finishingRevision: 'f9', target: 'film' }, history).finishing).toBeDefined();
  expect(filmChapterCutPlan(finished, body, { ...snapshot, target: 'film' }, history).finishing).toBeDefined();
  // No finishing saved yet: a null revision matches, so the first cut is not refused.
  expect(filmChapterCutPlan(work, body, { ...snapshot, finishingRevision: null, target: 'film' }, history)).toBeDefined();
});

it('keeps the Film Look in finishing and each shot look on its own segment', () => {
  const finishing = { revision: 'f1', filmLook: filmLookPreset('kodak-double-x'), shots: {
    room: { filmLook: filmLookPreset('polaroid'), transitionOut: 'vhs-glitch' },
    street: { filmLook: filmLookPreset('super8-trix'), wipeIn: { style: 'iris' } },
  } };
  const finished = { ...work, drafts: [{ ...draft, finishing }] };
  const film = filmChapterCutPlan(finished, body, { ...snapshot, target: 'film' }, history);
  const chapter = filmChapterCutPlan(finished, body, { ...snapshot, target: 'chapter', chapterId: 'travel' }, history);
  expect(film.finishing).toEqual({ filmLook: filmLookPreset('kodak-double-x') });
  expect(film.segments.map(segment => segment.filmLook)).toEqual([filmLookPreset('polaroid'), filmLookPreset('super8-trix')]);
  expect(chapter.segments.map(segment => segment.filmLook)).toEqual([filmLookPreset('super8-trix')]);
  expect(timelineFinishingSchema.parse(chapter.finishing)).toEqual(chapter.finishing);
});

it('leaves finishing off a cut with no film-wide look and keeps an explicit Clean shot look', () => {
  const clean = { revision: 'f2', filmLook: null, shots: { room: { filmLook: filmLookPreset('none') }, street: { transitionIn: 'vhs-glitch' } } };
  const cut = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing: clean }] }, body, { ...snapshot, target: 'film' }, history);
  expect(cut).not.toHaveProperty('finishing');
  expect(filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, history)).not.toHaveProperty('finishing');
  expect(cut.segments[1]).not.toHaveProperty('filmLook');
  // A shot that opts out with Clean keeps its look so the film's look skips it.
  const optOut = { ...clean, filmLook: filmLookPreset('kodak-double-x') };
  const graded = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing: optOut }] }, body, { ...snapshot, target: 'film' }, history);
  expect(graded.segments[0].filmLook).toEqual(filmLookPreset('none'));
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

it('carries a shot\'s cut effect, cut glitches and glitches onto its segment, so a moved shot moves its glitch frame', () => {
  const glitch = { atSec: 1, style: 'shutter' };
  const fade = { style: 'fade-black', enabled: true, overlapSec: 0.5 };
  const shots = { room: { cutEffect: fade, transitionOut: 'vhs-glitch', wipeOut: { style: 'wipe-left' } }, street: { glitches: [glitch], transitionIn: 'vhs-glitch' } };
  const cut = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing: { revision: 'f4', shots } }] }, body, { ...snapshot, target: 'film' }, history);
  expect(cut.segments[0]).toMatchObject({ cutEffect: { style: 'fade-black', enabled: true, overlapSec: 0.5 }, transitionOut: 'vhs-glitch' });
  expect(cut.segments[0]).not.toHaveProperty('wipeOut');
  expect(cut.segments[1]).toMatchObject({ glitches: [glitch], transitionIn: 'vhs-glitch' });
});

it('paints a prepared shot\'s glitch one second into the shot, and the frame moves when the shot is reordered', () => {
  const finishing = { revision: 'f5', shots: { street: { glitches: [{ atSec: 1, style: 'shutter' }] } } };
  const cut = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing }] }, body, { ...snapshot, target: 'film' }, history);
  const lane = cut.segments.map((segment) => ({ ...segment, duration: segment.type === 'still' ? segment.durationSec : segment.outSec - segment.inSec }));
  const glitchFrame = (segments) => Number(planTimelineFinish(segments, { fps: 24, width: 64, height: 36 }).filters.join(',').match(/between\(n,(\d+),/)?.[1]);
  // A 3 s still, then one second into the street shot: frame 96. Reordered, one second into the cut: frame 24.
  expect(glitchFrame(lane)).toBe(96);
  expect(glitchFrame([lane[1], lane[0]])).toBe(24);
});

it('prepares a shot with no effects as a segment with none', () => {
  const cut = filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, history);
  for (const segment of cut.segments) for (const key of ['cutEffect', 'transitionIn', 'transitionOut', 'glitches']) expect(segment).not.toHaveProperty(key);
});

it('places anchored cues at their shots, stops a cue early with a fade, and keeps only the cues inside a chapter', () => {
  const cueDraft = { ...draft, soundtrack: { revision: 'a', tracks: [
    { role: 'score', id: 'c1', filename: 'one.wav', offsetSec: 0, gain: 1, anchorShotId: 'room' },
    { role: 'score', id: 'c2', filename: 'two.wav', offsetSec: 0.5, gain: 0.5, anchorShotId: 'street', endSec: 1 },
    { role: 'effects', id: 'c3', filename: 'boom.wav', offsetSec: 0, gain: 1, anchorShotId: 'street', muted: true },
  ] } };
  const cueWork = { ...work, drafts: [cueDraft] };
  const film = filmChapterCutPlan(cueWork, body, { ...snapshot, target: 'film' }, history);
  expect(film.audio.tracks).toMatchObject([
    { assetFile: 'one.wav', offsetSec: 0, startSec: 0, durationSec: 5 },
    { assetFile: 'two.wav', offsetSec: 0, startSec: 3.5, durationSec: 1, volume: 0.5, fadeOutSec: 0.5 },
  ]);
  expect(film.audioNames).toEqual(['Score', 'Score']);
  const chapter = filmChapterCutPlan(cueWork, body, { ...snapshot, target: 'chapter', chapterId: 'travel' }, history);
  expect(chapter.audio.tracks).toMatchObject([
    { assetFile: 'one.wav', offsetSec: 3, startSec: 0, durationSec: 2 },
    { assetFile: 'two.wav', offsetSec: 0, startSec: 0.5, durationSec: 1, fadeOutSec: 0.5 },
  ]);
});
