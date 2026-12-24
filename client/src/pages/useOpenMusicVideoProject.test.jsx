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
import { settleTypedFields, typeProjectFields } from '../components/musicVideo/typedProjectFields.js';
import useOpenMusicVideoProject, { acceptsIncoming } from './useOpenMusicVideoProject.js';

const rec = (updatedAt, extra = {}) => ({ id: 'p1', name: 'n', updatedAt, scenes: [], ...extra });

function mount(initial) {
  return renderHook(() => {
    const [selectedProject, setSelectedProject] = useState(initial);
    const [, setItems] = useState([]);
    const open = useOpenMusicVideoProject({ selectedId: 'p1', selectedProject, setSelectedProject, summaries: { setItems } });
    return { ...open, selectedProject,
      type: (patch) => setSelectedProject((project) => typeProjectFields(project, patch)),
      settle: (patch) => setSelectedProject((project) => settleTypedFields(project, patch)) };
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

  it('keeps lyric text being typed when a clip lands, and takes the rest of the newer record', async () => {
    const cues = [{ id: 'a', text: 'First', startSec: 1 }, { id: 'b', text: 'Second', startSec: 3 }];
    const { result } = mount(rec('2026-01-01T00:00:01Z', { lyricCues: cues, titleCard: { title: 'Song' } }));
    act(() => { result.current.type({ lyricCues: [{ ...cues[0], text: 'First li' }, cues[1]] }); });
    const aligned = [{ ...cues[0], startSec: 1.2 }, { ...cues[1], startSec: 3.4 }];
    getMusicVideoProject.mockResolvedValueOnce(rec('2026-01-01T00:00:02Z', { lyricCues: aligned, titleCard: { title: 'Renamed' } }));
    await act(async () => { await result.current.reloadOpenProject('p1'); });
    expect(result.current.selectedProject.lyricCues).toEqual([{ id: 'a', text: 'First li', startSec: 1.2 }, aligned[1]]);
    expect(result.current.selectedProject.titleCard).toEqual({ title: 'Renamed' });

    // Saved, so the next record is the truth again.
    const saved = result.current.selectedProject.lyricCues;
    act(() => { result.current.settle({ lyricCues: saved }); });
    getMusicVideoProject.mockResolvedValueOnce(rec('2026-01-01T00:00:03Z', { lyricCues: [{ ...saved[0], text: 'Edited elsewhere' }, saved[1]] }));
    await act(async () => { await result.current.reloadOpenProject('p1'); });
    expect(result.current.selectedProject.lyricCues[0].text).toBe('Edited elsewhere');
  });
});
