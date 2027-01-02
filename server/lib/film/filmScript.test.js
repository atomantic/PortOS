import { describe, expect, it } from 'vitest';
import { approveFilmTake, filmSpeakers, filmSpokenLines, moveFilmTakeFirst, rejectFilmTakes, setFilmTakeNote, setFilmTakeReview, filmDefaultTake, filmScript, filmTakeAdditions, insertFilmNote, insertFilmShotAfter, insertFilmTake, filmTakeLabel, isRejectedFilmTake, rehearsalsFirst, moveFilmShotCut, removeFilmChapter, removeFilmNote, removeFilmTake, renameFilmChapter, mergeFilmShot, removeFilmShot, filmShotMoveBlock, planFilmShotMove, reorderFilmShot, setFilmShotLength, setFilmStartStill, splitFilmShot } from './filmScript.js';

const body = ['EXT. PIER', '[[SHOT pier 4s | Wide.]]', '  [[TAKE pier.png | Frame]]', 'Rain.', '[[SHOT cabin 2s]]', 'A door.'].join('\r\n');

it('appends a take after the shot\'s takes so its default take stays first, keeping indentation and line endings', () => {
  const next = insertFilmTake(body, 'pier', 'clip.mp4', 'Video Gen clip');
  expect(next).toBe(body.replace('  [[TAKE pier.png | Frame]]', '  [[TAKE pier.png | Frame]]\r\n  [[TAKE clip.mp4 | Video Gen clip]]'));
  expect(filmScript(next).scenes[0].takes.map(take => take.filename)).toEqual(['pier.png', 'clip.mp4']);
  const first = insertFilmTake(body, 'cabin', 'still.png', 'a | b ] [c');
  expect(first).toBe(body.replace('[[SHOT cabin 2s]]', '[[SHOT cabin 2s]]\r\n[[TAKE still.png | a b c]]'));
  expect(filmScript(first).issues).toEqual([]);
});

it('leaves the body alone for an unknown, provisional or duplicated shot, a non-gallery file or a listed take', () => {
  expect(insertFilmTake(body, 'gone', 'clip.mp4')).toBe(body);
  expect(insertFilmTake('EXT. PIER\nRain.', 'auto-1', 'clip.mp4')).toBe('EXT. PIER\nRain.');
  const twice = '[[SHOT a 1s]]\nOne.\n[[SHOT a 1s]]\nTwo.';
  expect(insertFilmTake(twice, 'a', 'clip.mp4')).toBe(twice);
  expect(insertFilmTake(body, 'pier', '../clip.mp4')).toBe(body);
  expect(insertFilmTake(body, 'pier', 'notes.txt')).toBe(body);
  expect(insertFilmTake(body, 'pier', 'pier.png')).toBe(body);
});

it('names the first take that is not rejected, optionally a still, and null when none is left', () => {
  const take = (filename, extra = {}) => ({ filename, src: `/data/${filename}`, video: /\.mp4$/.test(filename), ...extra });
  const shot = { takes: [take('a.png', { review: 'rejected' }), take('b.mp4'), take('c.png')] };
  expect(filmDefaultTake(shot).filename).toBe('b.mp4');
  expect(filmDefaultTake(shot, { kind: 'still' }).filename).toBe('c.png');
  expect(filmDefaultTake({ takes: [take('a.png', { review: 'rejected' }), take('b.png', { review: 'approved' })] }).filename).toBe('b.png');
  expect(filmDefaultTake({ takes: [take('a.png', { review: 'rejected' })] })).toBeNull();
  expect(filmDefaultTake({ takes: [] })).toBeNull();
  expect(filmDefaultTake(undefined)).toBeNull();
});

describe('a 3D rehearsal take (#28668)', () => {
  const filed = insertFilmTake(body, 'pier', 'block.mp4', '3D rehearsal 1', { rehearsal: true });
  const [pier] = filmScript(filed).scenes;

  it('is written as a rejected take with a tag in its label, so that every version keeps it out of the cut', () => {
    expect(filed).toContain('  [[TAKE block.mp4 | 3D rehearsal 1 #rehearsal | rejected]]');
    expect(pier.takes[1]).toMatchObject({ name: '3D rehearsal 1', label: '3D rehearsal 1', rehearsal: true, review: 'rejected', reasons: [] });
    expect(filmDefaultTake(pier).filename).toBe('pier.png');
    expect(filmScript(filed).issues).toEqual([]);
    expect(pier.takes.map(isRejectedFilmTake)).toEqual([false, false]);
    expect(isRejectedFilmTake({ review: 'rejected' })).toBe(true);
    expect(rehearsalsFirst(pier.takes).map((take) => take.filename)).toEqual(['block.mp4', 'pier.png']);
  });

  it('keeps its tag through a review, a note and a split, and has its own count', () => {
    const used = setFilmTakeReview(filed, pier.takes[1], 'approved');
    expect(used).toContain('[[TAKE block.mp4 | 3D rehearsal 1 #rehearsal | approved]]');
    expect(setFilmTakeNote(filed, pier.takes[1], 'Slower')).toContain('[[TAKE block.mp4 | 3D rehearsal 1 {next:Slower} #rehearsal | rejected]]');
    const [shot] = filmScript(moveFilmTakeFirst(used, 'pier', 'block.mp4')).scenes;
    expect(shot.takes[0]).toMatchObject({ filename: 'block.mp4', rehearsal: true });
    // Both halves of a shot that plays its rehearsal keep showing it.
    expect(filmScript(splitFilmShot('[[SHOT a 4s]]\n[[TAKE b.png | One #rehearsal | approved]]', 'a', 1).body).scenes.map((scene) => filmDefaultTake(scene)))
      .toEqual([1, 2].map(() => expect.objectContaining({ filename: 'b.png', rehearsal: true, review: 'approved' })));
    expect(filmTakeLabel(pier, { kind: 'video' })).toBe('Clip 1');
    expect(filmTakeLabel(pier, { kind: 'video', rehearsal: true })).toBe('3D rehearsal 2');
  });

  it('is in the cut only while it is approved, whatever clears its review', () => {
    const used = setFilmTakeReview(filed, pier.takes[1], 'approved');
    const cleared = setFilmTakeReview(used, filmScript(used).scenes[0].takes[1], null);
    expect(cleared).toBe(filed);
    // Typed by hand, or cleared by an older version, which writes no review.
    const [shot] = filmScript('[[SHOT a 4s]]\n[[TAKE b.png | One #rehearsal]]').scenes;
    expect(shot.takes[0]).toMatchObject({ rehearsal: true, review: 'rejected' });
    expect(filmDefaultTake(shot)).toBeNull();
    const still = insertFilmTake(body, 'pier', 'layout.png', '3D rehearsal 1', { rehearsal: true });
    expect(setFilmStartStill(still, 'pier', 'layout.png')).toBe(still);
  });

  it('is never made by a label that somebody typed', () => {
    const typed = insertFilmTake(body, 'pier', 'mine.png', '#rehearsal Mine #Rehearsal #rehearsal');
    expect(typed).toContain('[[TAKE mine.png | Mine]]');
    expect(insertFilmTake(body, 'pier', 'mine.png', '#rehearsal')).toContain('[[TAKE mine.png]]');
    const [shot] = filmScript(typed).scenes;
    expect(shot.takes[1]).toMatchObject({ label: 'Mine', review: null });
    expect(shot.takes[1]).not.toHaveProperty('rehearsal');
  });

  it('is replayed as a rehearsal onto unsaved text', () => {
    const additions = filmTakeAdditions(body, filed);
    expect(additions).toEqual([{ shotId: 'pier', filename: 'block.mp4', label: '3D rehearsal 1', rehearsal: true }]);
  });
});

