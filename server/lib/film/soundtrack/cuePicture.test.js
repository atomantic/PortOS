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

  it('compares the visible crop across saves, ignoring the generation format and text-only cues', () => {
    const frame = { aspect: '4:3', height: 1080, fit: 'crop' };
    const shots = { b: { framing: { fit: 'fit' } } };
    const source = filmCueSourceSchema.parse(sourceFor({ frame, shots }));
    expect(source.picture[0].crop).toEqual({ aspect: '4:3', x: 50, y: 50 });
    expect(source.picture[1]).not.toHaveProperty('crop');
    expect(filmCuePictureStale(source, scenes, { frame: { ...frame, sourceAspect: '16:9' }, shots })).toBe(false);
    expect(filmCuePictureStale(source, scenes, { frame: { ...frame, aspect: '9:16' }, shots })).toBe(true);
    expect(filmCuePictureStale(source, scenes, { frame, shots: { ...shots, a: { framing: { fit: 'crop', x: 0, y: 50 } } } })).toBe(true);
    expect(filmCuePictureStale({ ...source, pictureDependent: false }, scenes, undefined)).toBe(false);
  });

  it('marks a cue stale when the zoom or the move of its crop changes', () => {
    const framed = (more) => finishing({ framing: { fit: 'crop', x: 50, y: 50, ...more } });
    const zoomed = { zoom: 1.5, to: { x: 20, y: 50, zoom: 2 } };
    const source = filmCueSourceSchema.parse(sourceFor(framed(zoomed)));
    expect(source.picture[0].crop).toEqual({ aspect: '16:9', x: 50, y: 50, ...zoomed });
    expect(filmCuePictureStale(source, scenes, framed(zoomed))).toBe(false);
    for (const change of [{}, { ...zoomed, zoom: 1.6 }, { zoom: 1.5 }, { ...zoomed, to: { x: 20, y: 50, zoom: 2.1 } }]) {
      expect(filmCuePictureStale(source, scenes, framed(change))).toBe(true);
    }
    expect(filmCuePictureStale(sourceFor(framed({})), scenes, framed({ zoom: 1 }))).toBe(false);
  });
});
