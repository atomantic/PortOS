import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { filmChapterCutPlan } from './filmChapterCut.js';
import { planTimelineFinish } from '../videoTimeline/finish.js';
import { moveFilmTakeFirst } from '../../lib/film/filmScript.js';
import { filmLookPreset } from '../../lib/film/filmLook.js';
import { timelineFrameBoundaries } from '../../lib/video/videoTimelineSourceSpans.js';
import { timelineFinishingSchema, updateBodySchema } from '../../lib/video/videoTimelineValidation.js';

const body = [
  '[[CHAPTER start | Start]]', 'INT. ROOM', '[[SHOT room 3s]]', '[[TAKE room.png]]', 'Ready.',
  '[[CHAPTER travel | Travel]]', 'EXT. ROAD', '[[SHOT street 2s]]', '[[TAKE walk.mp4]]', 'Walking.',
].join('\n');
const contentHash = createHash('sha256').update(body).digest('hex');
const draft = { id: 'wr-draft-1', contentHash, soundtrack: { revision: 'a', tracks: [
  { filename: 'score.wav', offsetSec: 0, gain: 0.5 },
  { filename: 'dialogue.wav', role: 'dialogue', offsetSec: 4, gain: 0.8 },
  { filename: 'muted.wav', offsetSec: 0, gain: 1, muted: true },
] } };
const work = { title: 'The Journey', activeDraftVersionId: draft.id, drafts: [draft] };
const snapshot = { draftId: draft.id, contentHash, soundtrackRevision: 'a' };
const history = [{ id: 'upload-1234ab56', filename: 'walk.mp4', numFrames: 72, fps: 24 }];

it('shortens the film title, never the version, in a name over 200 characters', () => {
  const long = { ...work, title: 'T'.repeat(300), drafts: [{ ...draft, label: 'Version 3' }] };
  const { name } = filmChapterCutPlan(long, body, { ...snapshot, target: 'chapter', chapterId: 'travel' }, history);
  expect(name).toHaveLength(200);
  expect(name).toMatch(/^T+ · Version 3 · Travel$/);
});

it('prepares all shots in script order or the selected chapter with the soundtrack rebased', () => {
  const film = filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, history);
  const chapter = filmChapterCutPlan(work, body, { ...snapshot, target: 'chapter', chapterId: 'travel' }, history);
  expect(film.segments).toMatchObject([
    { type: 'still', assetFile: 'room.png', durationSec: 3 },
    { type: 'clip', clipId: 'upload-1234ab56', inSec: 0, outSec: 2 },
  ]);
  expect(chapter.segments).toEqual(film.segments.slice(1));
  expect(chapter.audio.tracks).toMatchObject([
    { assetFile: 'score.wav', label: 'Music', offsetSec: 3, startSec: 0, durationSec: 2, volume: 0.5 },
    { assetFile: 'dialogue.wav', label: 'Dialogue', offsetSec: 0, startSec: 1, durationSec: 1, volume: 0.8 },
  ]);
});

it('fails closed on stale snapshots, unknown chapters and missing or too-short takes', () => {
  expect(() => filmChapterCutPlan(work, body + '\nchanged', { ...snapshot, target: 'film' }, history)).toThrow(/changed/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, soundtrackRevision: 'older', target: 'film' }, history)).toThrow(/changed/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, target: 'chapter', chapterId: 'absent' }, history)).toThrow(/no longer/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, [])).toThrow(/Media History/);
  expect(() => filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, [{ ...history[0], numFrames: 24 }])).toThrow(/Shot street's clip is 1 s short/);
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
  expect(() => filmChapterCutPlan(set({ clipStartSec: 1.5 }), body, { ...snapshot, target: 'film' }, history)).toThrow(/Shot street's clip is 0\.5 s short \(starts at 1\.5 s, take is 3 s, shot is 2 s\)\. Tick Hold last frame, move Start clip at earlier, shorten the shot or choose a longer take\./);
});

const heldWork = (shot) => ({ ...work, drafts: [{ ...draft, finishing: { revision: 'f5', shots: { street: shot } } }] });