describe('filmTakeAdditions', () => {
  const body = 'EXT. PIER - DAY\n\n[[SHOT pier 4s | Wide.]]\nA boat drifts.\n\n[[SHOT cabin 3s | Close.]]\nA lamp burns.\n';

  it('returns the take lines added on two shots', () => {
    let next = insertFilmTake(body, 'pier', 'a.png', 'Still A');
    next = insertFilmTake(next, 'cabin', 'b.mp4', 'Clip B');
    expect(filmTakeAdditions(body, next)).toEqual([
      { shotId: 'pier', filename: 'a.png', label: 'Still A' },
      { shotId: 'cabin', filename: 'b.mp4', label: 'Clip B' },
    ]);
  });

  it('returns null when anything besides take lines changed', () => {
    const next = insertFilmTake(body, 'pier', 'a.png', 'Still A').replace('A boat drifts.', 'A boat sinks.');
    expect(filmTakeAdditions(body, next)).toBeNull();
  });

  it('returns an empty list for identical text', () => {
    expect(filmTakeAdditions(body, body)).toEqual([]);
  });
});

const cutScript = [
  'INT. LAB - NIGHT', '', '[[SHOT a 4s]]', 'She works.', '', '[[TAKE a.png]]', '', '[[SHOT b 6s | wide]]', 'He enters.', '', '[[SHOT c 2s]]', 'Silence.',
].join('\n');
const timing = (body) => filmScript(body).scenes.map(shot => [shot.sceneId, shot.startSec, shot.endSec]);

describe('moveFilmShotCut', () => {
  it('rolls the boundary so the total and later shots hold', () => {
    const next = moveFilmShotCut(cutScript, 'a', 'end', 4.5);
    expect(timing(next)).toEqual([['a', 0, 4.5], ['b', 4.5, 10], ['c', 10, 12]]);
    expect(filmScript(next).duration).toBe(12);
    expect(next).toContain('[[SHOT b 5.5s | wide]]');
  });
  it('treats a start cut as the end of the previous shot', () => {
    expect(timing(moveFilmShotCut(cutScript, 'c', 'start', 9))).toEqual([['a', 0, 4], ['b', 4, 9], ['c', 9, 12]]);
  });
  it('resizes the final shot end', () => {
    const next = moveFilmShotCut(cutScript, 'c', 'end', 15);
    expect(next).toContain('[[SHOT c 5s]]');
    expect(filmScript(next).duration).toBe(15);
  });
  it('refuses bounds, the first start, provisional shots and bad input', () => {
    expect(moveFilmShotCut(cutScript, 'a', 'end', 10)).toBeNull();
    expect(moveFilmShotCut(cutScript, 'a', 'end', 0.05)).toBeNull();
    expect(moveFilmShotCut(cutScript, 'a', 'start', 1)).toBeNull();
    expect(moveFilmShotCut(cutScript, 'c', 'end', 3700)).toBeNull();
    expect(moveFilmShotCut(cutScript, 'zz', 'end', 3)).toBeNull();
    expect(moveFilmShotCut(cutScript, 'a', 'end', Number.NaN)).toBeNull();
    expect(moveFilmShotCut('INT. LAB\n\nHe waits.\n\n[[SHOT x 3s]]\nHi.', 'auto-1', 'end', 4)).toBeNull();
    expect(moveFilmShotCut('[[SHOT x 3s]]\nHi.\n\nINT. LAB\n\nHe waits.', 'x', 'end', 4)).toBeNull();
  });
});

