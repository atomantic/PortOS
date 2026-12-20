import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { Brain, GitBranch, Info, Network, SquareTerminal, ToggleLeft } from '../icons';

import {
  getDatadogInstances,
  getAppWorkTracker,
  getAppLayeredIntelligence,
  getAppTaskTypes,
  updateApp,
  updateAppTaskTypeOverride,
} from '../../services/apiApps.js';
import { getProviders } from '../../services/apiProviders.js';
import { PORTOS_APP_ID } from '../../services/apiCore';
import Drawer from '../Drawer';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useDrawerTab from '../../hooks/useDrawerTab';
import useListResource from '../../hooks/useListResource';
import { useInstanceFeatures } from '../../hooks/useInstanceFeatures.js';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';
import { PROVIDER_TYPES } from '../../lib/providers/providerTypes';
import { buildAppSavePayload, changedFormKeys } from './editAppPayload';
import { buildInitialAppForm, validateEditAppForm } from './editAppValidation';
import GeneralTab from './editAppTabs/GeneralTab';
import PortsTlsTab from './editAppTabs/PortsTlsTab';
import CommandsTab from './editAppTabs/CommandsTab';
import WorkflowTab from './editAppTabs/WorkflowTab';
import FeaturesTab from './editAppTabs/FeaturesTab';
import LayeredIntelligenceTab, { buildLayeredIntelligenceUpdate, buildLayeredIntelligenceScheduleUpdate } from './LayeredIntelligenceTab';

// JIRA configuration remains on the app detail page's JIRA tab (/apps/:id/jira),
// where it sits next to the sprint board it drives. This drawer owns only the
// per-app feature visibility overrides; it never sends a `jira` key, so saving
// an unrelated field cannot clobber the detail tab's configuration.
const TABS = [
  { id: 'general', label: 'General', icon: Info },
  { id: 'ports', label: 'Ports & TLS', icon: Network },
  { id: 'commands', label: 'Commands', icon: SquareTerminal },
  { id: 'workflow', label: 'Workflow', icon: GitBranch },
  { id: 'intelligence', label: 'Intelligence', icon: Brain },
  { id: 'features', label: 'Features', icon: ToggleLeft },
];
const TAB_IDS = TABS.map(t => t.id);

// Silent: the DataDog section renders its own error row with Retry.
const loadDatadogInstances = () => getDatadogInstances({ silent: true })
  .then(data => (data?.instances ? Object.values(data.instances) : []));

