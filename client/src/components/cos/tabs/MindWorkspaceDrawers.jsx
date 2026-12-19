import { Suspense, useContext, useState } from 'react';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { MIND_CONTEXT_VIEWS } from '../mindContextViews.js';
import ListLoadError from '../../ui/ListLoadError';
import { CirclePlay } from '../../icons';
import Drawer from '../../Drawer';
import BrailleSpinner from '../../BrailleSpinner';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { getPersistentMindContext } from '../../../services/apiAgents.js';
import { MindDraftReportContext } from '../mind/useMindConfigDraft.js';
import { ActionButton, MIND_PANEL_TABS } from './MindPanelParts.jsx';

// Drawer panels load on first open; the drawer is closed on ordinary page visits.
const PersistentMindContextPanel = lazyWithReload(() => import('../PersistentMindContextPanel'));
const PersistentMindCuratedMemories = lazyWithReload(() => import('../PersistentMindCuratedMemories'));
const PersistentMindJournalPanel = lazyWithReload(() => import('../PersistentMindJournalPanel'));
const PersistentMindMaintenancePanel = lazyWithReload(() => import('../PersistentMindMaintenancePanel'));
const PersistentMindPortabilityPanel = lazyWithReload(() => import('../PersistentMindPortabilityPanel'));
const PersistentMindProfileControls = lazyWithReload(() => import('../PersistentMindProfileControls'));
const PersistentMindRuntimePanel = lazyWithReload(() => import('../PersistentMindRuntimePanel'));
const PersistentMindSessions = lazyWithReload(() => import('../PersistentMindSessions'));
const PersistentMindThinkingRequests = lazyWithReload(() => import('../PersistentMindThinkingRequests'));
const PersistentMindThinkingPresets = lazyWithReload(() => import('../PersistentMindThinkingPresets'));
const PersistentMindVisibilityPanel = lazyWithReload(() => import('../PersistentMindVisibilityPanel'));
const PersistentMindToolsPanel = lazyWithReload(() => import('../PersistentMindToolsPanel'));
const PersistentMindWakeSignalsPanel = lazyWithReload(() => import('../PersistentMindWakeSignalsPanel'));

const PanelFallback = () => <BrailleSpinner text="Loading…" />;

// The context carries the maintainer config, profile and continuation notes, so
// a config save or a finished turn must refresh it. Mind events are noisy; only
// turn completion and continuation changes alter the context.
const CONTEXT_EVENTS = ['cos:memory:created', 'cos:memory:updated', 'cos:memory:deleted', 'cos:config:changed', 'cos:mind:event'];
const CONTEXT_MIND_EVENT_KINDS = /^mind\.(turn\.completed|continuation\.)/;
const matchesContextEvent = (payload, event) => event !== 'cos:mind:event'
  || (typeof payload?.kind === 'string' && CONTEXT_MIND_EVENT_KINDS.test(payload.kind));