describe('splitFilmShot', () => {
  it('splits into two explicit shots, keeping takes on the first and later times', () => {
    const { body: next, newId, firstSec } = splitFilmShot(cutScript, 'b', 9);
    expect([newId, firstSec]).toEqual(['b-2', 5]);
    expect(timing(next)).toEqual([['a', 0, 4], ['b', 4, 9], ['b-2', 9, 10], ['c', 10, 12]]);
    expect(filmScript(next).scenes[1].direction).toBe('wide');
    expect(filmScript(next).duration).toBe(12);
    expect(filmScript(next).issues).toEqual([]);
    expect(filmScript(splitFilmShot(cutScript, 'a', 1).body).scenes[0].takes).toHaveLength(1);
  });
  it('picks the next free suffix and handles the last shot', () => {
    const body = `${cutScript}\n\n[[SHOT c-2 1s]]`;
    const next = splitFilmShot(body, 'c', 11).body;
    expect(timing(next).map(row => row[0])).toEqual(['a', 'b', 'c', 'c-3', 'c-2']);
    expect(filmScript(next).duration).toBe(13);
  });
  it('refuses provisional shots, out-of-range points and duplicates', () => {
    expect(splitFilmShot('INT. LAB\n\nHe waits.', 'auto-1', 4)).toBeNull();
    expect(splitFilmShot(cutScript, 'b', 4.05)).toBeNull();
    expect(splitFilmShot(cutScript, 'b', 10)).toBeNull();
    expect(splitFilmShot(cutScript, 'nope', 5)).toBeNull();
    expect(splitFilmShot(`${cutScript}\n\n[[SHOT a 1s]]`, 'a', 2)).toBeNull();
  });
  it('keeps CRLF scripts consistent', () => {
    const next = splitFilmShot('[[SHOT a 4s]]\r\nHi.', 'a', 1).body;
    expect(next).toBe('[[SHOT a 1s]]\r\nHi.\r\n\r\n[[SHOT a-2 3s]]');
  });
});

describe('splitFilmShot take carry (#24977)', () => {
  const takes = '[[SHOT a 4s]]\nHi.\n[[TAKE bad.png | Bad | rejected]]\n  [[TAKE good.mp4 | Wide | approved]]\n\n[[SHOT b 2s]]\nEnd.';
  it('writes the default take under the new marker, skipping rejected takes', () => {
    const result = splitFilmShot(takes, 'a', 1);
    const [first, second] = filmScript(result.body).scenes;
    expect(result.take.filename).toBe('good.mp4');
    expect(first.takes).toHaveLength(2);
    expect(second.takes.map(item => [item.filename, item.label, item.review])).toEqual([['good.mp4', 'Wide', null]]);
    expect(filmScript(result.body).issues).toEqual([]);
  });
  it('carries nothing when every take is rejected or carryTake is off', () => {
    const rejected = '[[SHOT a 4s]]\n[[TAKE bad.png | | rejected]]';
    expect(splitFilmShot(rejected, 'a', 1).take).toBeNull();
    expect(filmScript(splitFilmShot(rejected, 'a', 1).body).scenes[1].takes).toEqual([]);
    expect(filmScript(splitFilmShot(takes, 'a', 1, { carryTake: false }).body).scenes[1].takes).toEqual([]);
  });
});

const ids = (text) => filmScript(text).scenes.map(shot => shot.sceneId);
const chapterScript = [
  '[[CHAPTER one | One]]', 'INT. LAB', '', '[[SHOT a 4s]]', 'She works.', '[[TAKE a.png]]', '[[SOUND hum]]', '',
  '[[SHOT b 6s]]', 'NINA', 'Hello.', '[[TAKE b.png | Wide]]', '', '[[SHOT c 2s]]', 'Silence.', '',
  'EXT. YARD', '', '[[SHOT d 3s]]', 'Wind.', '', '[[CHAPTER two | Two]]', 'INT. HALL', '', '[[SHOT e 1s]]', 'Steps.',
].join('\n');

describe('insertFilmShotAfter', () => {
  it('inserts a 5s explicit shot after the named shot, past its takes and sound, in the same scene', () => {
    const { body: next, sceneId } = insertFilmShotAfter(chapterScript, 'a', { id: 'beat' });
    expect(sceneId).toBe('beat');
    expect(ids(next)).toEqual(['a', 'beat', 'b', 'c', 'd', 'e']);
    const plan = filmScript(next);
    expect(plan.issues).toEqual([]);
    expect(plan.scenes[0].takes).toHaveLength(1);
    expect(plan.scenes[0].sound).toBe('hum');
    expect(plan.scenes[1]).toMatchObject({ seconds: '5', section: plan.scenes[0].section, chapterId: 'one', takes: [] });
    expect(plan.scenes[2].takes).toHaveLength(1);
    expect(plan.duration).toBe(filmScript(chapterScript).duration + 5);
    expect(next.replace('\n\n[[SHOT beat 5s]]', '')).toBe(chapterScript);
  });
  it('keeps the last shot of a scene or chapter inside it', () => {
    const afterC = filmScript(insertFilmShotAfter(chapterScript, 'c').body);
    expect(afterC.scenes.map(shot => [shot.sceneId, shot.heading])).toEqual([
      ['a', 'INT. LAB'], ['b', 'INT. LAB'], ['c', 'INT. LAB'], ['shot', 'INT. LAB'], ['d', 'EXT. YARD'], ['e', 'INT. HALL'],
    ]);
    const afterD = filmScript(insertFilmShotAfter(chapterScript, 'd').body);
    expect(afterD.scenes[4]).toMatchObject({ sceneId: 'shot', chapterId: 'one', heading: 'EXT. YARD' });
    expect(afterD.chapters.map(chapter => [chapter.id, chapter.shotCount])).toEqual([['one', 5], ['two', 1]]);
  });
  it('appends at the end of the script with no selection, and names a clash with a suffix', () => {
    const { body: next, sceneId } = insertFilmShotAfter(`${chapterScript}\n`, null, { id: 'e', seconds: 2.5, direction: 'close [up]' });
    expect(sceneId).toBe('e-2');
    expect(next).toBe(`${chapterScript}\n\n[[SHOT e-2 2.5s | close up]]\n`);
    expect(filmScript(next).issues).toEqual([]);
    expect(insertFilmShotAfter('', null).body).toBe('[[SHOT shot 5s]]');
  });
  it('follows a provisional shot and keeps CRLF and indentation', () => {
    expect(ids(insertFilmShotAfter('INT. LAB\n\nHe waits.', 'auto-1').body)).toEqual(['auto-1', 'shot']);
    const crlf = '  [[SHOT a 4s]]\r\n  Hi.\r\n\r\n[[SHOT b 1s]]';
    expect(insertFilmShotAfter(crlf, 'a', { id: 'x' }).body).toBe('  [[SHOT a 4s]]\r\n  Hi.\r\n\r\n  [[SHOT x 5s]]\r\n\r\n[[SHOT b 1s]]');
  });
  it('refuses an unknown or duplicated anchor, a bad id and a bad length', () => {
    expect(insertFilmShotAfter(chapterScript, 'nope')).toBeNull();
    expect(insertFilmShotAfter(`${chapterScript}\n\n[[SHOT a 1s]]`, 'a')).toBeNull();
    expect(insertFilmShotAfter(chapterScript, 'a', { id: 'bad id' })).toBeNull();
    expect(insertFilmShotAfter(chapterScript, 'a', { seconds: 0 })).toBeNull();
    expect(insertFilmShotAfter(chapterScript, 'a', { seconds: 4000 })).toBeNull();
  });
});