it('refuses every short shot together by shot id, listing the ids the one-click hold offer needs', () => {
  const two = [
    '[[SHOT one 2s]]', '[[TAKE walk.mp4]]', 'A.', '[[SHOT two 2s]]', '[[TAKE walk.mp4]]', 'B.',
  ].join('\n');
  const hash = createHash('sha256').update(two).digest('hex');
  const short = [{ ...history[0], numFrames: 24 }];
  const run = () => filmChapterCutPlan({ ...work, drafts: [{ ...draft, contentHash: hash }] }, two, { ...snapshot, contentHash: hash, target: 'film' }, short);
  expect(run).toThrow(/Shot one's clip is 1 s short .* 1 more shot has the same problem/);
  expect(run).toThrow(expect.objectContaining({ context: { shortShotIds: ['one', 'two'] } }));
});

it('holds the last frame of a short take for the shortfall instead of refusing, and only for that shot', () => {
  const cut = filmChapterCutPlan(heldWork({ holdLastFrame: true, clipStartSec: 1.5 }), body, { ...snapshot, target: 'film' }, history);
  // The take is 3 s, the clip starts at 1.5 s and the shot is 2 s: play to the take's end, hold the last 0.5 s.
  expect(cut.segments[1]).toMatchObject({ type: 'clip', inSec: 1.5, outSec: 3, holdSec: 0.5 });
  expect(cut.held).toEqual([1]);
  expect(cut.shotIds).toEqual(['room', 'street']);
  // A take that is long enough plays plainly even with the flag on.
  const long = filmChapterCutPlan(heldWork({ holdLastFrame: true }), body, { ...snapshot, target: 'film' }, history);
  expect(long.segments[1]).toMatchObject({ inSec: 0, outSec: 2 });
  expect(long.segments[1]).not.toHaveProperty('holdSec');
});

it('refuses a held shot whose clip start leaves nothing of the take or whose shortfall exceeds a hold', () => {
  expect(() => filmChapterCutPlan(heldWork({ holdLastFrame: true, clipStartSec: 3 }), body, { ...snapshot, target: 'film' }, history))
    .toThrow(/Shot street's clip starts at 3 s but its take is only 3 s/);
  const slow = '[[SHOT street 45s]]\n[[TAKE walk.mp4]]\nWalking.';
  const hash = createHash('sha256').update(slow).digest('hex');
  expect(() => filmChapterCutPlan({ ...heldWork({ holdLastFrame: true }), drafts: [{ ...heldWork({ holdLastFrame: true }).drafts[0], contentHash: hash }] }, slow, { ...snapshot, contentHash: hash, target: 'film' }, history))
    .toThrow(/more than the 30 s a hold can cover/);
});

// The cut effects of a prepared lane, on the frames a 24 fps render cuts at.
const finishPlan = (segments) => planTimelineFinish(segments, {
  bounds: timelineFrameBoundaries(segments.map((segment) => segment.durationSec ?? segment.outSec - segment.inSec), 24), fps: 24, width: 320, height: 180,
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

it('keeps independent glitch windows on the correct sides of the prepared cut', () => {
  const transitionOutPlacement = { x: -25, width: 50 };
  const transitionInPlacement = { y: 25, height: 50 };
  const shots = {
    room: { transitionOut: 'shutter', transitionOutPlacement },
    street: { transitionIn: 'camera-flash', transitionInPlacement },
  };
  const cut = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing: { revision: 'f4', shots } }] }, body, { ...snapshot, target: 'film' }, history);
  expect(cut.segments[0]).toMatchObject({ transitionOutPlacement });
  expect(cut.segments[1]).toMatchObject({ transitionInPlacement });
  // The outgoing shot owns a shared cut.
  expect(finishPlan(cut.segments).filters.join(',')).toContain('crop=160:180:0:0');
});

