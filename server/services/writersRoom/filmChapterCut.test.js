import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { filmChapterCutPlan } from './filmChapterCut.js';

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