describe('reorderFilmShot', () => {
  it('moves a shot with its takes, sound, action and dialogue and leaves headings and chapters in place', () => {
    const next = reorderFilmShot(chapterScript, 0, 1);
    expect(ids(next)).toEqual(['b', 'a', 'c', 'd', 'e']);
    const plan = filmScript(next);
    expect(plan.issues).toEqual([]);
    expect(plan.scenes[0]).toMatchObject({ sceneId: 'b', dialogue: [{ name: 'NINA', text: 'Hello.' }], takes: [{ filename: 'b.png', label: 'Wide' }] });
    expect(plan.scenes[1]).toMatchObject({ sceneId: 'a', sound: 'hum', action: 'She works.', takes: [{ filename: 'a.png' }] });
    expect(plan.sections.map(section => section.label)).toEqual(['INT. LAB', 'EXT. YARD', 'INT. HALL']);
    expect(plan.chapters.map(chapter => chapter.id)).toEqual(['one', 'two']);
    expect(plan.scenes.map(shot => shot.heading)).toEqual(['INT. LAB', 'INT. LAB', 'INT. LAB', 'EXT. YARD', 'INT. HALL']);
    expect(next.length).toBe(chapterScript.length);
  });
  it('moves across several shots, in either direction, and round-trips', () => {
    expect(ids(reorderFilmShot(chapterScript, 0, 2))).toEqual(['b', 'c', 'a', 'd', 'e']);
    const back = reorderFilmShot(reorderFilmShot(chapterScript, 2, 0), 0, 2);
    expect(back).toBe(chapterScript);
    expect(reorderFilmShot(chapterScript, 1, 1)).toBe(chapterScript);
  });
  it('moves the last shot of a script without a trailing newline and keeps CRLF', () => {
    const crlf = '[[SHOT a 1s]]\r\nOne.\r\n\r\n[[SHOT b 2s]]\r\nTwo.';
    expect(reorderFilmShot(crlf, 1, 0)).toBe('[[SHOT b 2s]]\r\nTwo.\r\n\r\n[[SHOT a 1s]]\r\nOne.');
  });
  it('refuses provisional shots, moves into another chapter, and bad indices', () => {
    expect(reorderFilmShot('INT. LAB\n\nHe waits.\n\n[[SHOT a 1s]]\nHi.', 0, 1)).toBeNull();
    expect(reorderFilmShot(chapterScript, 3, 4)).toBeNull();
    expect(reorderFilmShot(chapterScript, 0, 4)).toBeNull();
    expect(filmShotMoveBlock(filmScript(chapterScript).scenes, 3, 4)).toBe('Shot d cannot move into another chapter. Each chapter is exported on its own.');
    expect(reorderFilmShot(chapterScript, -1, 0)).toBeNull();
    expect(reorderFilmShot(chapterScript, 0, 9)).toBeNull();
    expect(reorderFilmShot(chapterScript, 0.5, 1)).toBeNull();
  });
});