export default function MindWorkspaceDrawers({
  activePanel,
  contextView,
  closePanel,
  visitedPanels,
  openPanel,
  runtime,
  runtimeError,
  runtimeLoading,
  visibility,
  visibilityError,
  visibilityLoading,
  loadVisibility,
  prepareRepair,
  contextRefreshKey,
  loadError,
  loadHistory,
  mind,
  handleMindspaceCleaned,
  updateCapabilities,
  thinkingPresets,
  editingPresetId,
  setMindParam,
  cancelThinkingRequest,
  saveThinkingPresets,
  turnExecutions,
  providers,
  selectedTurnId,
  saveProfile,
  state,
  setupSaving,
  setupDirty,
  unsavedConfirm,
  profileReady,
  lifecyclePending,
  loading,
  runLifecycle,
}) {
  const [accessRevision, setAccessRevision] = useState(0);
  const reportDraft = useContext(MindDraftReportContext);
  // The thinking-preset editor owns its own draft; only its in-flight save gates setup actions.
  const reportPresetsSaving = (saving) => reportDraft?.('presets', saving ? { dirty: false, saving: true } : null);
  const context = useSocketResource(
    ({ signal }) => getPersistentMindContext({ signal, silent: true }),
    {
      namespace: 'cos',
      events: CONTEXT_EVENTS,
      matchesEvent: matchesContextEvent,
      enabled: activePanel === 'context' || activePanel === 'memories',
      resourceKey: contextRefreshKey,
    },
  );

  return (
    <Drawer
      open={Boolean(activePanel)}
      onClose={closePanel}
      title="Mind workspace"
      subtitle="Inspect and configure the state available to Persistent Mind"
      size="xl"
      closeLabel="Close mind workspace"
      closeOnEsc={!setupSaving && !editingPresetId}
      closeOnBackdrop={!setupSaving && !editingPresetId}
      tabs={MIND_PANEL_TABS}
      keepTabContent
      activeTab={activePanel || 'context'}
      onTabChange={openPanel}
    >
      {activePanel && unsavedConfirm}
      <Suspense fallback={<PanelFallback />}>
        {(visitedPanels.has('context') || activePanel === 'context') && <div hidden={activePanel !== 'context'}>
          <PersistentMindContextPanel
            context={context}
            limits={mind?.limits}
            view={MIND_CONTEXT_VIEWS.some(item => item.id === contextView) ? contextView : 'role'}
            active={activePanel === 'context'}
            onViewChange={(view) => setMindParam('contextView', view)}
            onOpenTools={() => openPanel('tools')}
            onAccessSaved={capabilities => {
              if (capabilities) updateCapabilities(capabilities);
              setAccessRevision(current => current + 1);
            }}
            onOpenProfile={() => openPanel('settings')}
            runtimeDetails={(
              <>
                <PersistentMindRuntimePanel runtime={runtime} error={runtimeError} loading={runtimeLoading} />
                <PersistentMindVisibilityPanel visibility={visibility} error={visibilityError} loading={visibilityLoading} onRefresh={() => loadVisibility({ refresh: true })} onPrepareRepair={prepareRepair} />
              </>
            )}
          />
        </div>}
        {activePanel === 'inputs' && <PersistentMindWakeSignalsPanel />}
        {(visitedPanels.has('journal') || activePanel === 'journal') && <div hidden={activePanel !== 'journal'}>
          <PersistentMindJournalPanel refreshKey={contextRefreshKey} />
        </div>}
        {activePanel === 'memories' && <PersistentMindCuratedMemories context={context} limits={mind?.limits} />}
        {(visitedPanels.has('maintenance') || activePanel === 'maintenance') && <div hidden={activePanel !== 'maintenance'}>
          <PersistentMindMaintenancePanel
            selfCleanupEnabled={mind?.capabilities?.manageMind === true}
            onOpenTools={() => openPanel('tools')}
            onCleaned={handleMindspaceCleaned}
          />
        </div>}
        {(visitedPanels.has('tools') || activePanel === 'tools') && <div hidden={activePanel !== 'tools'}>
          {loadError && <ListLoadError what="the persistent mind conversation" error={{ message: loadError }} onRetry={() => loadHistory({ reset: true })} retrying={loading} className="mb-3" />}
          <PersistentMindToolsPanel accessRevision={accessRevision} onCapabilitiesChange={updateCapabilities} />
        </div>}
        {(visitedPanels.has('models') || activePanel === 'models') && <div hidden={activePanel !== 'models'} className="space-y-6">
          <PersistentMindThinkingRequests
            catalog={mind?.thinkingRequests}
            capabilities={mind?.capabilities}
            onSaved={updateCapabilities}
            onCancelled={cancelThinkingRequest}
          />
          <PersistentMindThinkingPresets
            presets={thinkingPresets}
            allowSandboxedProviderTools={mind?.profile?.allowSandboxedProviderTools}
            disabled={!mind}
            editingPresetId={editingPresetId}
            onEditPreset={(id) => setMindParam('presetEdit', id)}
            onSaved={saveThinkingPresets}
            onSavingChange={reportPresetsSaving}
          />
          <PersistentMindSessions
            turnExecutions={turnExecutions}
            providers={providers}
            selectedTurnId={selectedTurnId}
            onSelectTurn={(turnId) => setMindParam('turn', turnId)}
          />
        </div>}
        {(visitedPanels.has('settings') || activePanel === 'settings') && <section hidden={activePanel !== 'settings'} aria-labelledby="mind-profile-heading" className="rounded border border-port-border bg-port-card p-4">
          <div className="mb-3">
            <h3 id="mind-profile-heading" className="text-sm font-semibold text-port-text">AI profile</h3>
            <p className="mt-1 text-xs text-port-text-muted">Pin the provider, model, effort, and wake cadence. Changes apply to the next wake and never silently fall back to another model.</p>
          </div>
          <PersistentMindProfileControls
            profile={mind?.profile}
            disabled={!mind}
            onSaved={saveProfile}
          />
          <div className="mt-6 border-t border-port-border pt-4">
            <h3 className="text-sm font-semibold text-port-text">Portability</h3>
            <p className="mt-1 mb-3 text-xs text-port-text-muted">Carry this Mind to another PortOS install as one encrypted file you download and keep.</p>
            <PersistentMindPortabilityPanel />
          </div>
          {!state?.started && (
            <div className="mt-4 flex flex-col gap-2 border-t border-port-border pt-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs text-port-text-muted">{setupSaving ? 'Saving persistent mind settings…' : setupDirty ? 'Save or discard your unsaved Mind settings before starting.' : profileReady ? 'The saved AI profile is ready.' : mind?.profile?.readyError || 'Checking the saved AI profile…'}</p>
              <ActionButton label="Start persistent mind" icon={CirclePlay} pending={lifecyclePending === 'start'} disabled={loading || setupSaving || setupDirty || !profileReady} onClick={() => runLifecycle('start')} />
            </div>
          )}
        </section>}
      </Suspense>
    </Drawer>
  );
}
