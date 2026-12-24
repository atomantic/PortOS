import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import { Link } from '../../lib/router/index.js';
import { Wrench } from '../icons';
import FeatureProviderPicker from '../FeatureProviderPicker';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';

const INITIAL_FORM = { autoPromote: false, verifyCommand: '', providerId: '', model: '' };
const readForm = (settings) => ({
  autoPromote: settings.autofixer?.autoPromote === true,
  verifyCommand: settings.autofixer?.verifyCommand || '',
  providerId: settings.autofixer?.providerId || '',
  model: settings.autofixer?.model || '',
});
// Only what the user changed is sent, so a stale tab cannot put back a toggle another tab turned off.
// Provider and model travel together, and an unset provider stays unset (the picker shows the Claude
// Code default without pinning it).
const writeForm = (values, saved) => {
  const autofixer = {};
  if (values.autoPromote !== saved.autoPromote) autofixer.autoPromote = values.autoPromote;
  if (values.verifyCommand !== saved.verifyCommand) autofixer.verifyCommand = values.verifyCommand;
  if (values.providerId && (values.providerId !== saved.providerId || values.model !== saved.model)) {
    autofixer.providerId = values.providerId;
    autofixer.model = values.model;
  }
  return autofixer;
};

/**
 * Settings tab for the PortOS Autofixer — picks which configured CLI provider
 * + model runs when a monitored PM2 process crashes. The autofixer reads this
 * (`settings.autofixer`) from the shared data file in its own process.
 */
export function AutofixerTab() {
  const { values, isDirty, set, state, loadError, retry, save, saving, saveError, discard, guard } = useSettingsSlice({
    read: readForm,
    write: writeForm,
    slicePath: 'autofixer',
    initial: INITIAL_FORM,
    successMessage: 'Autofixer settings saved',
    failureLabel: 'Could not save Autofixer settings',
    guardUnsaved: true,
  });
  const { autoPromote, verifyCommand, providerId, model } = values;
  const ready = state === 'ready';
  const discardAndExit = () => { discard(); guard.proceed(); };
  return (
    <div className="space-y-6">
      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <Wrench size={16} className="text-port-accent" />
          <h2 className="text-lg font-semibold text-white">Autofixer AI provider</h2>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          When a monitored process crashes, the Autofixer runs this AI provider to read the logs
          and propose a fix in an isolated checkout. Fixes are staged for review by default; apply or discard
          them in the History tab of Dev Tools → Autofixer. Automatic application and restart require the toggle below.
          Repairs run only on a Claude Code or Codex CLI provider. Claude uses file-editing tools;
          Codex runs commands in a sandbox with network access disabled.
        </p>
        {ready && (
          <FeatureProviderPicker
            featureKey="autofixer"
            value={{ providerId, model }}
            onChange={(next) => { set('providerId', next.providerId); set('model', next.model); }}
            hint={`Defaults to Claude Code when unset. Configure providers under ${PROVIDERS_PAGE_BREADCRUMB}.`}
          />
        )}
        <div className="mt-6 space-y-3">
          {state === 'loading' && <BrailleSpinner text="Loading Autofixer settings" />}
          {state === 'load-failed' && <ListLoadError what="Autofixer settings" error={loadError} onRetry={retry} />}
          <UnsavedChangesConfirm
            guard={guard}
            when={!saving}
            question="Discard your unsaved Autofixer settings?"
            label="Discard unsaved Autofixer settings"
            onDiscard={discardAndExit}
          />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={autoPromote} disabled={!ready || saving}
              onChange={event => set('autoPromote', event.target.checked)} />
            Apply fixes automatically
          </label>
          <p className="text-xs text-port-warning">Automatically applies validated patches to the live checkout and restarts the process.</p>
          <label className="block text-sm">
            Verify command
            <input className="mt-1 block w-full bg-port-bg border border-port-border rounded p-2"
              value={verifyCommand} maxLength={500} disabled={!ready || saving}
              onChange={event => set('verifyCommand', event.target.value)} placeholder="npm test" />
          </label>
          <p className="text-xs text-gray-400">Optional command run in the isolated checkout before staging or automatic application. The check runs in bubblewrap on Linux, or in Docker when <Link className="text-port-accent hover:underline" to="/settings/features">Docker containment</Link> is on. Without either one the check is refused and the fix is not applied.</p>
          <button type="button" className="port-btn port-btn-primary" disabled={!ready || saving || !isDirty} onClick={() => save()}>
            {saving ? 'Saving…' : 'Save Autofixer settings'}
          </button>
          {saveError && <p role="alert" className="text-port-error text-sm">{saveError}</p>}
        </div>
      </div>
    </div>
  );
}
