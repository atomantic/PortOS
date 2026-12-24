// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { groupMusicVideoProjects, projectRunPill, shownMusicVideoVersionIndex } from './musicVideoProjectList.js';

describe('groupMusicVideoProjects', () => {
  const projects = [
    { id: 'a1', name: 'Alpha', version: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
    { id: 'a2', name: 'Alpha v2', version: 2, rootProjectId: 'a1', createdAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-03T00:00:00Z' },
    { id: 'b1', name: 'Beta', version: 1, createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' },
  ];

  it('collapses forks under their root with the newest version number first', () => {
    const alpha = groupMusicVideoProjects(projects).find((g) => g.rootId === 'a1');
    expect(alpha.versions.map((v) => v.id)).toEqual(['a2', 'a1']);
  });

  it('keeps the order the projects arrive in, so the server sort decides group order', () => {
    expect(groupMusicVideoProjects(projects).map((g) => g.rootId)).toEqual(['a1', 'b1']);
    expect(groupMusicVideoProjects([...projects].reverse()).map((g) => g.rootId)).toEqual(['b1', 'a1']);
  });

  // The library asks the server for one of three orders and passes the page through unchanged.
  describe.each([
    ['updated', (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)],
    ['name', (a, b) => a.name.localeCompare(b.name)],
    ['created', (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)],
  ])('sort=%s', (_sort, compare) => {
    const library = [
      { id: 'm', name: 'Mango', version: 1, createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-03-01T00:00:00Z' },
      { id: 'a', name: 'Apple', version: 1, createdAt: '2026-01-04T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' },
      { id: 'z', name: 'Zebra', version: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' },
      { id: 'z2', name: 'Zebra', version: 2, rootProjectId: 'z', createdAt: '2026-01-06T00:00:00Z', updatedAt: '2026-02-02T00:00:00Z' },
    ];
    const serverOrder = [...library].sort(compare);
    // A group sits where its first version in the server order sits.
    const expectedRoots = [...new Set(serverOrder.map((p) => p.rootProjectId || p.id))];

    it('keeps the server order of the groups', () => {
      expect(groupMusicVideoProjects(serverOrder).map((g) => g.rootId)).toEqual(expectedRoots);
    });
  });

  it('gives a group the position of its first project even when a later page adds versions', () => {
    const firstPage = [{ id: 'b1', name: 'Beta', version: 1 }, { id: 'a1', name: 'Alpha', version: 1 }];
    const laterPage = [{ id: 'a2', name: 'Alpha', version: 2, rootProjectId: 'a1' }];
    const groups = groupMusicVideoProjects([...firstPage, ...laterPage]);
    expect(groups.map((g) => g.rootId)).toEqual(['b1', 'a1']);
    expect(groups[1].versions.map((v) => v.id)).toEqual(['a2', 'a1']);
  });

  it('filters by name, keeping only matching versions', () => {
    const groups = groupMusicVideoProjects(projects, ' v2 ');
    expect(groups).toHaveLength(1);
    expect(groups[0].versions.map((v) => v.id)).toEqual(['a2']);
  });
});

describe('shownMusicVideoVersionIndex', () => {
  // A fork can be older than its root: v2 was made first but edited last, so v1 (index 1) is the shown one.
  const versions = [
    { id: 'v3', version: 3, updatedAt: '2026-01-03T00:00:00Z' },
    { id: 'v2', version: 2, updatedAt: '2026-05-01T00:00:00Z' },
    { id: 'v1', version: 1, updatedAt: '2026-02-01T00:00:00Z' },
  ];

  it('shows the most recently edited version when nothing is picked', () => {
    expect(shownMusicVideoVersionIndex(versions, undefined)).toBe(1);
  });

  it('shows the picked version while it is still in the group', () => {
    expect(shownMusicVideoVersionIndex(versions, 'v3')).toBe(0);
  });

  it('falls back to the most recently edited version when the pick is gone', () => {
    expect(shownMusicVideoVersionIndex(versions, 'removed')).toBe(1);
  });
});

describe('projectRunPill', () => {
  it('reports interrupted, needs-you and running autonomous runs', () => {
    expect(projectRunPill({ id: 'p', autonomousRun: { status: 'running', interrupted: true } }).id).toBe('interrupted');
    expect(projectRunPill({ id: 'p', autonomousRun: { status: 'awaiting-approval', awaiting: 'lyrics' } }).id).toBe('needs-you');
    expect(projectRunPill({ id: 'p', autonomousRun: { status: 'running', stage: 'lyrics' } }).id).toBe('running');
  });

  it('is null for an idle new project', () => {
    expect(projectRunPill({ id: 'p', status: 'draft' })).toBeNull();
  });
});
