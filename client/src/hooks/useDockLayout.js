// Persist and reconcile a dockable workspace layout across presets and localStorage.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { focusDockPanel, reconcileDockTree } from '../lib/dockLayout.js';
import { safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../lib/safeStorage.js';

const storageKey = (workspaceId, version) => `portos.dock.${workspaceId}.v${version}`;

function loadInitialState(key, defaultLayout, presets, panelIds) {
  const saved = safeReadJsonStorage(key, null);
  if (saved && saved.tree) {
    return {
      tree: reconcileDockTree(saved.tree, defaultLayout, panelIds),
      presetId: typeof saved.presetId === 'string' ? saved.presetId : null,
    };
  }
  return {
    tree: reconcileDockTree(defaultLayout, defaultLayout, panelIds),
    presetId: presets?.[0]?.id ?? 'default',
  };
}

/**
 * Manage a DockWorkspace's tree state with safeStorage persistence, preset
 * switching, layout reset, and panel-id reconciliation.
 */
export default function useDockLayout({ workspaceId, version = 1, defaultLayout, presets = [], panelIds }) {
  const key = storageKey(workspaceId, version);
  const panelKey = panelIds.join('|');
  const panelIdsRef = useRef(panelIds);
  panelIdsRef.current = panelIds;
  const defaultRef = useRef(defaultLayout);
  defaultRef.current = defaultLayout;

  const [state, setState] = useState(() => loadInitialState(key, defaultLayout, presets, panelIds));

  // Reload when workspaceId/version changes (e.g. switching Dashboard layouts).
  const prevKeyRef = useRef(key);
  useEffect(() => {
    if (prevKeyRef.current === key) return;
    prevKeyRef.current = key;
    setState(loadInitialState(key, defaultRef.current, presets, panelIdsRef.current));
  }, [key, presets]);

  // Reconcile when available panel IDs change without wiping user arrangements.
  useEffect(() => {
    setState((prev) => {
      const reconciled = reconcileDockTree(prev.tree, defaultRef.current, panelIdsRef.current);
      if (JSON.stringify(reconciled) === JSON.stringify(prev.tree)) return prev;
      return { ...prev, tree: reconciled };
    });
  }, [panelKey]);

  const persist = useCallback((nextState) => {
    safeWriteJsonStorage(key, nextState);
  }, [key]);

  const setLayout = useCallback((updater) => {
    setState((prev) => {
      const nextTree = typeof updater === 'function' ? updater(prev.tree) : updater;
      if (!nextTree || nextTree === prev.tree) return prev;
      const next = { tree: nextTree, presetId: null };
      persist(next);
      return next;
    });
  }, [persist]);

  const applyPreset = useCallback((presetId) => {
    const preset = presets.find((p) => p.id === presetId);
    const template = preset ? preset.layout : defaultRef.current;
    const reconciled = reconcileDockTree(template, defaultRef.current, panelIdsRef.current);
    const next = { tree: reconciled, presetId: preset ? preset.id : presets?.[0]?.id ?? 'default' };
    setState(next);
    persist(next);
  }, [presets, persist]);

  const resetLayout = useCallback(() => {
    safeRemoveStorage(key);
    const reconciled = reconcileDockTree(defaultRef.current, defaultRef.current, panelIdsRef.current);
    setState({ tree: reconciled, presetId: presets?.[0]?.id ?? 'default' });
  }, [key, presets]);

  const focusPanel = useCallback((panelId) => {
    setState((prev) => {
      const nextTree = focusDockPanel(prev.tree, panelId);
      if (nextTree === prev.tree) return prev;
      const next = { ...prev, tree: nextTree };
      persist(next);
      return next;
    });
  }, [persist]);

  const isModified = useMemo(() => state.presetId === null, [state.presetId]);

  return {
    layout: state.tree,
    setLayout,
    activePresetId: state.presetId,
    applyPreset,
    resetLayout,
    focusPanel,
    isModified,
  };
}
