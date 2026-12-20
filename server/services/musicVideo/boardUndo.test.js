import { afterEach, describe, expect, it } from 'vitest';
import { applyBoardUndoEntry, clearBoardUndo, popBoardUndo, recordBoardUndo } from './boardUndo.js';
import { splitScene } from './projects/projectsLogic.js';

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
