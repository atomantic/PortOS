import { describe, expect, it } from 'vitest';
import { toggleAppFileIssues } from './appTaskOptions';

describe('toggleAppFileIssues', () => {
  const fixes = { fileIssuesCapable: true, taskMetadata: { fileIssues: false, useWorktree: true, openPR: true } };
  const files = { fileIssuesCapable: true, defaultFileIssues: true, taskMetadata: { useWorktree: false, openPR: false } };

  it('returns to the starting override after on and off, keeping the app\'s other choices', () => {
    for (const start of [null, { auditDepth: 'deep' }]) {
      const on = toggleAppFileIssues(fixes, start);
      expect(on).toEqual({ ...start, fileIssues: true, useWorktree: false, openPR: false, simplify: false });
      expect(toggleAppFileIssues(fixes, on)).toEqual(start);
    }
  });

  it('stores only the mode when the schedule itself files issues', () => {
    const off = toggleAppFileIssues(files, null);
    expect(off).toEqual({ fileIssues: false });
    expect(toggleAppFileIssues(files, off)).toBeNull();
  });
});
