import { describe, expect, it } from 'vitest';
import { fillShotCodeCommand, shotCodeCommandNeedsTime, shotCodeCommandProblem, shotCodeProgress } from './musicVideoShotCodeCommand.js';

describe('the command of a shot', () => {
  it('needs a place for the movie before PortOS can run it', () => {
    expect(shotCodeCommandProblem(null)).toBe('none');
    expect(shotCodeCommandProblem(' \n')).toBe('none');
    expect(shotCodeCommandProblem('./draw 1-9 shot.mp4')).toBe('out');
    expect(shotCodeCommandProblem('./draw 1-9 {out}')).toBeNull();
  });

  it('gets the path and the times, and keeps every other brace', () => {
    const filled = fillShotCodeCommand('for f in {a,b}; do ./draw $f --from {start} --to {end} -o {out}; done', { out: "'/a b/shot.mp4'", startSec: 78.79166666, endSec: 80 });
    expect(filled).toBe("for f in {a,b}; do ./draw $f --from 78.7917 --to 80 -o '/a b/shot.mp4'; done");
  });

  it.each(['"{out}"', "'{out}'", '{out}'])('takes %s for the whole path, also with a $ in it', (place) => {
    expect(fillShotCodeCommand(`draw --out=${place} --quiet`, { out: "'/a/$& b.mp4'" })).toBe("draw --out='/a/$& b.mp4' --quiet");
  });

  it('says when the shot has to have a place in the song', () => {
    expect(shotCodeCommandNeedsTime('draw --from {start} {out}')).toBe(true);
    expect(shotCodeCommandNeedsTime('draw {out}')).toBe(false);
  });
});

describe('how far a command is', () => {
  it.each([
    ['12/39', 12 / 39], ['picture 12 of 39: 0.4 s', 12 / 39], [' 31%|###       | 12/39 [00:12<00:27]', 12 / 39], ['[3/4] encoding', 0.75], ['encoding 31.5%', 0.315], ['done 39/39', 1],
  ])('reads %j', (line, expected) => {
    expect(shotCodeProgress(line)).toBeCloseTo(expected, 6);
  });

  it.each(['', 'scene 0.31 passes 0.18', '2026/12/25 10:00', 'and/or', '40/39', '1/0', 'q=28%3', 'frame= 123 fps= 25', '250%'])('reads nothing from %j', (line) => {
    expect(shotCodeProgress(line)).toBeNull();
  });
});
