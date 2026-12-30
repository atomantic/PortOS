import { afterEach, describe, expect, it } from 'vitest';
import { applyBoardUndoEntry, clearBoardUndo, popBoardUndo, recordBoardUndo } from './boardUndo.js';
import { mergeNextScene, removeScene, reorderScenes, splitScene } from './projects/projectsLogic.js';

const projectId = 'board-undo-test';

afterEach(() => clearBoardUndo(projectId));

describe('Music Video board undo shot approvals', () => {
  it('restores per-shot approvals after splitting a shot', () => {
    const approval = { basis: 'before-edit', approvedAt: '2026-01-01T00:00:00.000Z' };
    const before = {
      scenes: [{ sceneId: 'shot-1', label: 'Verse', startSec: 0, endSec: 8, prompt: '', framePrompt: '' }],
      productionReview: { shotApprovals: { 'shot-1': approval } },
    };
    recordBoardUndo(projectId, { label: 'split shot', before });
    const entry = popBoardUndo(projectId);

    const split = splitScene(before, 'shot-1', { atSec: 4 });
    const afterEdit = { ...split.project, productionReview: { shotApprovals: { 'shot-1': { basis: 'after-edit' } } } };
    expect(afterEdit.scenes).toHaveLength(2);
    expect(afterEdit.productionReview.shotApprovals).not.toEqual(before.productionReview.shotApprovals);
    expect(applyBoardUndoEntry(afterEdit, entry).productionReview.shotApprovals).toEqual(before.productionReview.shotApprovals);
  });

  it('removes shotApprovals when the snapshot had no per-shot approvals', () => {
    const before = { scenes: [], productionReview: { approvals: {} } };
    recordBoardUndo(projectId, { label: 'edit', before });
    const entry = popBoardUndo(projectId);

    const restored = applyBoardUndoEntry({ scenes: [], productionReview: { approvals: {}, shotApprovals: { shot: {} } } }, entry);
    expect(Object.hasOwn(restored.productionReview, 'shotApprovals')).toBe(false);
  });
});

describe('Music Video board undo three-way merge', () => {
  const shot = (sceneId, extra = {}) => ({ sceneId, label: sceneId, startSec: 0, endSec: 4, prompt: '', takes: [], ...extra });
  const undoOf = (before, after) => {
    recordBoardUndo(projectId, { label: 'edit', before: { scenes: before }, after: { scenes: after } });
    return popBoardUndo(projectId);
  };

  it('undoes a changed opening length without undoing later sound edits', () => {
    const opening = (durationSec, mix = {}) => shot('a', { preMusic: { durationSec, clipVolume: null, layers: [], ...mix } });
    const entry = undoOf([opening(4)], [opening(6)]);
    const mix = { clipVolume: 0.4, layers: [{ effect: 'mains-hum', volume: 0.2 }] };
    const restored = applyBoardUndoEntry({ scenes: [opening(6, mix)] }, entry);
    expect(restored.scenes).toEqual([expect.objectContaining({ preMusic: { durationSec: 4, ...mix } })]);
  });

  it('keeps a shot added after the edit next to its current neighbour', () => {
    const entry = undoOf([shot('a'), shot('b'), shot('c')], [shot('a'), shot('c')]);
    const current = { scenes: [shot('a'), shot('n'), shot('c', { takes: [{ takeId: 't' }] })] };
    const restored = applyBoardUndoEntry(current, entry).scenes;
    expect(restored.map((s) => s.sceneId)).toEqual(['a', 'n', 'b', 'c']);
    expect(restored[3].takes).toEqual([{ takeId: 't' }]);
  });

  it('removes a shot the edit created when it is unchanged and refuses when it gained work', () => {
    const entry = undoOf([shot('a', { endSec: 8 })], [shot('a', { endSec: 4 }), shot('a2', { startSec: 4, endSec: 8 })]);
    const untouched = { scenes: [shot('a', { endSec: 4 }), shot('a2', { startSec: 4, endSec: 8 })] };
    expect(applyBoardUndoEntry(untouched, entry).scenes.map((s) => [s.sceneId, s.endSec])).toEqual([['a', 8]]);
    const worked = { scenes: [shot('a', { endSec: 4 }), shot('a2', { startSec: 4, endSec: 8, prompt: 'new' })] };
    expect(() => applyBoardUndoEntry(worked, entry)).toThrow(expect.objectContaining({ code: 'BOARD_CHANGED_SINCE_EDIT', status: 409 }));
  });
});

