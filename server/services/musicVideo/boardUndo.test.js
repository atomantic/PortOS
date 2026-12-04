import { afterEach, describe, expect, it } from 'vitest';
import { applyBoardUndoEntry, clearBoardUndo, popBoardUndo, recordBoardUndo } from './boardUndo.js';
import { splitScene } from './projectsLogic.js';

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
