import { countCapabilityGrants } from '../mindCapabilityGrants.js';
import { useEffect, useState } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { useTimeTick } from '../../../hooks/useTimeTick.js';
import useProviderModels from '../../../hooks/useProviderModels';
import { useSocket } from '../../../hooks/useSocket';
import {
  wakePersistentMind,
  startPersistentMind,
  pausePersistentMind,
  resumePersistentMind,
  stopPersistentMind,
} from '../../../services/apiAgents.js';
import { describeMindTurnProgress } from '../../../lib/mindTurnProgress.js';
import MindHeader, { MindNotices } from './MindHeader.jsx';
import MindStateSidebar from './MindStateSidebar.jsx';
import MindWorkspaceDrawers from './MindWorkspaceDrawers.jsx';
import MindAnnotationDrawer from '../mind/MindAnnotationDrawer.jsx';
import MindComposer from '../mind/MindComposer.jsx';
import MindTrajectoryFeed from '../mind/MindTrajectoryFeed.jsx';
import useMindComposer from '../mind/useMindComposer.js';
import { MindDraftReportContext, useMindDraftTracker } from '../mind/useMindConfigDraft.js';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useMindRuntime from '../mind/useMindRuntime.js';
import useMindTrajectory from '../mind/useMindTrajectory.js';

const MIND_PANELS = new Set(['context', 'inputs', 'journal', 'memories', 'maintenance', 'tools', 'models', 'settings']);

