import { describe, it, expect } from 'vitest';
import { filmChapterText } from './filmChapterText.js';
import { filmScript } from '../film/filmScript.js';

const chapter = (title, startSec, endSec, shotCount = 1) => ({ title, startSec, endSec, shotCount });

describe('filmChapterText', () => {
  it('lists each chapter with the first at 0:00', () => {
    const { text, reason } = filmChapterText([chapter('Arrival', 0, 42), chapter('The Storm', 42, 130), chapter('Home', 130, 3800)]);
    expect(text).toBe('0:00 Arrival\n0:42 The Storm\n2:10 Home');
    expect(reason).toBeNull();
  });

  it('starts the first chapter at 0:00 even when the film opens before it', () => {
    expect(filmChapterText([chapter('A', 5, 30), chapter('B', 30, 60), chapter('C', 60, 90)]).text.split('\n')[0]).toBe('0:00 A');
  });

  it('folds a chapter shorter than ten seconds into the one before and skips empty chapters', () => {
    const { text } = filmChapterText([chapter('A', 0, 30), chapter('Blip', 30, 36), chapter('Empty', 36, 36, 0), chapter('B', 36, 70), chapter('C', 70, 100)]);
    expect(text).toBe('0:00 A\n0:36 B\n1:10 C');
  });

  it('says why fewer than three usable chapters cannot be copied', () => {
    const { text, reason } = filmChapterText([chapter('A', 0, 30), chapter('B', 30, 60)]);
    expect(text).toBe('');
    expect(reason).toContain('at least 3 chapters');
    expect(filmChapterText(undefined).text).toBe('');
  });

  it('reads the chapters of a screenplay body', () => {
    const body = ['[[CHAPTER one | One]]', '[[SHOT s1 12s | wide]]', 'a', '[[CHAPTER two | Two]]', '[[SHOT s2 15s]]', 'b', '[[CHAPTER three | Three]]', '[[SHOT s3 20s]]', 'c'].join('\n');
    expect(filmChapterText(filmScript(body).chapters).text).toBe('0:00 One\n0:12 Two\n0:27 Three');
  });
});
