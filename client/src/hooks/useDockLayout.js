// Persist and reconcile a dockable workspace layout across presets and localStorage.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { focusDockPanel, listDockPanes, reconcileDockTree } from '../lib/dockLayout.js';
import { safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../lib/safeStorage.js';

const storageKey = (workspaceId, version) => `portos.dock.${workspaceId}.v${version}`;

function treeHasHiddenPanels(tree, panelIds) {
  if (!tree) return false;
  const valid = new Set(panelIds);
  return listDockPanes(tree).some((pane) => pane.tabs.some((id) => !valid.has(id)));
}

function loadState(baseKey, filteredKey, defaultLayout, presets, panelIds, followDefault, isFiltered) {
  const baseSaved = safeReadJsonStorage(baseKey, null);
  const isolated = Boolean(isFiltered) || (followDefault && treeHasHiddenPanels(baseSaved?.tree, panelIds));
  if (isolated) {
    const filteredSaved = safeReadJsonStorage(filteredKey, null);
    if (filteredSaved?.tree) {
      return {
        isolated: true,
        tree: followDefault ? filteredSaved.tree : reconcileDockTree(filteredSaved.tree, defaultLayout, panelIds),
        presetId: typeof filteredSaved.presetId === 'string' ? filteredSaved.presetId : null,
      };
    }
    if (baseSaved?.tree) {
      return {
        isolated: true,
        tree: followDefault ? baseSaved.tree : reconcileDockTree(baseSaved.tree, defaultLayout, panelIds),
        presetId: typeof baseSaved.presetId === 'string' ? baseSaved.presetId : null,
      };
    }
    return {
      isolated: true,
      tree: followDefault ? null : reconcileDockTree(defaultLayout, defaultLayout, panelIds),
      presetId: presets?.[0]?.id ?? 'default',
    };
  }

  if (baseSaved?.tree) {
    return {
      isolated: false,
      tree: followDefault ? baseSaved.tree : reconcileDockTree(baseSaved.tree, defaultLayout, panelIds),
      presetId: typeof baseSaved.presetId === 'string' ? baseSaved.presetId : null,
    };
  }
  return {
    isolated: false,
    tree: followDefault ? null : reconcileDockTree(defaultLayout, defaultLayout, panelIds),
    presetId: presets?.[0]?.id ?? 'default',
  };
}

/**
 * Manage a DockWorkspace's tree state with safeStorage persistence, preset
 * switching, layout reset, and panel-id reconciliation. With followDefault,
 * the untouched workspace follows its responsive template until edited.
 * When `isFiltered` is true or the saved all-sections tree contains panels not
 * in `panelIds`, edits are isolated in a separate filtered storage key so
 * restoring hidden sections recovers the user's full arrangement.
 */
export default function useDockLayout({
  workspaceId,
  version = 1,
  defaultLayout,
  presets = [],
  panelIds,
  followDefault = false,
  isFiltered = false,
}) {
  const baseKey = storageKey(workspaceId, version);
  const filteredKey = `${baseKey}.filtered`;
  const panelKey = panelIds.join('|');
  const panelIdsRef = useRef(panelIds);
  panelIdsRef.current = panelIds;
  const defaultRef = useRef(defaultLayout);
  defaultRef.current = defaultLayout;
  const presetsRef = useRef(presets);
  presetsRef.current = presets;

  const [state, setState] = useState(() => loadState(baseKey, filteredKey, defaultLayout, presets, panelIds, followDefault, isFiltered));

  // Reload when workspaceId/version, filter state, or followDefault panel visibility changes.
  const stateSignature = `${baseKey}\0${isFiltered ? '1' : '0'}\0${followDefault ? panelKey : ''}`;
  const prevSignatureRef = useRef(stateSignature);
  useEffect(() => {
    if (prevSignatureRef.current === stateSignature) return;
    prevSignatureRef.current = stateSignature;
    setState(loadState(baseKey, filteredKey, defaultRef.current, presetsRef.current, panelIdsRef.current, followDefault, isFiltered));
  }, [stateSignature, baseKey, filteredKey, followDefault, isFiltered]);

  // Reconcile when available panel IDs change without wiping user arrangements.
  useEffect(() => {
    if (followDefault) return;
    setState((prev) => {
      const reconciled = reconcileDockTree(prev.tree, defaultRef.current, panelIdsRef.current);
      if (JSON.stringify(reconciled) === JSON.stringify(prev.tree)) return prev;
      return { ...prev, tree: reconciled };
    });
  }, [panelKey, followDefault]);

  // Dashboard widgets can appear after the cached first paint. Project the
  // saved tree onto today's visible panels without forgetting their tab order.
  const layout = useMemo(() => {
    if (!followDefault) return state.tree;
    return state.tree ? reconcileDockTree(state.tree, defaultLayout, panelIds) : defaultLayout;
  }, [state.tree, defaultLayout, panelIds, followDefault]);
  const visibleTree = useCallback((tree) => {
    if (!followDefault) return tree;
    return tree ? reconcileDockTree(tree, defaultRef.current, panelIdsRef.current) : defaultRef.current;
  }, [followDefault]);

  const persist = useCallback((nextState, isolated) => {
    const payload = { tree: nextState.tree, presetId: nextState.presetId };
    if (isolated) {
      safeWriteJsonStorage(filteredKey, payload);
      return;
    }
    safeWriteJsonStorage(baseKey, payload);
    safeRemoveStorage(filteredKey);
  }, [baseKey, filteredKey]);

  const setLayout = useCallback((updater) => {
    setState((prev) => {
      const current = visibleTree(prev.tree);
      const nextTree = typeof updater === 'function' ? updater(current) : updater;
      if (!nextTree || nextTree === current) return prev;
      const next = { isolated: prev.isolated, tree: nextTree, presetId: null };
      persist(next, prev.isolated);
      return next;
    });
  }, [persist, visibleTree]);

  const applyPreset = useCallback((presetId) => {
    setState((prev) => {
      const preset = presetsRef.current.find((p) => p.id === presetId);
      const template = preset ? preset.layout : defaultRef.current;
      const reconciled = reconcileDockTree(template, defaultRef.current, panelIdsRef.current);
      const next = {
        isolated: prev.isolated,
        tree: reconciled,
        presetId: preset ? preset.id : presetsRef.current?.[0]?.id ?? 'default',
      };
      persist(next, prev.isolated);
      return next;
    });
  }, [persist]);

  const resetLayout = useCallback(() => {
    setState((prev) => {
      if (prev.isolated) {
        safeRemoveStorage(filteredKey);
      } else {
        safeRemoveStorage(baseKey);
        safeRemoveStorage(filteredKey);
      }
      const tree = followDefault ? null : reconcileDockTree(defaultRef.current, defaultRef.current, panelIdsRef.current);
      return { isolated: prev.isolated, tree, presetId: presetsRef.current?.[0]?.id ?? 'default' };
    });
  }, [baseKey, filteredKey, followDefault]);

  const focusPanel = useCallback((panelId) => {
    setState((prev) => {
      const current = visibleTree(prev.tree);
      const nextTree = focusDockPanel(current, panelId);
      if (nextTree === current) return prev;
      const next = { ...prev, tree: nextTree };
      persist(next, prev.isolated);
      return next;
    });
  }, [persist, visibleTree]);

  // The layout menu's choice. DockWorkspace takes it as `panelRequest`: it also selects the panel in the
  // one-column phone view and, when chosen by keyboard, moves focus to its tab.
  const [panelRequest, setPanelRequest] = useState(null); // { panelId, takeFocus }
  const showPanel = useCallback((panelId, takeFocus = false) => {
    focusPanel(panelId);
    setPanelRequest({ panelId, takeFocus });
  }, [focusPanel]);

  const isModified = useMemo(() => state.presetId === null, [state.presetId]);

  return {
    layout,
    setLayout,
    activePresetId: state.presetId,
    applyPreset,
    resetLayout,
    focusPanel,
    showPanel,
    panelRequest,
    isModified,
  };
}
