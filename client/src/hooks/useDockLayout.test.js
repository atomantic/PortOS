import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createDockPane, createDockSplit, moveDockTab } from '../lib/dockLayout.js';
import { VOICE_DOCK } from '../components/voice/studio/voiceDockLayout.js';
import useDockLayout from './useDockLayout.js';

const panelIds = ['a', 'b', 'c'];
const defaultLayout = createDockSplit('root', 'row', [
  createDockPane('left', ['a']),
  createDockPane('right', ['b', 'c'], 'b'),
]);
const focusLayout = createDockPane('only', ['a', 'b', 'c'], 'a');
const presets = [
  { id: 'default', label: 'Default', layout: defaultLayout },
  { id: 'focus', label: 'Focus', layout: focusLayout },
];

describe('useDockLayout', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('persists layout edits, switches presets, focuses panels, and resets cleanly', () => {
    const { result, unmount } = renderHook(() => useDockLayout({
      workspaceId: 'test-ws',
      version: 1,
      defaultLayout,
      presets,
      panelIds,
    }));

    expect(result.current.activePresetId).toBe('default');
    expect(result.current.isModified).toBe(false);

    act(() => {
      result.current.setLayout((tree) => moveDockTab(tree, 'c', { kind: 'center', paneId: 'left' }));
    });
    expect(result.current.isModified).toBe(true);
    unmount();

    // Reloading from localStorage restores the moved tab
    const restored = renderHook(() => useDockLayout({
      workspaceId: 'test-ws',
      version: 1,
      defaultLayout,
      presets,
      panelIds,
    }));
    expect(restored.result.current.layout.children[0].tabs).toEqual(['a', 'c']);

    act(() => { restored.result.current.applyPreset('focus'); });
    expect(restored.result.current.activePresetId).toBe('focus');
    expect(restored.result.current.layout.type).toBe('pane');

    act(() => { restored.result.current.focusPanel('c'); });
    expect(restored.result.current.layout.activeTab).toBe('c');

    act(() => { restored.result.current.resetLayout(); });
    expect(restored.result.current.activePresetId).toBe('default');
    expect(restored.result.current.layout.type).toBe('split');
  });

  it('retains existing v1 custom voice-studio dock arrangements and applies updated defaults on untouched or reset layouts', () => {
    const customTree = createDockSplit('studio', 'row', [
      createDockSplit('left', 'col', [createDockPane('voices', ['library']), createDockPane('target', ['cast'])], [0.7, 0.3]),
      createDockSplit('center', 'col', [createDockPane('timeline', ['editor']), createDockPane('takes', ['outputs'])], [0.6, 0.4]),
      createDockPane('right', ['controls']),
    ], [0.35, 0.4, 0.25]);
    localStorage.setItem('portos.dock.voice-studio.v1', JSON.stringify({ tree: customTree, presetId: null }));

    const { result } = renderHook(() => useDockLayout(VOICE_DOCK));
    expect(result.current.isModified).toBe(true);
    expect(result.current.layout.sizes).toEqual([0.35, 0.4, 0.25]);
    expect(result.current.layout.children[0].sizes).toEqual([0.7, 0.3]);

    act(() => { result.current.resetLayout(); });
    expect(result.current.isModified).toBe(false);
    expect(result.current.activePresetId).toBe('studio');
    expect(result.current.layout.sizes).toEqual([0.26, 0.47, 0.27]);
    expect(result.current.layout.children[0].sizes).toEqual([0.5, 0.5]);
  });

  it('isolates filtered edits, focus, presets, and resets so restoring hidden panels recovers the full custom tree', () => {
    const baseKey = 'portos.dock.filter-ws.v1';
    const filteredKey = `${baseKey}.filtered`;
    const customTree = createDockSplit('root', 'row', [
      createDockPane('left', ['c', 'a'], 'c'),
      createDockPane('right', ['b'], 'b'),
    ]);
    localStorage.setItem(baseKey, JSON.stringify({ tree: customTree, presetId: null }));

    const { result, rerender } = renderHook(
      ({ ids, isFiltered }) => useDockLayout({
        workspaceId: 'filter-ws',
        version: 1,
        defaultLayout,
        presets,
        panelIds: ids,
        followDefault: true,
        isFiltered,
      }),
      { initialProps: { ids: ['a', 'b'], isFiltered: true } },
    );

    // Filtered view starts by projecting the all-sections custom tree without losing 'c' in base storage.
    expect(result.current.layout.children[0].tabs).toEqual(['a']);
    expect(result.current.layout.children[1].tabs).toEqual(['b']);

    // Edit while filtered (move 'b' into 'left'), then apply preset, focus, and reset.
    act(() => {
      result.current.setLayout((tree) => moveDockTab(tree, 'b', { kind: 'center', paneId: 'left' }));
    });
    expect(result.current.layout.tabs).toEqual(['a', 'b']);
    expect(JSON.parse(localStorage.getItem(baseKey)).tree).toEqual(customTree);
    expect(JSON.parse(localStorage.getItem(filteredKey)).tree.tabs).toEqual(['a', 'b']);

    act(() => { result.current.focusPanel('a'); });
    expect(result.current.layout.activeTab).toBe('a');
    expect(JSON.parse(localStorage.getItem(baseKey)).tree).toEqual(customTree);

    act(() => { result.current.applyPreset('focus'); });
    expect(result.current.activePresetId).toBe('focus');
    expect(JSON.parse(localStorage.getItem(baseKey)).tree).toEqual(customTree);

    act(() => { result.current.resetLayout(); });
    expect(localStorage.getItem(filteredKey)).toBeNull();
    expect(JSON.parse(localStorage.getItem(baseKey)).tree).toEqual(customTree);

    // Show all sections again: restores 'c' in its custom pane and tab order.
    rerender({ ids: ['a', 'b', 'c'], isFiltered: false });
    expect(result.current.layout).toEqual(customTree);
  });

  it('migrates once from an older version key, exposes migrationMeta, and removes the old key only after v2 save succeeds', () => {
    const v1Key = 'portos.dock.migrate-ws.v1';
    const v2Key = 'portos.dock.migrate-ws.v2';
    const v1Tree = createDockSplit('root', 'row', [
      createDockPane('left', ['a']),
      createDockPane('right', ['legacy-1', 'c'], 'legacy-1'),
    ], [0.35, 0.65]);
    localStorage.setItem(v1Key, JSON.stringify({ tree: v1Tree, presetId: 'focus' }));

    const migrate = vi.fn(({ saved }) => ({
      tree: createDockSplit('root', 'row', [
        createDockPane('left', ['a']),
        createDockPane('right', ['b', 'c'], 'b'),
      ], saved.tree.sizes),
      presetId: saved.presetId,
      meta: { activeSection: 'legacy-1' },
    }));

    const { result, unmount } = renderHook(() => useDockLayout({
      workspaceId: 'migrate-ws',
      version: 2,
      defaultLayout,
      presets,
      panelIds,
      migrate,
    }));

    expect(migrate).toHaveBeenCalledTimes(1);
    expect(result.current.layout.sizes).toEqual([0.35, 0.65]);
    expect(result.current.activePresetId).toBe('focus');
    expect(result.current.migrationMeta).toEqual({ activeSection: 'legacy-1' });
    expect(JSON.parse(localStorage.getItem(v2Key)).tree.sizes).toEqual([0.35, 0.65]);
    expect(JSON.parse(localStorage.getItem(v2Key)).presetId).toBe('focus');
    expect(localStorage.getItem(v1Key)).toBeNull();
    unmount();

    // Subsequent mount reads v2 directly without re-running migrate.
    migrate.mockClear();
    const second = renderHook(() => useDockLayout({
      workspaceId: 'migrate-ws',
      version: 2,
      defaultLayout,
      presets,
      panelIds,
      migrate,
    }));
    expect(migrate).not.toHaveBeenCalled();
    expect(second.result.current.layout.sizes).toEqual([0.35, 0.65]);
    expect(second.result.current.activePresetId).toBe('focus');
    expect(second.result.current.migrationMeta).toBeNull();
  });

  it('keeps the v1 storage entry intact when saving the migrated v2 state fails', () => {
    const v1Key = 'portos.dock.fail-save-ws.v1';
    const v2Key = 'portos.dock.fail-save-ws.v2';
    const v1Payload = JSON.stringify({
      tree: createDockSplit('root', 'row', [
        createDockPane('left', ['a']),
        createDockPane('right', ['b', 'c'], 'c'),
      ], [0.4, 0.6]),
      presetId: null,
    });
    const backing = new Map([[v1Key, v1Payload]]);
    const removeSpy = vi.fn((key) => backing.delete(key));
    vi.stubGlobal('localStorage', {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key) => {
        if (key === v2Key) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      },
      removeItem: removeSpy,
      clear: () => backing.clear(),
    });

    try {
      const migrate = ({ saved }) => ({ tree: saved.tree, presetId: saved.presetId, meta: { from: 1 } });
      const { result } = renderHook(() => useDockLayout({
        workspaceId: 'fail-save-ws',
        version: 2,
        defaultLayout,
        presets,
        panelIds,
        migrate,
      }));

      expect(result.current.layout.sizes).toEqual([0.4, 0.6]);
      expect(result.current.migrationMeta).toEqual({ from: 1 });
      expect(backing.get(v1Key)).toBe(v1Payload);
      expect(backing.has(v2Key)).toBe(false);
      expect(removeSpy).not.toHaveBeenCalledWith(v1Key);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
