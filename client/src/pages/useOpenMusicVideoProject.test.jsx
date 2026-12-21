import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useState } from 'react';

vi.mock('../services/apiMusicVideo.js', () => ({ getMusicVideoProject: vi.fn() }));
vi.mock('../services/socket', () => ({ default: { id: 'tab-1' } }));
vi.mock('../hooks/useSocketEvent', () => ({
  subscribeSocketEvent: vi.fn(() => () => {}),
  subscribeSocketReconcile: vi.fn(() => () => {}),
}));
vi.mock('../components/ui/Toast', () => ({ default: { info: vi.fn() } }));

import { getMusicVideoProject } from '../services/apiMusicVideo.js';
import useOpenMusicVideoProject, { acceptsIncoming } from './useOpenMusicVideoProject.js';

const rec = (updatedAt, extra = {}) => ({ id: 'p1', name: 'n', updatedAt, scenes: [], ...extra });

function mount(initial) {
  return renderHook(() => {
    const [selectedProject, setSelectedProject] = useState(initial);
    const [items, setItems] = useState([]);
    const open = useOpenMusicVideoProject({ selectedId: 'p1', selectedProject, setSelectedProject, summaries: { setItems } });
    return { ...open, selectedProject };
  });
}

describe('acceptsIncoming', () => {
  it('rejects anything older than the applied revision, for every source', () => {
    for (const source of ['push', 'read', 'edit']) {
      expect(acceptsIncoming({ updatedAt: '2026-01-01T00:00:01Z' }, source, { appliedAt: '2026-01-01T00:00:02Z' })).toBe(false);
    }
  });
  it('lets an equal revision through', () => {
    for (const source of ['push', 'read', 'edit']) {
      expect(acceptsIncoming({ updatedAt: '2026-01-01T00:00:02Z' }, source, { appliedAt: '2026-01-01T00:00:02Z', held: { updatedAt: '2026-01-01T00:00:02Z' } })).toBe(true);
    }
  });
  it('checks the held copy for pushes and reads but not for edit diffs', () => {
    const held = { updatedAt: '2026-01-01T00:00:05Z', sceneIds: [], scenes: [] };
    expect(acceptsIncoming({ updatedAt: '2026-01-01T00:00:03Z' }, 'push', { held })).toBe(false);
    expect(acceptsIncoming({ updatedAt: '2026-01-01T00:00:03Z' }, 'read', { held })).toBe(false);
    expect(acceptsIncoming({ updatedAt: '2026-01-01T00:00:03Z' }, 'edit', { held })).toBe(true);
  });
  it('accepts when a revision is absent', () => {
    expect(acceptsIncoming({ updatedAt: undefined }, 'push', { appliedAt: '2026-01-01T00:00:02Z' })).toBe(true);
  });
});

describe('useOpenMusicVideoProject', () => {
  beforeEach(() => { getMusicVideoProject.mockReset(); });

  it('ignores a socket frame older than a revision the page already applied', () => {
    // The ledger is ahead of the held copy (an edit reply applied, its record not yet committed here),
    // so only the ledger can tell the frame is stale.
    const { result } = mount(rec('2026-01-01T00:00:01Z'));
    act(() => { result.current.resetApplied(rec('2026-01-01T00:00:05Z')); });
    act(() => { result.current.replaceProject(rec('2026-01-01T00:00:03Z', { name: 'stale-frame' })); });
    expect(result.current.selectedProject.name).toBe('n');
    act(() => { result.current.replaceProject(rec('2026-01-01T00:00:05Z', { name: 'current-frame' })); });
    expect(result.current.selectedProject.name).toBe('current-frame');
  });

  it('applies an equal-revision push', () => {
    const { result } = mount(rec('2026-01-01T00:00:01Z'));
    act(() => { result.current.replaceProject(rec('2026-01-01T00:00:01Z', { name: 'rolled-back' })); });
    expect(result.current.selectedProject.name).toBe('rolled-back');
  });

  it('refuses a fetched read older than an applied edit and reads again', async () => {
    const { result } = mount(rec('2026-01-01T00:00:01Z'));
    act(() => { result.current.applyEdit('p1', { updatedAt: '2026-01-01T00:00:05Z', sceneIds: [], scenes: [] }); });
    getMusicVideoProject
      .mockResolvedValueOnce(rec('2026-01-01T00:00:02Z', { name: 'old-read' }))
      .mockResolvedValueOnce(rec('2026-01-01T00:00:06Z', { name: 'newer-read' }));
    await act(async () => { await result.current.reloadOpenProject('p1'); });
    expect(getMusicVideoProject).toHaveBeenCalledTimes(2);
    expect(result.current.selectedProject.name).toBe('newer-read');
  });
});
