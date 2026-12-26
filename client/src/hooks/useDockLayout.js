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

function loadState(baseKey, filteredKey, workspaceId, version, defaultLayout, presets, panelIds, followDefault, isFiltered, migrate) {
  const baseSaved = safeReadJsonStorage(baseKey, null);
  const isolated = Boolean(isFiltered) || (followDefault && treeHasHiddenPanels(baseSaved?.tree, panelIds));
  if (isolated) {
    const filteredSaved = safeReadJsonStorage(filteredKey, null);
    if (filteredSaved?.tree) {
      return {
        isolated: true,
        tree: followDefault ? filteredSaved.tree : reconcileDockTree(filteredSaved.tree, defaultLayout, panelIds),
        presetId: typeof filteredSaved.presetId === 'string' ? filteredSaved.presetId : null,
        migratedFromKey: null,
        migrationMeta: null,
      };
    }
    if (baseSaved?.tree) {
      return {
        isolated: true,
        tree: followDefault ? baseSaved.tree : reconcileDockTree(baseSaved.tree, defaultLayout, panelIds),
        presetId: typeof baseSaved.presetId === 'string' ? baseSaved.presetId : null,
        migratedFromKey: null,
        migrationMeta: null,
      };
    }
    return {
      isolated: true,
      tree: followDefault ? null : reconcileDockTree(defaultLayout, defaultLayout, panelIds),
      presetId: presets?.[0]?.id ?? 'default',
      migratedFromKey: null,
      migrationMeta: null,
    };
  }

  if (baseSaved?.tree) {
    return {
      isolated: false,
      tree: followDefault ? baseSaved.tree : reconcileDockTree(baseSaved.tree, defaultLayout, panelIds),
      presetId: typeof baseSaved.presetId === 'string' ? baseSaved.presetId : null,
      migratedFromKey: null,
      migrationMeta: null,
    };
  }

  if (version > 1 && typeof migrate === 'function') {
    for (let prevVersion = version - 1; prevVersion >= 1; prevVersion -= 1) {
      const prevKey = storageKey(workspaceId, prevVersion);
      const prevSaved = safeReadJsonStorage(prevKey, null);
      if (!prevSaved?.tree) continue;
      const migrated = migrate({
        version: prevVersion,
        saved: prevSaved,
        defaultLayout,
        presets,
        panelIds,
      });
      if (!migrated?.tree) continue;
      return {
        isolated: false,
        tree: followDefault ? migrated.tree : reconcileDockTree(migrated.tree, defaultLayout, panelIds),
        presetId: typeof migrated.presetId === 'string' ? migrated.presetId : null,
        migratedFromKey: prevKey,
        migrationMeta: migrated.meta ?? null,
      };
    }
  }

  return {
    isolated: false,
    tree: followDefault ? null : reconcileDockTree(defaultLayout, defaultLayout, panelIds),
    presetId: presets?.[0]?.id ?? 'default',
    migratedFromKey: null,
    migrationMeta: null,
  };
}

/**
 * Manage a DockWorkspace's tree state with safeStorage persistence, preset
 * switching, layout reset, and panel-id reconciliation. With followDefault,
 * the untouched workspace follows its responsive template until edited.
 * When `isFiltered` is true or the saved all-sections tree contains panels not
 * in `panelIds`, edits are isolated in a separate filtered storage key so
 * restoring hidden sections recovers the user's full arrangement.
 * When `version > 1` and `migrate` is provided, an absent current-version key
 * migrates once from the newest prior version key and removes the old key only
 * after the new version entry is confirmed saved.
 */
export default function useDockLayout({
  workspaceId,
  version = 1,
  defaultLayout,
  presets = [],
  panelIds,
  followDefault = false,
  isFiltered = false,
  migrate = null,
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
  const migrateRef = useRef(migrate);
  migrateRef.current = migrate;

  const [state, setState] = useState(() => loadState(
    baseKey, filteredKey, workspaceId, version, defaultLayout, presets, panelIds, followDefault, isFiltered, migrate,
  ));
  const pendingMigrationKeyRef = useRef(state.migratedFromKey);
  pendingMigrationKeyRef.current = state.migratedFromKey;

  // Reload when workspaceId/version, filter state, or followDefault panel visibility changes.
  const stateSignature = `${baseKey}\0${isFiltered ? '1' : '0'}\0${followDefault ? panelKey : ''}`;
  const prevSignatureRef = useRef(stateSignature);
  useEffect(() => {
    if (prevSignatureRef.current === stateSignature) return;
    prevSignatureRef.current = stateSignature;
    setState(loadState(
      baseKey, filteredKey, workspaceId, version, defaultRef.current, presetsRef.current, panelIdsRef.current,
      followDefault, isFiltered, migrateRef.current,
    ));
  }, [stateSignature, baseKey, filteredKey, workspaceId, version, followDefault, isFiltered]);

  // Persist a one-time version migration and remove the legacy key only after
  // the new version entry is confirmed saved.
  useEffect(() => {
    if (!state.migratedFromKey || state.isolated || !state.tree) return;
    const payload = { tree: state.tree, presetId: state.presetId };
    if (!safeWriteJsonStorage(baseKey, payload)) return;
    const legacyKey = state.migratedFromKey;
    safeRemoveStorage(legacyKey);
    pendingMigrationKeyRef.current = null;
    setState((prev) => (prev.migratedFromKey === legacyKey ? { ...prev, migratedFromKey: null } : prev));
  }, [baseKey, state.isolated, state.migratedFromKey, state.presetId, state.tree]);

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
    if (safeWriteJsonStorage(baseKey, payload) && pendingMigrationKeyRef.current) {
      safeRemoveStorage(pendingMigrationKeyRef.current);
      pendingMigrationKeyRef.current = null;
    }
    safeRemoveStorage(filteredKey);
  }, [baseKey, filteredKey]);

  const setLayout = useCallback((updater) => {
    setState((prev) => {
      const current = visibleTree(prev.tree);
      const nextTree = typeof updater === 'function' ? updater(current) : updater;
      if (!nextTree || nextTree === current) return prev;
      const next = { isolated: prev.isolated, tree: nextTree, presetId: null, migratedFromKey: null, migrationMeta: prev.migrationMeta };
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
        migratedFromKey: null,
        migrationMeta: prev.migrationMeta,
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
      return {
        isolated: prev.isolated,
        tree,
        presetId: presetsRef.current?.[0]?.id ?? 'default',
        migratedFromKey: null,
        migrationMeta: null,
      };
    });
  }, [baseKey, filteredKey, followDefault]);

  const focusPanel = useCallback((panelId) => {
    setState((prev) => {
      const current = visibleTree(prev.tree);
      const nextTree = focusDockPanel(current, panelId);
      if (nextTree === current) return prev;
      const next = { ...prev, tree: nextTree, migratedFromKey: null };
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
    migrationMeta: state.migrationMeta,
  };
}
