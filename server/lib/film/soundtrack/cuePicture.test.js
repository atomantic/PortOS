import { describe, expect, it } from 'vitest';
import { filmCuePicture, filmCuePictureStale } from './cuePicture.js';
import { filmCueSourceSchema } from './cueGenerationValidation.js';
import { filmScript } from '../filmScript.js';

const { scenes } = filmScript(['INT. ROOM - DAY', '[[SHOT a 2s]]', '[[TAKE a.mp4]]', 'One.', '[[SHOT b 2s]]', '[[TAKE b.mp4]]', 'Two.'].join('\n'));
const sourceFor = (finishing) => ({ model: 'seed-audio-1.5', prompt: 'Steps', durationSec: 4, taskId: 'runway-task-1', picture: filmCuePicture(scenes, finishing, 'a', 'b') });
const finishing = (a) => ({ shots: { a } });

describe('cue picture speed and reverse (#25485)', () => {
  it('records nothing new for a normal-speed shot, so an older cue stays current', () => {
    const source = sourceFor(undefined);
    expect(Object.keys(source.picture[0])).toEqual(['shotId', 'take', 'durationSec', 'clipStartSec', 'holdLastFrame', 'mirror']);
    expect(filmCuePictureStale(source, scenes, finishing({ speedFps: 0 }))).toBe(false);
  });

  it.each([{ speedFps: 24 }, { reverse: true }])('marks a cue stale when %o changes, and current again when restored', (change) => {
    const plain = sourceFor(undefined);
    expect(filmCuePictureStale(plain, scenes, finishing(change))).toBe(true);
    expect(filmCuePictureStale(plain, scenes, undefined)).toBe(false);
    const retimed = sourceFor(finishing(change));
    expect(filmCuePictureStale(retimed, scenes, undefined)).toBe(true);
    expect(filmCuePictureStale(retimed, scenes, finishing(change))).toBe(false);
  });

  it('accepts both old and new cue records through the strict schema', () => {
    for (const source of [sourceFor(undefined), sourceFor(finishing({ speedFps: -12, reverse: true }))]) {
      expect(filmCueSourceSchema.parse(source)).toEqual(source);
    }
  });
});
