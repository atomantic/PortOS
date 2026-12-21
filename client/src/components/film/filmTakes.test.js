import { describe, expect, it } from 'vitest';
import { filmScript, filmShotStatus, setFilmTakeReview } from '../../lib/filmScript.js';
import { failedClipShots, hasUnsavedDefaultTake, shotChoices, shotPosters } from './filmTakes.js';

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
  });
});