describe('planFilmShotMove across scenes (#28327)', () => {
  const lines = (...items) => items.join('\n');
  const shot = (id, text = `Text ${id}.`) => `[[SHOT ${id} ${id}s]]\n${text}`;
  const place = text => filmScript(text).scenes.map(item => [item.sceneId, item.heading, item.endSec - item.startSec]);
  const two = lines('INT. LAB', '', shot(1), '', shot(2), '', 'EXT. YARD', '', shot(3), '', shot(4), '');
  // Every move is checked for the whole text, that each shot keeps its place and length, and that moving back restores it.
  const move = (before, from, to) => {
    const moved = planFilmShotMove(before, from, to);
    expect(place(moved.body)).toEqual((items => { items.splice(to, 0, ...items.splice(from, 1)); return items; })(place(before)));
    expect(filmScript(moved.body).issues).toEqual([]);
    expect(reorderFilmShot(moved.body, to, from)).toBe(before);
    return moved;
  };

  it('repeats the shot heading above it and the scene heading below it, and moves back exactly', () => {
    expect(move(two, 1, 2)).toEqual({
      body: lines('INT. LAB', '', shot(1), '', 'EXT. YARD', '', shot(3), '', 'INT. LAB', '', shot(2), '', 'EXT. YARD', '', shot(4), ''),
      repeated: 'above',
    });
    expect(move(two, 2, 1).body).toBe(lines('INT. LAB', '', shot(1), '', 'EXT. YARD', '', shot(3), '', 'INT. LAB', '', shot(2), '', 'EXT. YARD', '', shot(4), ''));
    // To the very start and the very end of the script.
    expect(move(two, 2, 0).body).toBe(lines('EXT. YARD', '', shot(3), '', 'INT. LAB', '', shot(1), '', shot(2), '', 'EXT. YARD', '', shot(4), ''));
    expect(move(two, 1, 3)).toEqual({ body: lines('INT. LAB', '', shot(1), '', 'EXT. YARD', '', shot(3), '', shot(4), '', 'INT. LAB', '', shot(2), ''), repeated: 'above' });
  });

  it('keeps Windows line endings, indentation, notes and action text', () => {
    const indented = lines('INT. LAB', '', '[[SHOT 0 1s]]', 'The lab hums.', '', '  INT. LAB 2', '', '  [[SHOT 1 1s]]', '  [[NOTE keep]]', '  One.', '',
      '  EXT. YARD', '', '  [[SHOT 2 2s]]', '  Two.', '', '  [[SHOT 3 3s]]', '  Three.', '').replaceAll('\n', '\r\n');
    const { body: next } = move(indented, 1, 2);
    expect(next).toContain('  Two.\r\n\r\n  INT. LAB 2\r\n\r\n  [[SHOT 1 1s]]\r\n  [[NOTE keep]]\r\n  One.\r\n\r\n  EXT. YARD\r\n\r\n  [[SHOT 3 3s]]');
    expect(next.replaceAll('\r\n', '')).not.toContain('\n');
  });

  it('removes the heading of an emptied scene only when no text is left under it', () => {
    const three = lines('INT. LAB', '', shot(1), '', 'INT. HALL', '', shot(2), '', 'EXT. YARD', '', shot(3), '', shot(4));
    expect(move(three, 1, 2)).toEqual({
      body: lines('INT. LAB', '', shot(1), '', 'EXT. YARD', '', shot(3), '', 'INT. HALL', '', shot(2), '', 'EXT. YARD', '', shot(4)),
      repeated: 'below',
    });
    const noted = three.replace('INT. HALL\n', 'INT. HALL\n[[NOTE dim]]\n');
    expect(reorderFilmShot(noted, 1, 2)).toBe(lines('INT. LAB', '', shot(1), '', 'INT. HALL', '[[NOTE dim]]', '', 'EXT. YARD', '', shot(3), '', 'INT. HALL', '', shot(2), '', 'EXT. YARD', '', shot(4)));
    // A heading with nothing under it stays where it is, and action text keeps its scene.
    const bare = lines('INT. LAB', '', shot(1), '', 'INT. ATTIC', '', 'INT. HALL', '', 'A bell.', '', shot(2), '', 'EXT. YARD', '', shot(3));
    expect(reorderFilmShot(bare, 2, 3)).toBe(lines('INT. LAB', '', shot(1), '', 'INT. ATTIC', '', 'INT. HALL', '', 'A bell.', '', 'EXT. YARD', '', shot(3), '', 'INT. HALL', '', shot(2)));
  });

  it('keeps a heading two scenes use on purpose, and joins it instead of writing it again', () => {
    const twice = lines('INT. LAB', '', shot(1), '', 'EXT. YARD', '', shot(2), '', shot(3), '', 'INT. LAB', '', shot(4), '', shot(5));
    expect(move(twice, 0, 2)).toEqual({ body: lines('EXT. YARD', '', shot(2), '', shot(3), '', 'INT. LAB', '', shot(1), '', shot(4), '', shot(5)), repeated: null });
    expect(move(twice, 0, 3).body).toBe(lines('EXT. YARD', '', shot(2), '', shot(3), '', 'INT. LAB', '', shot(4), '', shot(1), '', shot(5)));
    expect(planFilmShotMove(twice, 3, 1)).toEqual({ body: lines('INT. LAB', '', shot(1), '', shot(4), '', 'EXT. YARD', '', shot(2), '', shot(3), '', 'INT. LAB', '', shot(5)), repeated: null });
  });

  it('moves inside a chapter, to its very start and end, and leaves the chapter notes alone', () => {
    const chapters = lines('[[CHAPTER one | One]]', '', two, '[[CHAPTER two | Two]]', '', 'INT. HALL', '', shot(5));
    expect(move(chapters, 2, 0).body.startsWith('[[CHAPTER one | One]]\n\nEXT. YARD\n\n[[SHOT 3 3s]]')).toBe(true);
    expect(move(chapters, 1, 3).body).toContain('Text 4.\n\nINT. LAB\n\n[[SHOT 2 2s]]\nText 2.\n\n[[CHAPTER two | Two]]');
    expect(planFilmShotMove(chapters, 3, 4)).toBeNull();
  });

  it('refuses to move a shot between scenes when one of them has no heading to take', () => {
    const untitled = lines(shot(1), '', 'INT. LAB', '', shot(2));
    expect(planFilmShotMove(untitled, 0, 1)).toBeNull();
    expect(planFilmShotMove(untitled, 1, 0)).toBeNull();
    expect(filmShotMoveBlock(filmScript(untitled).scenes, 1, 0)).toMatch(/need a scene heading/);
  });
});

describe('removeFilmTake', () => {
  it.each(['\n', '\r\n'])('removes only the selected line with %j endings', eol => {
    const lines = ['EXT. PIER', '[[SHOT pier 4s]]', '  [[TAKE pier.png | Frame]]  ', 'Rain.',
      '[[SOUND Wind]]', '\t[[TAKE clip.mp4 | Motion | rejected]]  ', '', '[[SHOT cabin 2s]]',
      '[[TAKE clip.mp4 | Other shot]]', 'A door.'];
    const script = lines.join(eol);
    const [first, second] = filmScript(script).scenes[0].takes;
    expect(removeFilmTake(script, first)).toBe(lines.filter((_, i) => i !== 2).join(eol));
    expect(removeFilmTake(script, second)).toBe(lines.filter((_, i) => i !== 5).join(eol));
    expect(removeFilmTake('\n' + script, second)).toBeNull();
    expect(removeFilmTake(script.replace('Motion', 'Camera'), second)).toBeNull();
  });

  it('removes a final take without a newline and preserves the preceding line', () => {
    const prefix = '[[SHOT pier 4s]]\nRain.\n';
    const script = prefix + '  [[TAKE pier.png]]';
    expect(removeFilmTake(script, filmScript(script).scenes[0].takes[0])).toBe(prefix);
  });
});