export default function EditAppDrawer({ app, onClose, onSave }) {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useDrawerTab('appTab', 'general', TAB_IDS);
  const [initialForm] = useState(() => buildInitialAppForm(app));
  const [formData, setFormData] = useState(initialForm);
  const { features: instanceFeatures, error: instanceFeaturesError } = useInstanceFeatures();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [pendingExit, setPendingExit] = useState(null);
  // Layered Intelligence (self-improvement loop) config lives in its own slice —
  // it's saved through a dedicated server merge helper (updateAppLayeredIntelligence)
  // that patches over the STORED config, not the effective one, so we diff the
  // edited config against the loaded effective baseline and PATCH only what changed
  // (see buildLayeredIntelligenceUpdate). `liBaseline` is the effective config the
  // drawer loaded; `liConfig` is the working copy the tab edits.
  const [liConfig, setLiConfig] = useState(null);
  const [liBaseline, setLiBaseline] = useState(null);
  const [liProviders, setLiProviders] = useState([]);
  const [liIsPortos, setLiIsPortos] = useState(app.id === PORTOS_APP_ID);
  const [liLoaded, setLiLoaded] = useState(false);
  const [liError, setLiError] = useState(false);
  const [workTrackerInfo, setWorkTrackerInfo] = useState(null);
  const datadogInstances = useListResource(loadDatadogInstances);

  useEffect(() => {
    let cancelled = false;
    getAppWorkTracker(app.id)
      .then(info => { if (!cancelled) setWorkTrackerInfo(info); })
      .catch(() => { if (!cancelled) setWorkTrackerInfo(null); });
    return () => { cancelled = true; };
  }, [app.id]);

  // Load the app's effective Layered Intelligence config + the CLI provider list
  // (the loop runs an agentic CLI, same as other CoS work). The tab edits a
  // working copy; on save we diff it against the baseline. On failure we set
  // liError so the tab can show a retry instead of hanging on "Loading…" — the
  // config fetch is {silent:true}, so there's no toast to surface the failure.
  const loadLayeredIntelligence = useCallback(() => {
    let cancelled = false;
    setLiLoaded(false);
    setLiError(false);
    Promise.all([
      getAppLayeredIntelligence(app.id),
      getProviders({ silent: true }),
      // Scheduling (enabled/interval/provider/model) lives in the per-app task
      // override now (#2322); behavior (sources/scopes/rules/handoff) stays in the
      // layeredIntelligence config. Merge the override on top so the tab shows the
      // scheduling source of truth. A failed override read fails the whole tab:
      // defaulting it would show a running loop as off, and toggling "off" then
      // diffs as no change, so the loop could not be stopped from here.
      getAppTaskTypes(app.id, { silent: true })
    ]).then(([li, provData, taskTypes]) => {
      if (cancelled) return;
      const behavior = li?.config || null;
      const ov = taskTypes?.taskTypeOverrides?.['layered-intelligence'] || {};
      const cfg = behavior
        ? {
          ...behavior,
          enabled: ov.enabled === true,
          intervalMs: (typeof ov.intervalMs === 'number' && ov.intervalMs > 0) ? ov.intervalMs : behavior.intervalMs,
          providerId: ov.providerId ?? null,
          model: ov.model ?? null
        }
        : null;
      setLiConfig(cfg);
      setLiBaseline(cfg);
      setLiIsPortos(!!li?.isPortos);
      // The loop reasons through runPromptThroughProvider, which dispatches on
      // provider.type — so any enabled provider of a known type is selectable
      // (Claude Code, Codex, OpenCode, Ollama/LM Studio API, TUI variants…).
      const runnableTypes = Object.values(PROVIDER_TYPES);
      setLiProviders((provData?.providers || []).filter(p => runnableTypes.includes(p.type) && p.enabled !== false));
      setLiError(!cfg);
      setLiLoaded(true);
    }).catch(() => {
      if (cancelled) return;
      setLiError(true);
      setLiLoaded(true);
    });
    return () => { cancelled = true; };
  }, [app.id]);

  useEffect(() => loadLayeredIntelligence(), [loadLayeredIntelligence]);

  const updateLiConfig = (patch) => setLiConfig(prev => ({ ...(prev || {}), ...patch }));

  // The same comparison builds the save payload, so a reverted field is neither dirty nor sent.
  const isDirty = changedFormKeys(initialForm, formData).length > 0
    || JSON.stringify(liConfig) !== JSON.stringify(liBaseline);
  const routeGuard = useUnsavedChangesGuard(isDirty && !saving);
  const jiraPath = `/apps/${app.id}/jira`;

  const closeEditor = (exit) => {
    onClose();
    // A same-app route change would otherwise leave the drawer open over JIRA.
    // `exit` is either 'drawer' or the route to open after closing.
    if (exit !== 'drawer') navigate(exit);
  };
  const discardAndExit = () => {
    setFormData(initialForm);
    setLiConfig(liBaseline);
    closeEditor('drawer');
  };

  const requestClose = (exit = 'drawer') => {
    if (saving) return;
    if (isDirty) {
      if (exit === 'drawer') setPendingExit(exit);
      else navigate(exit);
      return;
    }
    closeEditor(exit);
  };

  // In-drawer links leave the editor, so they pass the same unsaved-changes guard as Cancel.
  const handleGuardedLink = (targetPath) => (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    requestClose(targetPath);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (saving) return;
    setPendingExit(null);
    setError(null);

    const validationError = validateEditAppForm({ initialForm, formData, liConfig });
    if (validationError) {
      setActiveTab(validationError.tab);
      setError(validationError.error);
      return;
    }

    setSaving(true);

    const data = buildAppSavePayload(initialForm, formData, app);

    // Only send layeredIntelligence when the user actually changed a BEHAVIOR
    // field (sources/scopes/rules/handoff) — the server merges the PATCH over the
    // STORED config, so an unchanged config must stay absent (persisting the full
    // effective config would freeze this install against future default changes).
    const liUpdate = buildLayeredIntelligenceUpdate(liBaseline, liConfig);
    if (liUpdate) data.layeredIntelligence = liUpdate;

    const failSave = (err) => {
      setError(err.message);
      setSaving(false);
      return null;
    };
    // A save that changed only the scheduling override has nothing for the app record.
    if (Object.keys(data).length > 0 && !await updateApp(app.id, data, { silent: true }).catch(failSave)) return;

    // Scheduling (enabled/interval/provider/model) is stored on the per-app task
    // override (#2322), NOT app.layeredIntelligence — PUT it separately when the
    // user changed a scheduling field.
    const schedUpdate = buildLayeredIntelligenceScheduleUpdate(liBaseline, liConfig);
    if (schedUpdate) {
      if (!await updateAppTaskTypeOverride(app.id, 'layered-intelligence', schedUpdate, { silent: true }).catch(failSave)) return;
    }

    setSaving(false);
    onSave();
  };

  return (
    <Drawer
      open
      onClose={() => requestClose()}
      title="Edit App"
      size="lg"
      tabs={TABS}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      // The form is long-lived and spans several tabs, so an accidental Esc /
      // backdrop click mid-edit would discard work across all of them. Preserve
      // the modal's no-accidental-dismiss behavior.
      closeOnEsc={false}
      closeOnBackdrop={false}
      beforeBody={<>
        <UnsavedChangesConfirm
          guard={routeGuard}
          when={!saving}
          question="Discard your unsaved app settings and leave?"
          label="Discard unsaved app settings"
          onDiscard={() => {
            setFormData(initialForm);
            setLiConfig(liBaseline);
            routeGuard.proceed();
            onClose();
          }}
        />
        {error && (
          <div role="alert" className="shrink-0 px-4 py-3 bg-port-error/20 border-b border-port-error text-port-error text-sm wrap-anywhere">
            {error}
          </div>
        )}
        {pendingExit && !routeGuard.blocked && (
          <InlineConfirmRow
            className="shrink-0"
            variant="separator"
            question="Discard unsaved changes?"
            confirmText="Discard"
            cancelText="Keep editing"
            onConfirm={discardAndExit}
            onCancel={() => setPendingExit(null)}
            autoFocus
          />
        )}
      </>}
    >
      {/* Drawer remounts the scroll region on tab switch. Keep the working
          copy here so changing tabs preserves edits. */}
      <form onSubmit={handleSubmit}>
        <fieldset disabled={saving} className="min-w-0 space-y-4">
          {activeTab === 'general' && (
            <GeneralTab formData={formData} setFormData={setFormData} />
          )}

          {activeTab === 'ports' && (
            <PortsTlsTab app={app} formData={formData} setFormData={setFormData} />
          )}

          {activeTab === 'commands' && (
            <CommandsTab app={app} formData={formData} setFormData={setFormData} />
          )}

          {activeTab === 'workflow' && (
            <WorkflowTab
              app={app}
              formData={formData}
              setFormData={setFormData}
              workTrackerInfo={workTrackerInfo}
              jiraPath={jiraPath}
              handleGuardedLink={handleGuardedLink}
            />
          )}

          {activeTab === 'intelligence' && (
            <LayeredIntelligenceTab
              appId={app.id}
              li={liConfig || {}}
              onChange={updateLiConfig}
              providers={liProviders}
              isPortos={liIsPortos}
              loaded={liLoaded}
              error={liError}
              onRetry={loadLayeredIntelligence}
              handleGuardedLink={handleGuardedLink}
            />
          )}

          {activeTab === 'features' && (
            <FeaturesTab
              app={app}
              formData={formData}
              setFormData={setFormData}
              instanceFeatures={instanceFeatures}
              instanceFeaturesError={instanceFeaturesError}
              datadogInstances={datadogInstances}
              handleGuardedLink={handleGuardedLink}
            />
          )}

          <div className="flex justify-end gap-3 pt-4">
            <button
              type="button"
              onClick={() => requestClose()}
              className="port-btn port-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="port-btn port-btn-primary px-6"
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </fieldset>
      </form>
    </Drawer>
  );
}