describe('Music Video board undo keeps approvals given since the edit', () => {
  const shot = (sceneId, extra = {}) => ({ sceneId, label: sceneId, startSec: 0, endSec: 4, prompt: '', takes: [], ...extra });
  const lock = (basis) => ({ basis, approvedAt: '2026-01-01T00:00:00.000Z' });
  const undoOf = (before, after) => {
    recordBoardUndo(projectId, { label: 'edit', before, after });
    return popBoardUndo(projectId);
  };

  it('delete shot A, approve shots B and C, undo: A is back and B and C stay approved', () => {
    const before = { scenes: [shot('a'), shot('b'), shot('c')], productionReview: { shotApprovals: { a: lock('a1') } } };
    const after = { scenes: [shot('b'), shot('c')], productionReview: { shotApprovals: { a: lock('a1') } } };
    const entry = undoOf(before, after);
    const current = { scenes: [shot('b'), shot('c')], productionReview: { shotApprovals: { a: lock('a1'), b: lock('b1'), c: lock('c1') } } };
    const restored = applyBoardUndoEntry(current, entry);
    expect(restored.scenes.map((s) => s.sceneId)).toEqual(['a', 'b', 'c']);
    expect(restored.productionReview.shotApprovals).toEqual({ a: lock('a1'), b: lock('b1'), c: lock('c1') });
  });

  it('puts back an approval the edit itself cleared and drops one it created, keeping the rest', () => {
    const before = { scenes: [shot('a'), shot('b')], productionReview: { shotApprovals: { a: lock('a1'), d: lock('d1') } } };
    const after = { scenes: [shot('a'), shot('b')], productionReview: { shotApprovals: { b: lock('b-edit'), d: lock('d1') } } };
    const entry = undoOf(before, after);
    const current = { scenes: [shot('a'), shot('b')], productionReview: { shotApprovals: { b: lock('b-edit'), c: lock('c-later'), d: lock('d-later') } } };
    expect(applyBoardUndoEntry(current, entry).productionReview.shotApprovals).toEqual({ a: lock('a1'), c: lock('c-later'), d: lock('d-later') });
  });

  it('keeps whole-board approvals and the song revision the edit left alone, restores the ones it changed', () => {
    const board = (songRevision, approvals) => ({ scenes: [shot('a')], songRevision, productionReview: { approvals } });
    const untouched = undoOf(board(1, { storyboard: lock('s1') }), board(1, { storyboard: lock('s1') }));
    const current = board(2, { storyboard: lock('s2'), art: lock('art') });
    const kept = applyBoardUndoEntry(current, untouched);
    expect(kept.songRevision).toBe(2);
    expect(kept.productionReview.approvals).toEqual({ storyboard: lock('s2'), art: lock('art') });

    const changed = undoOf(board(1, { storyboard: lock('s1') }), board(3, {}));
    const reverted = applyBoardUndoEntry(board(3, { art: lock('art') }), changed);
    expect(reverted.songRevision).toBe(1);
    expect(reverted.productionReview.approvals).toEqual({ storyboard: lock('s1') });
  });

  it('restores an old-format entry (no after board) wholesale, as before', () => {
    const before = { scenes: [shot('a')], songRevision: 1, productionReview: { approvals: { storyboard: lock('s1') }, shotApprovals: { a: lock('a1') } } };
    recordBoardUndo(projectId, { label: 'recut to pacing', before });
    const entry = popBoardUndo(projectId);
    const current = { scenes: [shot('a'), shot('n', { takes: [{ takeId: 't' }] })], songRevision: 2,
      productionReview: { approvals: { storyboard: lock('s2') }, shotApprovals: { a: lock('a2'), n: lock('n1') } } };
    const restored = applyBoardUndoEntry(current, entry);
    expect(restored.scenes).toEqual(before.scenes);
    expect(restored.songRevision).toBe(1);
    expect(restored.productionReview).toEqual(before.productionReview);
  });
});

describe('Music Video board undo storyboard rows', () => {
  const shot = (sceneId, startSec, endSec) => ({ sceneId, label: sceneId, startSec, endSec, prompt: '', framePrompt: '', takes: [] });
  const row = (sceneId, startSec, endSec) => ({ id: `row-${sceneId}`, sceneId, startSec, endSec, action: `Action ${sceneId}`, staging: '', camera: '', transition: 'Cut', lyricCueIds: [] });
  const board = () => ({
    scenes: [shot('a', 0, 4), shot('b', 4, 8), shot('c', 8, 12)],
    productionReview: { draft: { storyboard: [row('a', 0, 4), row('b', 4, 8), row('c', 8, 12)] } },
  });

  it.each([
    ['delete', (project) => removeScene(project, 'b')],
    ['reorder', (project) => reorderScenes(project, ['c', 'b', 'a'])],
    ['split', (project) => splitScene(project, 'a', { atSec: 2 }).project],
    ['merge', (project) => mergeNextScene(project, 'a').project],
  ])('puts the rows back after a %s', (_name, edit) => {
    const before = board();
    const after = edit(before);
    expect(after.productionReview.draft.storyboard).not.toEqual(before.productionReview.draft.storyboard);
    recordBoardUndo(projectId, { label: 'edit', before, after });
    expect(applyBoardUndoEntry(after, popBoardUndo(projectId)).productionReview.draft.storyboard).toEqual(before.productionReview.draft.storyboard);
  });

  it('keeps row text written since the edit', () => {
    const before = board();
    const after = removeScene(before, 'b');
    recordBoardUndo(projectId, { label: 'edit', before, after });
    const draft = after.productionReview.draft;
    const current = { ...after, productionReview: { draft: { ...draft, storyboard: draft.storyboard.map((r) => (r.sceneId === 'c' ? { ...r, action: 'Rewritten' } : r)) } } };
    expect(applyBoardUndoEntry(current, popBoardUndo(projectId)).productionReview.draft.storyboard.map((r) => r.action)).toEqual(['Action a', 'Action b', 'Rewritten']);
  });
});