describe('film chapter markers', () => {
  const script = ['[[CHAPTER one | First]]', '', 'EXT. PIER', '[[SHOT pier 4s]]', 'Rain.', '', '[[CHAPTER empty | Empty]]', '', '[[CHAPTER two | Second]]', '', '[[SHOT cabin 2s]]', 'A door.'].join('\n');

  it('renames only the marker line and keeps the chapter id, for populated and empty chapters', () => {
    expect(renameFilmChapter(script, 'one', ' Prologue ')).toBe(script.replace('[[CHAPTER one | First]]', '[[CHAPTER one | Prologue]]'));
    expect(renameFilmChapter(script, 'empty', 'Quiet')).toBe(script.replace('| Empty]]', '| Quiet]]'));
    const crlf = script.replace(/\n/g, '\r\n');
    expect(renameFilmChapter(crlf, 'two', 'Later')).toBe(crlf.replace('| Second]]', '| Later]]'));
    expect(filmScript(renameFilmChapter(script, 'one', 'Prologue')).chapters.map(c => c.id)).toEqual(['one', 'empty', 'two']);
  });

  it('rejects empty, bracketed, multi-line, over-long titles and unknown chapters', () => {
    for (const title of ['', '   ', 'a [b]', 'a ]', 'a\nb', 'x'.repeat(121), undefined]) expect(renameFilmChapter(script, 'one', title)).toBeNull();
    expect(renameFilmChapter(script, 'gone', 'Fine')).toBeNull();
    expect(removeFilmChapter(script, 'gone')).toBeNull();
  });

  it('removes only the marker and its blank separator, keeping every shot', () => {
    const next = removeFilmChapter(script, 'two');
    expect(next).toBe(script.replace('[[CHAPTER two | Second]]\n\n', ''));
    expect(filmScript(next).scenes.map(shot => shot.sceneId)).toEqual(['pier', 'cabin']);
    expect(removeFilmChapter(script, 'empty')).toBe(script.replace('[[CHAPTER empty | Empty]]\n\n', ''));
    expect(removeFilmChapter('[[CHAPTER only | Only]]', 'only')).toBe('');
  });
});

describe('film director notes (#24996)', () => {
  const body = [
    'EXT. YARD - DAY', '[[NOTE check the light]]', '', '[[SHOT door 4s | Wide]]',
    'She opens the door.', '[[redo, the hands look wrong]]', '',
    'ANNA', 'Hello [[softer]] there.', '', '[[SHOT next 3s]]', 'Silence.',
  ].join('\n');

  it('keeps notes out of action and dialogue and collects them on the shot', () => {
    const plan = filmScript(body);
    const [door, next] = plan.scenes;
    expect(door.action).toBe('She opens the door.');
    expect(door.dialogue).toEqual([{ name: 'ANNA', text: 'Hello there.' }]);
    expect(door.notes.map(item => item.text)).toEqual(['redo, the hands look wrong', 'softer']);
    for (const note of door.notes) expect(body.slice(note.start, note.end)).toMatch(/^\[\[.*\]\]$/);
    expect(next.notes).toEqual([]);
    expect(plan.notes.map(item => item.text)).toEqual(['check the light']);
    expect(plan.issues).toEqual([]);
  });

  it('still reports a malformed reserved note and leaves reserved markers alone', () => {
    const plan = filmScript('[[SHOT a 3s]]\n[[SHOT]]\n[[SOUND rain]]\n[[TAKE a.png]]');
    expect(plan.issues).toEqual(['Check the note on line 2.']);
    expect(plan.scenes[0].sound).toBe('rain');
    expect(plan.scenes[0].takes).toHaveLength(1);
    expect(plan.scenes[0].notes).toEqual([]);
  });

  it('adds a note under the shot and removes it again', () => {
    const added = insertFilmNote(body, 'next', 'fix <the> [pacing]');
    expect(added).toContain('[[SHOT next 3s]]\n[[NOTE fix <the> pacing]]\nSilence.');
    const note = filmScript(added).scenes[1].notes[0];
    expect(note.text).toBe('fix <the> pacing');
    expect(removeFilmNote(added, note)).toBe(body);
    expect(insertFilmNote(body, 'missing', 'x')).toBe(body);
    expect(insertFilmNote(body, 'next', ' [] ')).toBe(body);
  });

  it('removes only the span of an inline note and refuses a stale one', () => {
    const [, inline] = filmScript(body).scenes[0].notes;
    expect(removeFilmNote(body, inline)).toContain('Hello there.');
    expect(removeFilmNote(body.replace('softer', 'louder'), inline)).toBeNull();
  });

  it('files a note on a provisional shot', () => {
    const next = insertFilmNote('INT. ROOM\nA lamp.', 'auto-1', 'dim it');
    expect(next).toBe('INT. ROOM\n[[NOTE dim it]]\nA lamp.');
    expect(filmScript(next).scenes[0].action).toBe('A lamp.');
  });
});

it('never reuses a reserved id when adding or splitting a shot (#24981)', () => {
  const script = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.';
  expect(insertFilmShotAfter(script, 'a', { id: 'shot-3', reserved: ['shot-3'] }).sceneId).toBe('shot-3-2');
  expect(splitFilmShot(script, 'a', 2, { reserved: new Set(['a-2']) }).newId).toBe('a-3');
});

