import { useState, useEffect } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { GitBranch, Info, Network, SquareTerminal, ToggleLeft } from '../icons';

import { getDatadogInstances, getAppWorkTracker, updateApp } from '../../services/apiApps.js';
import Drawer from '../Drawer';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useDrawerTab from '../../hooks/useDrawerTab';
import useListResource from '../../hooks/useListResource';
import { useInstanceFeatures } from '../../hooks/useInstanceFeatures.js';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';
import { buildAppSavePayload, changedFormKeys } from './editAppPayload';
import { NON_PM2_TYPES } from './constants';
import { buildInitialAppForm, PORT_FIELDS, validateEditAppForm } from './editAppValidation';
import GeneralTab from './editAppTabs/GeneralTab';
import PortsTlsTab from './editAppTabs/PortsTlsTab';
import CommandsTab from './editAppTabs/CommandsTab';
import WorkflowTab from './editAppTabs/WorkflowTab';
import FeaturesTab from './editAppTabs/FeaturesTab';

// JIRA configuration remains on the app detail page's JIRA tab (/apps/:id/jira),
// where it sits next to the sprint board it drives. This drawer owns only the
// per-app feature visibility overrides; it never sends a `jira` key, so saving
// an unrelated field cannot clobber the detail tab's configuration.
const TABS = [
  { id: 'general', label: 'General', icon: Info },
  { id: 'ports', label: 'Ports & TLS', icon: Network },
  { id: 'commands', label: 'Commands', icon: SquareTerminal },
  { id: 'workflow', label: 'Workflow', icon: GitBranch },
  { id: 'features', label: 'Features', icon: ToggleLeft },
];
const TAB_IDS = TABS.map(t => t.id);

// Silent: the DataDog section renders its own error row with Retry.
const loadDatadogInstances = () => getDatadogInstances({ silent: true })
  .then(data => (data?.instances ? Object.values(data.instances) : []));

export default function EditAppDrawer({ app, onClose, onSave }) {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useDrawerTab('appTab', 'general', TAB_IDS);
  const [initialForm, setInitialForm] = useState(() => buildInitialAppForm(app));
  const [formData, setFormData] = useState(initialForm);
  const { features: instanceFeatures, error: instanceFeaturesError } = useInstanceFeatures();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [pendingExit, setPendingExit] = useState(null);
  const [workTrackerInfo, setWorkTrackerInfo] = useState(null);
  const datadogInstances = useListResource(loadDatadogInstances);

  useEffect(() => {
    let cancelled = false;
    getAppWorkTracker(app.id)
      .then(info => { if (!cancelled) setWorkTrackerInfo(info); })
      .catch(() => { if (!cancelled) setWorkTrackerInfo(null); });
    return () => { cancelled = true; };
  }, [app.id]);

  const showPorts = formData.lifecycleEnabled || !NON_PM2_TYPES.has(app.type);
  // Keep port edits available when the user switches back to lifecycle commands.
  const activeForm = showPorts ? formData : {
    ...formData,
    ...Object.fromEntries(PORT_FIELDS.map(([key]) => [key, initialForm[key]])),
  };
  const isDirty = changedFormKeys(initialForm, activeForm).length > 0;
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

    const validationError = validateEditAppForm({ initialForm, formData: activeForm, showPorts });
    if (validationError) {
      setActiveTab(validationError.tab);
      setError(validationError.error);
      return;
    }

    setSaving(true);

    const data = buildAppSavePayload(initialForm, activeForm, app);

    if (Object.keys(data).length > 0) {
      const saved = await updateApp(app.id, data, { silent: true }).catch((err) => {
        setError(err.message);
        return null;
      });
      if (!saved) {
        setSaving(false);
        return;
      }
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
      footer={
        <div className="flex justify-end gap-3">
          <button
            type="button"
            onClick={() => requestClose()}
            disabled={saving}
            className="port-btn port-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="edit-app-form"
            disabled={saving}
            className="port-btn port-btn-primary px-6"
          >
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      }
      beforeBody={<>
        <UnsavedChangesConfirm
          guard={routeGuard}
          when={!saving}
          question="Discard your unsaved app settings and leave?"
          label="Discard unsaved app settings"
          onDiscard={() => {
            setFormData(initialForm);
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
      <form id="edit-app-form" onSubmit={handleSubmit}>
        <fieldset disabled={saving} className="min-w-0 space-y-4">
          {activeTab === 'general' && (
            <GeneralTab formData={formData} setFormData={setFormData} />
          )}

          {activeTab === 'ports' && (
            showPorts
              ? <PortsTlsTab
                app={app}
                formData={formData}
                setFormData={setFormData}
                onTlsUpgraded={(port) => setInitialForm(prev => ({ ...prev, tlsPort: String(port) }))}
              />
              : <p className="text-sm text-port-text-muted">To configure launch ports for this app, select “Use the app’s own commands” under Commands.</p>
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

        </fieldset>
      </form>
    </Drawer>
  );
}
