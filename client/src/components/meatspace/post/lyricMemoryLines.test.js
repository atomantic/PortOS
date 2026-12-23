import { describe, expect, it } from 'vitest';
import { lyricMemoryLines } from './lyricMemoryLines.js';

describe('lyricMemoryLines', () => {
  it('drops tags and breaks only where a section starts', () => {
    expect(lyricMemoryLines([
      '[Verse 1]', 'Paper boats, (oh) go home!', '', '[whispered]', 'Rain on the slate', '', '...', '',
      '[Chorus — big drums]', 'Contents: one lantern [shout]', '[Singer A] Hold the rope', '*claps*',
    ].join('\r\n'))).toEqual([
      '', 'Paper boats, (oh) go home!', 'Rain on the slate',
      '', 'Contents: one lantern', 'Hold the rope',
    ]);
  });

  it('keeps the blank lines of a sheet without sections', () => {
    expect(lyricMemoryLines('Line one\nLine two\n\nLine three')).toEqual(['Line one', 'Line two', '', 'Line three']);
  });

  it('has no lines for an instrumental', () => {
    expect(lyricMemoryLines('[Intro]\n[Instrumental]\n').filter(Boolean)).toEqual([]);
    expect(lyricMemoryLines(null).filter(Boolean)).toEqual([]);
  });
});