describe('mergeFilmShot', () => {
  const script = [
    'EXT. PIER', '',
    '[[SHOT a 4s | wide]]', '[[TAKE a.mp4 | A clip]]', 'Rain falls.', '',
    '[[SHOT b 3s | close]]', '[[TAKE b.png | B still]]', '[[TAKE b.mp4 | B clip | approved]]', '[[NOTE fix the hands]]', 'JO', 'Hello.', '',
    '[[SHOT c 2s]]', 'A door.',
  ].join('\n');
  it('folds the next shot into this one: its takes become alternates after the default and later times hold', () => {
    const { body: next, removedId } = mergeFilmShot(script, 'a', 'next');
    const plan = filmScript(next);
    expect(removedId).toBe('b');
    expect(timing(next)).toEqual([['a', 0, 7], ['c', 7, 9]]);
    const [a] = plan.scenes;
    expect(a.direction).toBe('wide');
    expect(a.takes.map(item => [item.filename, item.review])).toEqual([['a.mp4', null], ['b.png', null], ['b.mp4', 'approved']]);
    expect(filmDefaultTake(a).filename).toBe('a.mp4');
    expect(a.action).toBe('Rain falls.');
    expect(a.dialogue).toEqual([{ name: 'JO', text: 'Hello.' }]);
    expect(a.notes.map(note => note.text)).toEqual(['fix the hands']);
    expect(plan.issues).toEqual([]);
    expect(next).toBe(['EXT. PIER', '', '[[SHOT a 7s | wide]]', '[[TAKE a.mp4 | A clip]]', '[[TAKE b.png | B still]]', '[[TAKE b.mp4 | B clip | approved]]',
      'Rain falls.', '', '[[NOTE fix the hands]]', 'JO', '(at +4s)', 'Hello.', '', '[[SHOT c 2s]]', 'A door.'].join('\n'));
  });
  it('extends this shot back over the previous one, keeping its own default take first', () => {
    const { body: next, removedId } = mergeFilmShot(script, 'b', 'previous');
    expect(removedId).toBe('a');
    expect(timing(next)).toEqual([['b', 0, 7], ['c', 7, 9]]);
    const [b] = filmScript(next).scenes;
    expect(b.direction).toBe('close');
    expect(b.takes.map(item => item.filename)).toEqual(['b.png', 'b.mp4', 'a.mp4']);
    expect(filmScript(next).issues).toEqual([]);
  });
  it('merges the last shot back and undoes a split, listing a shared take once', () => {
    expect(timing(mergeFilmShot(script, 'c', 'previous').body)).toEqual([['a', 0, 4], ['c', 4, 9]]);
    const split = splitFilmShot(script, 'a', 1);
    const joined = mergeFilmShot(split.body, 'a', 'next').body;
    expect(timing(joined)).toEqual(timing(script));
    expect(filmScript(joined).scenes[0].takes.map(item => item.filename)).toEqual(['a.mp4']);
  });
  it('keeps CRLF line endings and indentation', () => {
    const crlf = '  [[SHOT a 1s]]\r\n  [[TAKE a.png]]\r\nHi.\r\n\r\n  [[SHOT b 2s]]\r\n  [[TAKE b.png]]\r\nBye.';
    expect(mergeFilmShot(crlf, 'a', 'next').body).toBe('  [[SHOT a 3s]]\r\n  [[TAKE a.png]]\r\n  [[TAKE b.png]]\r\nHi.\r\n\r\nBye.');
  });
  it('refuses a missing side, provisional shots, duplicates, a scene heading between and overlong joins', () => {
    expect(mergeFilmShot(script, 'c', 'next')).toBeNull();
    expect(mergeFilmShot(script, 'a', 'previous')).toBeNull();
    expect(mergeFilmShot(script, 'nope', 'next')).toBeNull();
    expect(mergeFilmShot(script, 'a', 'sideways')).toBeNull();
    expect(mergeFilmShot('INT. LAB\n\nHe waits.\n\n[[SHOT x 3s]]\nHi.', 'x', 'previous')).toBeNull();
    expect(mergeFilmShot('[[SHOT x 3s]]\nHi.\n\nINT. LAB\n\n[[SHOT y 3s]]\nHe waits.', 'x', 'next')).toBeNull();
    expect(mergeFilmShot('[[SHOT x 3s]]\n\n[[SHOT y 1s]]\n\n[[SHOT x 1s]]', 'y', 'next')).toBeNull();
    expect(mergeFilmShot('[[SHOT x 3000s]]\nA.\n\n[[SHOT y 1000s]]\nB.', 'x', 'next')).toBeNull();
  });
});

describe('removeFilmShot', () => {
  const script = 'EXT. PIER\n\n[[SHOT a 4s]]\n[[TAKE a.png]]\nRain.\n\n[[SHOT b 3s]]\n[[TAKE b.mp4]]\n[[NOTE redo]]\nJO\nHi.\n\n[[SHOT c 2s]]\nA door.';
  it('deletes the shot, its takes and text, and moves later shots up', () => {
    const next = removeFilmShot(script, 'b');
    expect(next).toBe('EXT. PIER\n\n[[SHOT a 4s]]\n[[TAKE a.png]]\nRain.\n\n[[SHOT c 2s]]\nA door.');
    expect(timing(next)).toEqual([['a', 0, 4], ['c', 4, 6]]);
    expect(removeFilmShot(script, 'c')).toBe('EXT. PIER\n\n[[SHOT a 4s]]\n[[TAKE a.png]]\nRain.\n\n[[SHOT b 3s]]\n[[TAKE b.mp4]]\n[[NOTE redo]]\nJO\nHi.');
    expect(timing(removeFilmShot(script, 'a'))).toEqual([['b', 0, 3], ['c', 3, 5]]);
  });
  it('refuses provisional, unknown, duplicated and only shots', () => {
    expect(removeFilmShot('INT. LAB\n\nHe waits.\n\n[[SHOT x 3s]]\nHi.', 'auto-1')).toBeNull();
    expect(removeFilmShot(script, 'nope')).toBeNull();
    expect(removeFilmShot('[[SHOT x 1s]]\n\n[[SHOT x 1s]]', 'x')).toBeNull();
    expect(removeFilmShot('[[SHOT x 1s]]\nHi.', 'x')).toBeNull();
  });
});

