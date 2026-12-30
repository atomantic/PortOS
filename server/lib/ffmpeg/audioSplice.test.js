import { describe, expect, it } from 'vitest';
import { spliceFilter } from './audioSplice.js';

describe('spliceFilter', () => {
  it('overlaps half the crossfade on each side of a range removed from a whole song', () => {
    expect(spliceFilter({ source: '[0:a]asetpts=N/SR/TB', outSec: 4, inSec: 6, fadeSec: 0.5, curve: 'tri' })).toBe(
      '[0:a]asetpts=N/SR/TB,asplit[a][b];[a]atrim=end=4.25[head];[b]atrim=start=5.75,asetpts=PTS-STARTPTS[rest];'
      + '[head][rest]acrossfade=d=0.5:c1=tri:c2=tri[out]');
  });

  it('keeps only the asked part of the source', () => {
    expect(spliceFilter({ source: '[0:a]anull', startSec: 2, outSec: 4, inSec: 6, endSec: 9, fadeSec: 0.5, curve: 'qsin' })).toBe(
      '[0:a]anull,asplit[a][b];[a]atrim=start=2:end=4.25,asetpts=PTS-STARTPTS[head];[b]atrim=start=5.75:end=9,asetpts=PTS-STARTPTS[rest];'
      + '[head][rest]acrossfade=d=0.5:c1=qsin:c2=qsin[out]');
  });
});