it('paints a prepared shot\'s glitch one second into the shot, and the frame moves when the shot is reordered', () => {
  const finishing = { revision: 'f5', shots: { street: { glitches: [{ atSec: 1, style: 'shutter' }] } } };
  const cut = filmChapterCutPlan({ ...work, drafts: [{ ...draft, finishing }] }, body, { ...snapshot, target: 'film' }, history);
  const lane = cut.segments;
  const glitchFrame = (segments) => Number(finishPlan(segments).filters.join(',').match(/between\(n,(\d+),/)?.[1]);
  // A 3 s still, then one second into the street shot: frame 96. Reordered, one second into the cut: frame 24.
  expect(glitchFrame(lane)).toBe(96);
  expect(glitchFrame([lane[1], lane[0]])).toBe(24);
});

it('prepares a shot with no effects as a segment with none', () => {
  const cut = filmChapterCutPlan(work, body, { ...snapshot, target: 'film' }, history);
  for (const segment of cut.segments) for (const key of ['cutEffect', 'transitionIn', 'transitionOut', 'wipeIn', 'wipeOut', 'glitches']) expect(segment).not.toHaveProperty(key);
});

it('keeps both wipe choices through a timeline edit and plays the outgoing choice only on a real cut', () => {
  const wipeOut = { style: 'sync-roll', lengthSec: 0.75 };
  const wipeIn = { style: 'iris', color: '#FF8844' };
  const shots = { room: { wipeOut }, street: { wipeIn } };
  const finished = { ...work, drafts: [{ ...draft, finishing: { revision: 'f6', shots } }] };
  const { segments } = filmChapterCutPlan(finished, body, { ...snapshot, target: 'film' }, history);
  const saved = updateBodySchema.parse({ segments }).segments;
  expect(saved).toMatchObject([{ type: 'still', wipeOut }, { type: 'clip', wipeIn }]);
  const [room, street] = saved;
  expect(finishPlan([room, street]).wipes).toMatchObject([{ style: 'sync-roll', frames: 18, cutFrame: 72 }]);
  expect(finishPlan([street]).wipes).toBeUndefined();
  expect(() => updateBodySchema.parse({ segments: [{ ...street, wipeIn: { ...wipeIn, lengthSec: 4 } }] })).toThrow();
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

it('uses the output viewport for whole films and silent cue references, preserving shot overrides', () => {
  const frame = { aspect: '9:16', height: 1920, sourceAspect: '16:9', fit: 'crop' };
  const framing = { fit: 'crop', x: 100, y: 50 };
  const shots = { street: { framing, mirror: true, transitionIn: 'vhs-glitch' } };
  const finished = { ...work, drafts: [{ ...draft, finishing: { frame, shots } }] };
  const film = filmChapterCutPlan(finished, body, { ...snapshot, target: 'film' }, history);
  expect(film.canvas).toEqual({ width: 1080, height: 1920 });
  expect(film.segments).toMatchObject([
    { type: 'still', crop: { x: 50, y: 50 } },
    { type: 'clip', crop: { x: 100, y: 50 }, mirror: true, transitionIn: 'vhs-glitch' },
  ]);
  const range = { startShotId: 'room', endShotId: 'street' };
  const reference = filmChapterCutPlan(finished, body, { ...snapshot, range }, history);
  expect(reference.segments.map(seg => seg.crop)).toEqual(film.segments.map(seg => seg.crop));
  expect(reference.segments[1].mirror).toBe(true);
  expect(reference.segments[1]).not.toHaveProperty('transitionIn');
  expect(reference.audio.tracks).toEqual([]);
});

it('carries a shot\'s Mirror onto its segment and leaves unmirrored shots unchanged', () => {
  const long = [{ ...history[0], numFrames: 240 }];
  const cut = filmChapterCutPlan(heldWork({ mirror: true }), body, { ...snapshot, target: 'film' }, long);
  expect(cut.segments[1]).toMatchObject({ type: 'clip', mirror: true });
  expect(cut.segments[0]).not.toHaveProperty('mirror');
  const plain = filmChapterCutPlan(heldWork({ mirror: false }), body, { ...snapshot, target: 'film' }, long);
  expect(plain.segments[1]).not.toHaveProperty('mirror');
});

it('carries a shot\'s speedFps and reverse onto its segment and scales source trim by speed rate', () => {
  const long = [{ ...history[0], numFrames: 480 }];
  // Shot b is 2s; at +12 fps (1.5x) starting at 1s it needs 3s of source -> outSec 4.
  const cut = filmChapterCutPlan(heldWork({ clipStartSec: 1, speedFps: 12, reverse: true }), body, { ...snapshot, target: 'film' }, long);
  expect(cut.segments[1]).toMatchObject({ type: 'clip', inSec: 1, outSec: 4, speedFps: 12, reverse: true });
});