describe('mergeFilmShot paragraph boundary', () => {
  const compact = '[[SHOT a 3s]]\nALICE\nHi.\n[[SHOT b 3s]]\nBOB\nHello.';
  const speakers = (text) => filmScript(text).scenes.map(shot => shot.dialogue.map(line => [line.name, line.text]));
  it('keeps each shot\'s speakers apart in both directions', () => {
    const expected = [[['ALICE', 'Hi.'], ['BOB', 'Hello.']]];
    expect(speakers(mergeFilmShot(compact, 'a', 'next').body)).toEqual(expected);
    expect(speakers(mergeFilmShot(compact, 'b', 'previous').body)).toEqual(expected);
    expect(mergeFilmShot(compact, 'a', 'next').body).toBe('[[SHOT a 6s]]\nALICE\nHi.\n\nBOB\n(at +3s)\nHello.');
  });
  it('adds one CRLF blank line, and none on top of an existing one', () => {
    expect(mergeFilmShot(compact.replaceAll('\n', '\r\n'), 'a', 'next').body).toBe('[[SHOT a 6s]]\r\nALICE\r\nHi.\r\n\r\nBOB\r\n(at +3s)\r\nHello.');
    expect(mergeFilmShot('[[SHOT a 3s]]\nHi.\n\n[[SHOT b 3s]]\n\nBye.\n\n[[SHOT c 1s]]', 'a', 'next').body).toBe('[[SHOT a 6s]]\nHi.\n\nBye.\n\n[[SHOT c 1s]]');
    expect(mergeFilmShot('[[SHOT a 3s]]\nHi.\n[[SHOT b 3s]]\n\n[[SHOT c 1s]]', 'a', 'next').body).toBe('[[SHOT a 6s]]\nHi.\n\n[[SHOT c 1s]]');
  });
});

describe('setFilmShotLength', () => {
  const script = '[[SHOT a 4s | wide]]\nOne.\n\n[[SHOT b 11.833s]]\n[[TAKE b.mp4]]\nTwo.\n\n[[SHOT c 2s]]\nThree.';
  it('shortens one shot and moves later shots up, so the film gets shorter', () => {
    const next = setFilmShotLength(script, 'b', 9);
    expect(next).toBe(script.replace('b 11.833s', 'b 9s'));
    expect(timing(next)).toEqual([['a', 0, 4], ['b', 4, 13], ['c', 13, 15]]);
    expect(setFilmShotLength(script, 'a', 4.25)).toContain('[[SHOT a 4.25s | wide]]');
  });
  it('refuses provisional, unknown and duplicated shots and lengths outside 0.1..3600 s', () => {
    expect(setFilmShotLength('INT. LAB\n\nHe waits.', 'auto-1', 3)).toBeNull();
    expect(setFilmShotLength(script, 'nope', 3)).toBeNull();
    expect(setFilmShotLength('[[SHOT x 1s]]\n\n[[SHOT x 1s]]', 'x', 3)).toBeNull();
    expect(setFilmShotLength(script, 'b', 0.05)).toBeNull();
    expect(setFilmShotLength(script, 'b', 4000)).toBeNull();
  });
});

describe('a take note for the next attempt', () => {
  const body = ['[[SHOT s1 4s]]', '[[TAKE a.png]]', '[[TAKE b.png | Still 2]]', 'A door.'].join('\n');
  const takes = (text) => filmScript(text).scenes[0].takes;
  const note = 'Drop [the] hand | #extra-people 100%\nand {keep} %7C';

  it('keeps any text beside the reasons through review, choose and clear, as a line older parsers read', () => {
    let next = setFilmTakeNote(body, takes(body)[0], note);
    // An older PortOS reads at most a label and a review word, so the note cannot add a field or a bracket.
    expect(next.split('\n')[1]).toMatch(/^\[\[TAKE a\.png \| [^|[\]]+\]\]$/);
    next = setFilmTakeReview(next, takes(next)[0], 'rejected', ['wrong-direction']);
    expect(takes(next)[0]).toMatchObject({ note: 'Drop [the] hand | #extra-people 100% and {keep} %7C', reasons: ['wrong-direction'], review: 'rejected', label: '' });
    expect(filmScript(next).issues).toEqual([]);
    next = setFilmTakeReview(next, takes(next)[0], null);
    next = moveFilmTakeFirst(next, 's1', 'b.png');
    expect(takes(next)[1]).toMatchObject({ filename: 'a.png', note: expect.stringContaining('Drop [the] hand'), review: null });
    next = setFilmTakeNote(next, takes(next)[1], '  ');
    expect(takes(next)[1]).not.toHaveProperty('note');
  });

  it('approves a take into the cut, also in a shot whose ID another shot repeats, and refuses a stale take', () => {
    const twice = `${body}\n\n[[SHOT s1 2s]]\n[[TAKE c.png | | rejected]]\n[[TAKE d.mp4 | Clip]]`;
    const shot = filmScript(twice).scenes[1];
    const next = approveFilmTake(twice, shot, shot.takes[1]);
    expect(next).toBe(`${body}\n\n[[SHOT s1 2s]]\n[[TAKE d.mp4 | Clip | approved]]\n[[TAKE c.png | | rejected]]`);
    expect(approveFilmTake(next, shot, shot.takes[1])).toBeNull();
  });

  it('rejects several takes at once and keeps their notes', () => {
    const noted = setFilmTakeNote(body, takes(body)[1], 'Warmer light');
    const next = rejectFilmTakes(noted, takes(noted));
    expect(takes(next).map((take) => [take.review, take.note ?? null])).toEqual([['rejected', null], ['rejected', 'Warmer light']]);
    expect(setFilmTakeNote(next, takes(noted)[0], 'stale')).toBeNull();
  });
});

describe('filmSpeakers', () => {
  const speakers = (...names) => filmSpeakers(filmScript(names.map(name => `${name}\nHi.`).join('\n\n')).scenes);
  it("keeps one speaker across CONT'D forms", () => {
    expect(speakers('ANNA', "ANNA (CONT'D)", "ANNA CONT'D", "ANNA - CONT'D", 'ANNA CONT’D', 'ANNA CONTD', 'ANNA CONT.')).toEqual(['ANNA']);
    expect(speakers('CONTESSA')).toEqual(['CONTESSA']);
  });
  it('reads no speaker from an end card or transition', () => {
    for (const card of ['THE END', 'FADE IN', 'FADE OUT.', 'CUT TO BLACK', 'TITLE CARD']) {
      expect(filmSpokenLines(filmScript(`${card}\nFADE OUT.`).scenes)).toEqual([]);
    }
  });
});