export default function MindTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedEventId = searchParams.get('event');
  const legacyView = searchParams.get('view');
  const requestedPanel = searchParams.get('panel') || (legacyView === 'setup' ? 'settings' : legacyView);
  const activePanel = MIND_PANELS.has(requestedPanel) ? requestedPanel : null;
  // Composer selection, preset editor, and inspected session all live in the
  // URL: an armed alternate model is shareable and survives a reload, and
  // clearing it after a send is one navigation rather than hidden state that
  // could drift from what the next message will actually use.
  const selectedPresetId = searchParams.get('preset') || null;
  const editingPresetId = searchParams.get('presetEdit');
  const selectedTurnId = searchParams.get('turn') || null;
  const socket = useSocket();
  const [lifecyclePending, setLifecyclePending] = useState(null);
  const [lifecycleError, setLifecycleError] = useState(null);
  // One tracker for every config editor in the drawers: each reports `{ dirty, saving }` under its own id.
  const drafts = useMindDraftTracker();
  const [visitedPanels, setVisitedPanels] = useState(() => new Set(activePanel ? [activePanel] : []));
  // Read-only catalog: it classifies a route as machine-local or
  // account-backed before the user commits. Never a provider probe.
  const { providers } = useProviderModels({ allowDefault: true, silent: true });
  const {
    runtime, runtimeSample, runtimeLoading, runtimeError, loadRuntime,
    visibility, visibilityLoading, visibilityError, loadVisibility,
    callState, hangingUp, hangUpCall,
  } = useMindRuntime(socket);
  const {
    mind, events, loading, loadError, gap, loadHistory, appendLocalInput,
    messageListRef, stickToBottomRef, contextRefreshKey, handleMindspaceCleaned,
    thinkingPresets, turnExecutions, updateCapabilities, cancelThinkingRequest,
    saveThinkingPresets, saveProfile,
  } = useMindTrajectory({ socket, loadRuntime, loadVisibility });

  useEffect(() => {
    if (!activePanel) return;
    setVisitedPanels((current) => {
      if (current.has(activePanel)) return current;
      const next = new Set(current);
      next.add(activePanel);
      return next;
    });
  }, [activePanel]);

  const runLifecycle = async (action) => {
    if (lifecyclePending) return;
    setLifecyclePending(action);
    setLifecycleError(null);
    try {
      if (action === 'wake') await wakePersistentMind({ silent: true });
      if (action === 'start') await startPersistentMind({ silent: true });
      if (action === 'pause') await pausePersistentMind('Paused from Mind page', { silent: true });
      if (action === 'resume') await resumePersistentMind({ silent: true });
      if (action === 'stop') await stopPersistentMind({ silent: true });
      await loadHistory();
    } catch (error) {
      setLifecycleError(error?.message || `Could not ${action} the persistent mind`);
    } finally {
      setLifecyclePending(null);
    }
  };

  const state = mind?.state;
  const activeTurnId = state?.activeTurnId;
  // Start from the server's elapsed measurement and add only time measured
  // locally since receipt, so clock differences between machines do not matter.
  const now = useTimeTick(1000, { enabled: Boolean(activeTurnId) });
  const snapshotAgeMs = runtimeSample ? Math.max(0, now - runtimeSample.receivedAt) : 0;
  const turnProgress = describeMindTurnProgress({ state, runtime, events, snapshotAgeMs });
  const isPaused = state?.status === 'paused';
  const profileReady = mind?.profile?.ready === true;
  const grantedCapabilityCount = countCapabilityGrants(mind?.capabilities);
  const setupSaving = drafts.anySaving;
  const setupDirty = drafts.anyDirty;

  // Panel-scoped selections (the open preset editor, the inspected session) are
  // dropped whenever the panel they render in goes away; the composer's armed
  // preset is NOT — it belongs to the message being written, not to a panel.
  const clearPanelSelections = (params) => {
    params.delete('presetEdit');
    params.delete('turn');
  };
  const openPanel = (panel, view) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.set('panel', panel);
    if (panel === 'context' && view) next.set('contextView', view);
    next.delete('view');
    next.delete('event');
    clearPanelSelections(next);
    return next;
  });
  const closePanel = () => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.delete('panel');
    next.delete('contextView');
    next.delete('view');
    clearPanelSelections(next);
    return next;
  });
  const selectEvent = (eventId) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.set('event', eventId);
    next.delete('panel');
    next.delete('contextView');
    next.delete('view');
    clearPanelSelections(next);
    return next;
  });
  const setMindParam = (key, value) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    if (value === null) next.delete(key);
    else next.set(key, value);
    return next;
  });
  const inspectSession = (turnId) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.set('panel', 'models');
    next.delete('view');
    next.delete('event');
    next.delete('presetEdit');
    if (turnId === null) next.delete('turn');
    else next.set('turn', turnId);
    return next;
  });
  const closeSelectedEvent = () => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.delete('event');
    return next;
  });

  const { selectPreset, prepareRepair, resendMessage, composerProps, composerDirty } = useMindComposer({
    mind, thinkingPresets, selectedPresetId, setMindParam, closePanel,
    stickToBottomRef, appendLocalInput, loadHistory,
  });

  // Leaving /cos/mind with an unsaved editor or a half-written message would discard it silently.
  const routeGuard = useUnsavedChangesGuard(setupDirty || composerDirty);
  // Rendered inside the modal workspace drawer while it is open, where the page behind it is inert.
  const unsavedConfirm = (
    <UnsavedChangesConfirm
      guard={routeGuard}
      question="Discard your unsaved Mind settings or message?"
      label="Discard unsaved Mind edits"
      onDiscard={routeGuard.proceed}
    />
  );

  return (
    <MindDraftReportContext.Provider value={drafts.report}>
    <section aria-labelledby="mind-heading" className="mx-auto flex h-full min-h-0 w-full max-w-[100rem] flex-col pb-4 cos-wide:pb-0">
      <div className="grid min-h-0 flex-1 items-stretch gap-3 cos-wide:grid-cols-[minmax(0,1fr)_19rem] cos-wide:grid-rows-[auto_minmax(0,1fr)]">
        <MindHeader
          state={state}
          isPaused={isPaused}
          mind={mind}
          turnProgress={turnProgress}
          runtime={runtime}
          profileReady={profileReady}
          lifecyclePending={lifecyclePending}
          loading={loading}
          setupSaving={setupSaving}
          setupDirty={setupDirty}
          runLifecycle={runLifecycle}
          openPanel={openPanel}
          runtimeLoading={runtimeLoading}
          visibilityLoading={visibilityLoading}
          loadHistory={loadHistory}
          loadRuntime={loadRuntime}
          loadVisibility={loadVisibility}
          loadError={loadError}
        />
        <div className="flex min-w-0 flex-col gap-3 cos-wide:col-start-1 cos-wide:row-start-1 cos-wide:row-span-2 cos-wide:min-h-0">
          <MindNotices
            callState={callState}
            hangUpCall={hangUpCall}
            hangingUp={hangingUp}
            gap={gap}
            loadError={loadError}
            showLoadError={activePanel !== 'tools'}
            loading={loading}
            loadHistory={loadHistory}
            lifecycleError={lifecycleError}
          />
          <MindTrajectoryFeed
            turnProgress={turnProgress}
            activeTurnId={state?.activeTurnId}
            messageListRef={messageListRef}
            loading={loading}
            events={events}
            loadError={loadError}
            selectedEventId={selectedEventId}
            selectEvent={selectEvent}
            onResend={resendMessage}
          >
            <MindComposer
              {...composerProps}
              limits={mind?.limits}
              providers={providers}
              openPanel={openPanel}
              isPaused={isPaused}
            />
          </MindTrajectoryFeed>
        </div>
        <MindStateSidebar
          turnProgress={turnProgress}
          state={state}
          isPaused={isPaused}
          openPanel={openPanel}
          mind={mind}
          providers={providers}
          thinkingPresets={thinkingPresets}
          turnExecutions={turnExecutions}
          selectedPresetId={selectedPresetId}
          selectPreset={selectPreset}
          runLifecycle={runLifecycle}
          lifecyclePending={lifecyclePending}
          inspectSession={inspectSession}
          runtime={runtime}
          grantedCapabilityCount={grantedCapabilityCount}
          visibility={visibility}
          runtimeError={runtimeError}
          visibilityError={visibilityError}
        />
      </div>
      <MindWorkspaceDrawers
        activePanel={activePanel}
        contextView={searchParams.get('contextView')}
        closePanel={closePanel}
        visitedPanels={visitedPanels}
        openPanel={openPanel}
        runtime={runtime}
        runtimeError={runtimeError}
        runtimeLoading={runtimeLoading}
        visibility={visibility}
        visibilityError={visibilityError}
        visibilityLoading={visibilityLoading}
        loadVisibility={loadVisibility}
        prepareRepair={prepareRepair}
        contextRefreshKey={contextRefreshKey}
        loadError={loadError}
        loadHistory={loadHistory}
        mind={mind}
        handleMindspaceCleaned={handleMindspaceCleaned}
        updateCapabilities={updateCapabilities}
        thinkingPresets={thinkingPresets}
        editingPresetId={editingPresetId}
        setMindParam={setMindParam}
        cancelThinkingRequest={cancelThinkingRequest}
        saveThinkingPresets={saveThinkingPresets}
        turnExecutions={turnExecutions}
        providers={providers}
        selectedTurnId={selectedTurnId}
        saveProfile={saveProfile}
        state={state}
        setupSaving={setupSaving}
        setupDirty={setupDirty}
        unsavedConfirm={unsavedConfirm}
        profileReady={profileReady}
        lifecyclePending={lifecyclePending}
        loading={loading}
        runLifecycle={runLifecycle}
      />
      <MindAnnotationDrawer
        selectedEventId={selectedEventId}
        closeSelectedEvent={closeSelectedEvent}
        events={events}
        mind={mind}
        appendLocalInput={appendLocalInput}
        loadHistory={loadHistory}
        setLifecycleError={setLifecycleError}
      />
      {!activePanel && unsavedConfirm}
    </section>
    </MindDraftReportContext.Provider>
  );
}
