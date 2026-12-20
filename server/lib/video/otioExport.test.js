import { expect, it } from 'vitest';
import { buildOtioTimeline } from './otioExport.js';

const at = (value, rate = 24) => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate });
const span = (start, frames, rate = 24) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: at(start, rate), duration: at(frames, rate) });
const song = (startFrame) => ({ label: 'Song master', target: 'media/song-master.wav', frames: 120, availableFrames: 120, startFrame, gapLabel: 'Cold open silence' });

it('keeps the Music Video layout: a cold-open gap then the song master on A1', () => {
  const timeline = buildOtioTimeline({ name: 'Music video rough cut', fps: 24, segments: [{ label: 'Card', frames: 12 }], markers: [{ label: 'Shot 1', frame: 12 }], audioTracks: [{ name: 'A1', clips: [song(12)] }] });
  expect(timeline).toMatchObject({ OTIO_SCHEMA: 'Timeline.1', name: 'Music video rough cut', global_start_time: at(0) });
  const [video, audio] = timeline.tracks.children;
  expect(video.markers[0].marked_range).toEqual(span(12, 0));
  expect(audio).toMatchObject({ name: 'A1', kind: 'Audio' });
  expect(audio.children.map(child => [child.OTIO_SCHEMA, child.name, child.source_range])).toEqual([
    ['Gap.1', 'Cold open silence', span(0, 12)],
    ['Clip.1', 'Song master', span(0, 120)],
  ]);
  expect(buildOtioTimeline({ name: 'x', fps: 24, segments: [], markers: [], audioTracks: [{ name: 'A1', clips: [song(0)] }] }).tracks.children[1].children.map(child => child.OTIO_SCHEMA)).toEqual(['Clip.1']);
});

it('places generic audio tracks with a source in-point and refuses a media reference outside media/', () => {
  const timeline = buildOtioTimeline({ name: 'Film', fps: 24, segments: [], markers: [], audioTracks: [
    { name: 'Score', clips: [{ label: 'Score', target: 'media/audio-1.wav', sourceStart: 48, frames: 72, availableFrames: 480, startFrame: 24 }] },
    { name: 'Dialogue', clips: [] },
  ] });
  const [, score, dialogue] = timeline.tracks.children;
  expect(score.children.map(child => [child.name, child.source_range])).toEqual([['Gap', span(0, 24)], ['Score', span(48, 72)]]);
  expect(score.children[1].media_reference.available_range).toEqual(span(0, 480));
  expect(dialogue.children).toEqual([]);
  expect(() => buildOtioTimeline({ name: 'x', fps: 24, segments: [{ label: 'a', target: '../a.mp4', frames: 1, availableFrames: 1 }], markers: [], audioTracks: [] }))
    .toThrow('Invalid OTIO media reference');
});
