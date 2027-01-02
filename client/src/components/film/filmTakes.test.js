import { describe, expect, it } from 'vitest';
import { approveFilmTake, filmScript, filmShotStatus, setFilmTakeReview } from '../../lib/filmScript.js';
import { failedClipShots, hasUnsavedDefaultTake, shotChoices, shotEdgePosters, shotPicture, shotPosters } from './filmTakes.js';

const body = ['EXT. PIER', '[[SHOT pier 4s]]', '[[TAKE first.png]]', '[[TAKE second.png]]', 'Rain.'].join('\n');
const shotOf = (text) => filmScript(text).scenes[0];

function reject(text, filename) {
  const saved = shotOf(text).takes.find((item) => item.filename === filename);
  return setFilmTakeReview(text, saved, 'rejected');
}

describe('a rejected take is not the one the film uses', () => {
  it('shows the next take on the stage and rail once the first is rejected, and the status agrees', () => {
    const shot = shotOf(reject(body, 'first.png'));
    expect(shotChoices(shot, {}).map((item) => item.filename)).toEqual(['second.png', 'first.png']);
    expect(shotPosters([shot], shot, shotChoices(shot, {})[0], shotChoices(shot, {})[0].src).get('pier')).toBe(shot.takes[1].src);
    expect(shotPosters([shot], null, null, '').get('pier')).toBe(shot.takes[1].src);
    expect(filmShotStatus(shot)).toBe('still');
    expect(hasUnsavedDefaultTake([shot], {})).toBe(false);
  });

  it('keeps script order and shows no poster when every take is rejected', () => {
    const shot = shotOf(reject(reject(body, 'first.png'), 'second.png'));
    expect(shotChoices(shot, {}).map((item) => item.filename)).toEqual(['first.png', 'second.png']);
    expect(shotPosters([shot], shot, shotChoices(shot, {})[0], shotChoices(shot, {})[0].src).has('pier')).toBe(false);
    expect(filmShotStatus(shot)).toBe('none');
    expect(hasUnsavedDefaultTake([shot], {})).toBe(false);
  });

  it('lists auditions first and flags a different take on screen as unsaved', () => {
    const shot = shotOf(reject(body, 'first.png'));
    const audition = { file: new Blob(['x']), name: 'try' };
    expect(shotChoices(shot, { pier: [audition] })[0]).toBe(audition);
    expect(hasUnsavedDefaultTake([shot], { pier: [audition] })).toBe(true);
    expect(hasUnsavedDefaultTake([shot], { pier: [{ src: shot.takes[1].src }] })).toBe(false);
    expect(hasUnsavedDefaultTake([shot], { pier: [{ src: shot.takes[0].src }] })).toBe(true);
  });
});

describe('a failed clip on a shot whose only clip take was rejected', () => {
  it('still counts as a failed clip so it can be retried', () => {
    const clipBody = ['EXT. PIER', '[[SHOT pier 4s]]', '[[TAKE first.png]]', '[[TAKE clip.mp4 | Video Gen clip]]', 'Rain.'].join('\n');
    const shot = shotOf(reject(clipBody, 'clip.mp4'));
    const failed = new Map([['pier', { status: 'failed', jobId: 'job-1' }]]);
    expect([...failedClipShots([shot], new Set(), failed).keys()]).toEqual(['pier']);
    const usable = shotOf(clipBody);
    expect([...failedClipShots([usable], new Set(), failed).keys()]).toEqual([]);
    // A failed extension is not a clip to retry, whatever its source take became (#27771).
    expect([...failedClipShots([shot], new Set(), new Map([['pier', { status: 'failed', jobId: 'job-2', extension: true }]])).keys()]).toEqual([]);
  });
});

