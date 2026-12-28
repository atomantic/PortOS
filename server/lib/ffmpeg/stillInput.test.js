import { describe, it, expect } from 'vitest';
import { stillInputOptions } from './stillInput.js';

describe('stillInputOptions', () => {
  it('loops PNG, JPEG and WebP with the image reader option, unchanged', () => {
    expect(stillInputOptions('/data/images/plate.png')).toEqual(['-loop', '1']);
    expect(stillInputOptions('/data/images/plate.jpg', 24)).toEqual(['-loop', '1', '-framerate', '24']);
    expect(stillInputOptions('/data/images/plate.webp', 24)).toEqual(['-loop', '1', '-framerate', '24']);
  });

  it('streams GIF and AVIF with -stream_loop, since their demuxers reject -loop', () => {
    expect(stillInputOptions('/data/images/anim.gif')).toEqual(['-stream_loop', '-1']);
    expect(stillInputOptions('/data/images/plate.avif', 30)).toEqual(['-stream_loop', '-1', '-framerate', '30']);
  });

  it('matches the extension case-insensitively', () => {
    expect(stillInputOptions('/data/images/ANIM.GIF')).toEqual(['-stream_loop', '-1']);
  });
});
