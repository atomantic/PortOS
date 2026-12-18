// Persist and reconcile a dockable workspace layout across presets and localStorage.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { focusDockPanel, reconcileDockTree } from '../lib/dockLayout.js';
import { safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../lib/safeStorage.js';

const storageKey = (workspaceId, version) => `portos.dock.${workspaceId}.v${version}`;

function loadInitialState(key, defaultLayout, presets, panelIds, followDefault) {
  const saved = safeReadJsonStorage(key, null);
  if (saved && saved.tree) {
    return {
      tree: reconcileDockTree(saved.tree, defaultLayout, panelIds),
      presetId: typeof saved.presetId === 'string' ? saved.presetId : null,
    };
  }
  return {
    tree: followDefault ? null : reconcileDockTree(defaultLayout, defaultLayout, panelIds),
    presetId: presets?.[0]?.id ?? 'default',
  };
}

/**
 * Manage a DockWorkspace's tree state with safeStorage persistence, preset
 * switching, layout reset, and panel-id reconciliation. With followDefault,
 * the untouched workspace follows its responsive template until edited.
 */
export default function useDockLayout({ workspaceId, version = 1, defaultLayout, presets = [], panelIds, followDefault = false }) {
  const key = storageKey(workspaceId, version);
  const panelKey = panelIds.join('|');
  const panelIdsRef = useRef(panelIds);
  panelIdsRef.current = panelIds;
  const defaultRef = useRef(defaultLayout);
  defaultRef.current = defaultLayout;

  const [state, setState] = useState(() => loadInitialState(key, defaultLayout, presets, panelIds, followDefault));

  // Reload when workspaceId/version changes (e.g. switching Dashboard layouts).
  const prevKeyRef = useRef(key);
  useEffect(() => {
    if (prevKeyRef.current === key) return;
    prevKeyRef.current = key;
    setState(loadInitialState(key, defaultRef.current, presets, panelIdsRef.current, followDefault));
  }, [key, presets, followDefault]);

  // Reconcile when available panel IDs change without wiping user arrangements.
  useEffect(() => {
    setState((prev) => {
      if (followDefault && !prev.tree) return prev;
      const reconciled = reconcileDockTree(prev.tree, defaultRef.current, panelIdsRef.current);
      if (JSON.stringify(reconciled) === JSON.stringify(prev.tree)) return prev;
      return { ...prev, tree: reconciled };
    });
  }, [panelKey, followDefault]);

  const persist = useCallback((nextState) => {
    safeWriteJsonStorage(key, nextState);
  }, [key]);

  const setLayout = useCallback((updater) => {
    setState((prev) => {
      const current = followDefault && !prev.tree ? defaultRef.current : prev.tree;
      const nextTree = typeof updater === 'function' ? updater(current) : updater;
      if (!nextTree || nextTree === current) return prev;
      const next = { tree: nextTree, presetId: null };
      persist(next);
      return next;
    });
  }, [persist, followDefault]);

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
    const tree = followDefault ? null : reconcileDockTree(defaultRef.current, defaultRef.current, panelIdsRef.current);
    setState({ tree, presetId: presets?.[0]?.id ?? 'default' });
  }, [key, presets, followDefault]);

  const focusPanel = useCallback((panelId) => {
    setState((prev) => {
      const current = followDefault && !prev.tree ? defaultRef.current : prev.tree;
      const nextTree = focusDockPanel(current, panelId);
      if (nextTree === current) return prev;
      const next = { ...prev, tree: nextTree };
      persist(next);
      return next;
    });
  }, [persist, followDefault]);

  const isModified = useMemo(() => state.presetId === null, [state.presetId]);

  return {
    layout: state.tree ?? (followDefault ? defaultLayout : null),
    setLayout,
    activePresetId: state.presetId,
    applyPreset,
    resetLayout,
    focusPanel,
    isModified,
  };
}