describe('a shot whose only takes are clips', () => {
  const clipBody = ['EXT. PIER', '[[SHOT pier 4s]]', '[[TAKE pier-1.mp4 | Video Gen clip]]', '[[TAKE pier-2.mp4 | Video Gen clip]]', 'Rain.'].join('\n');

  it('shows the poster frame of its first clip on the rail', () => {
    const shot = shotOf(clipBody);
    expect(shotPosters([shot], null, null, '').get('pier')).toBe('/data/video-thumbnails/pier-1.jpg');
    expect(shotPicture(shot)).toBe('/data/video-thumbnails/pier-1.jpg');
  });

  it('keeps a still ahead of a clip when the shot has both', () => {
    const shot = shotOf(['EXT. PIER', '[[SHOT pier 4s]]', '[[TAKE pier-1.mp4 | Video Gen clip]]', '[[TAKE first.png]]', 'Rain.'].join('\n'));
    expect(shotPicture(shot, { clipStartSec: 3 })).toBe(shot.takes[1].src);
  });

  it('never uses a rejected clip as the picture', () => {
    const shot = shotOf(reject(clipBody, 'pier-1.mp4'));
    expect(shotPicture(shot)).toBe('/data/video-thumbnails/pier-2.jpg');
    expect(shotPicture(shotOf(reject(reject(clipBody, 'pier-1.mp4'), 'pier-2.mp4')))).toBeNull();
  });

  it('moves to the next clip when a poster frame is known not to load', () => {
    const shot = shotOf(clipBody);
    expect(shotPicture(shot, { failed: ['/data/video-thumbnails/pier-1.jpg'] })).toBe('/data/video-thumbnails/pier-2.jpg');
  });

  it('gives shots sharing a clip their own start frames and uses the shown clip for an audition', () => {
    const shot = shotOf(clipBody);
    const other = { ...shot, sceneId: 'other' };
    expect([...shotPosters([shot, other], shot, shot.takes[1], shot.takes[1].src, { pier: 1.26, other: 4.8 })]).toEqual([
      ['pier', '/data/video-poster-thumbnails/pier-2.at-13.webp'],
      ['other', '/data/video-poster-thumbnails/pier-1.at-48.webp'],
    ]);
    expect(shotPicture(shot, { clipStartSec: 1.26, failed: ['/data/video-poster-thumbnails/pier-1.at-13.webp'] }))
      .toBe('/data/video-thumbnails/pier-1.jpg');
  });

  // The server cuts a frame at a requested time out of an MP4 only. Any other file has just its stored poster.
  it.each([
    ['pier.mp4', '/data/video-poster-thumbnails/pier.at-15.webp', '/data/video-poster-thumbnails/pier.at-54.webp'],
    ['pier.MP4', '/data/video-poster-thumbnails/pier.at-15.webp', '/data/video-poster-thumbnails/pier.at-54.webp'],
    ['pier.webm', '/data/video-thumbnails/pier.jpg', '/data/video-thumbnails/pier.jpg'],
    ['pier.mov', '/data/video-thumbnails/pier.jpg', '/data/video-thumbnails/pier.jpg'],
  ])('asks for the frames at both cuts of %s only when the server can make them', (file, first, last) => {
    const shot = { ...shotOf(`[[SHOT pier 4s]]\n[[TAKE ${file}]]\nRain.`), clipStartSec: 1.5 };
    const edges = shotEdgePosters([shot], null, null, '');
    expect([edges.first.get('pier'), edges.last.get('pier')]).toEqual([first, last]);
  });

  // A shot often starts right at a camera cut of its take. Just before it, and past the shot's last frame, is another picture.
  it.each([
    ['a shot', { clipStartSec: 1.26 }, 13, 52],
    ['a shot that starts on a tenth', { clipStartSec: 1.2 }, 12, 51],
    ['a reversed shot', { clipStartSec: 1.26, reverse: true }, 52, 13],
    ['a shot that starts on the last frame of its file', { clipStartSec: 9.98 }, 99, 99],
    ['a reversed shot that ends there', { clipStartSec: 9.98, reverse: true }, 99, 99],
  ])('keeps the pictures at both cuts inside what %s plays', (_, finish, first, last) => {
    const shot = { ...shotOf('[[SHOT pier 4s]]\n[[TAKE pier.mp4]]\nRain.'), ...finish };
    const edges = shotEdgePosters([shot], null, null, '', new Map([['pier.mp4', 10]]));
    expect([edges.first.get('pier'), edges.last.get('pier')]).toEqual([first, last].map((tenths) => `/data/video-poster-thumbnails/pier.at-${tenths}.webp`));
  });

  // The stored poster is a picture from the middle of the clip.
  it.each([
    ['pier.mp4', '/data/video-poster-thumbnails/pier.at-0.webp'],
    ['pier.webm', '/data/video-thumbnails/pier.jpg'],
  ])('shows the start of %s at a cut, and its stored poster on the rail and in the library', (file, atCut) => {
    const shot = shotOf(`[[SHOT pier 4s]]\n[[TAKE ${file}]]\nRain.`);
    expect(shotEdgePosters([shot], null, null, '').first.get('pier')).toBe(atCut);
    expect(shotEdgePosters([{ ...shot, reverse: true }], null, null, '').last.get('pier')).toBe(atCut);
    expect(shotPosters([shot], null, null, '', { pier: 0 }).get('pier')).toBe('/data/video-thumbnails/pier.jpg');
    expect(shotPicture(shot, { clipStartSec: 0 })).toBe('/data/video-thumbnails/pier.jpg');
  });
});

describe('rail posters follow the cut rather than the source still', () => {
  const mixed = ['EXT. PIER', '[[SHOT pier 4s]]', '[[TAKE source.png]]',
    '[[TAKE older.mp4 | Video Gen clip]]', '[[TAKE selected.mp4 | Video Gen clip]]', 'Rain.'].join('\n');

  it('shows the newly approved clip on an open or inactive shot without rejecting the approved still', () => {
    const still = shotOf(mixed).takes[0];
    const withApprovedStill = approveFilmTake(mixed, shotOf(mixed), still);
    const clip = shotOf(withApprovedStill).takes.find(item => item.filename === 'selected.mp4');
    const shot = shotOf(approveFilmTake(withApprovedStill, shotOf(withApprovedStill), clip));
    const inCut = shotChoices(shot, {})[0];
    expect(inCut.filename).toBe('selected.mp4');
    expect(shot.takes.find(item => item.filename === 'source.png').review).toBe('approved');
    expect(shotPosters([shot], shot, inCut, inCut.src).get('pier')).toBe('/data/video-thumbnails/selected.jpg');
    expect(shotPosters([shot], null, null, '').get('pier')).toBe('/data/video-thumbnails/selected.jpg');
    expect(shotPosters([shot], null, null, '', { pier: 2.4 }).get('pier')).toBe('/data/video-poster-thumbnails/selected.at-24.webp');
    // The library's still-first cover remains available as before.
    expect(shotPicture(shot)).toBe('/data/images/source.png');
  });

  it('shows the currently previewed clip at zero or a trimmed start, retaining the source still when it is in the cut', () => {
    const shot = shotOf(mixed);
    const clip = shot.takes.find(item => item.filename === 'selected.mp4');
    expect(shotPosters([shot], shot, clip, clip.src).get('pier')).toBe('/data/video-thumbnails/selected.jpg');
    expect(shotPosters([shot], shot, clip, clip.src, { pier: 1.26 }).get('pier')).toBe('/data/video-poster-thumbnails/selected.at-13.webp');
    expect(shotPosters([shot], null, null, '').get('pier')).toBe('/data/images/source.png');
    expect(shotPosters([shot], shot, shot.takes[0], shot.takes[0].src).get('pier')).toBe('/data/images/source.png');
  });
});
