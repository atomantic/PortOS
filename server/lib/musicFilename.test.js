import { describe, expect, it } from 'vitest';
import { fittedScoreFilename, fittedScoreName, isSafeMusicFilename } from './musicFilename.js';

const HASH = '0123456789abcdef0123456789abcdef';

describe('fitted score file names', () => {
  it.each([
    ['Evening Theme', 'music-fit-Evening-Theme-24000-0123456789abcdef.wav', 'Evening Theme · fitted'],
    ['../夜: Act 2', 'music-fit-夜-Act-2-24000-0123456789abcdef.wav', '夜 Act 2 · fitted'],
    ['', 'music-fit-24000-0123456789abcdef.wav', 'Score · fitted'],
    [undefined, 'music-fit-24000-0123456789abcdef.wav', 'Score · fitted'],
  ])('keep the title and length of %j', (title, filename, name) => {
    expect(fittedScoreFilename(title, 24, HASH)).toBe(filename);
    expect(isSafeMusicFilename(filename)).toBe(true);
    expect(fittedScoreName(filename)).toEqual({ title: name, durationSec: 24 });
  });

  it('stay within a file name for a long title in any script, and leave other files unnamed', () => {
    expect(Buffer.byteLength(fittedScoreFilename('𠮷'.repeat(200), 299.5, HASH))).toBeLessThan(255);
    expect(fittedScoreName('music-0123.wav')).toBeNull();
  });
});
