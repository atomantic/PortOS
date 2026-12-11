// Guides Google OAuth client setup with setup state, intro, and className.
//
// Google OAuth client setup form (automated browser run or pasted credentials),
// shared by the Calendar and Messages config tabs. State comes from
// `useGoogleOAuthSetup`, so it survives this section unmounting.

import { RefreshCw, Key, Monitor, Wand2 } from './icons';
import { FormField } from './ui/FormField';

export default function GoogleOAuthSetupSection({ setup, intro, className = '' }) {
  const { form, setForm, saving, saveCredentials, step, progress, startAutoSetup, continueAutoSetup, cancelAutoSetup } = setup;

  return (
    <div className={`space-y-3 ${className}`}>
      <p className="text-xs text-gray-500">{intro}</p>

      {!step ? (
        <button
          onClick={startAutoSetup}
          className="flex w-full items-center justify-center gap-1.5 rounded border border-port-accent/20 bg-port-accent/10 px-3 py-2 text-xs text-port-accent hover:bg-port-accent/20"
        >
          <Monitor size={14} />
          Set up with PortOS Browser
        </button>
      ) : step === 'running' ? (
        <div className="flex items-center gap-2 rounded border border-port-border bg-port-bg/80 p-3">
          <RefreshCw size={14} className="shrink-0 animate-spin text-port-accent" />
          <p className="text-xs text-gray-400" role="status" aria-live="polite">
            {progress?.message || 'Automating Google Cloud setup... This may take up to a minute.'}
          </p>
        </div>
      ) : step === 'login' ? (
        <div className="space-y-2 rounded border border-port-border bg-port-bg/80 p-3">
          <div className="flex items-center gap-1.5 text-xs font-medium text-port-accent">
            <Monitor size={12} />
            Google Cloud Console is open in the PortOS browser
          </div>
          <div className="space-y-1 text-xs text-gray-400">
            <p>1. Log in to your Google account if needed.</p>
            <p>2. Select or create a Google Cloud project.</p>
            <p>3. Click Continue and PortOS will finish the setup.</p>
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              onClick={continueAutoSetup}
              className="flex items-center gap-1 rounded bg-port-accent px-3 py-1.5 text-xs text-white hover:bg-port-accent/80"
            >
              <Wand2 size={12} /> Continue
            </button>
            <button
              onClick={cancelAutoSetup}
              className="rounded bg-port-border px-3 py-1.5 text-xs text-gray-400 hover:text-white"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 p-2 text-xs text-port-success">
          <Key size={12} />
          Setup complete. Finish authorization in the opened tab.
        </div>
      )}

      {/* Manual setup stays available as the fallback. */}
      <details className="text-xs text-gray-600">
        <summary className="cursor-pointer font-medium text-gray-400 hover:text-white">
          Manual setup (paste credentials)
        </summary>
        <div className="mt-2 space-y-2">
          <FormField label="Google OAuth Client ID" labelClassName="block text-xs text-gray-400 mb-1">
            <input
              type="text"
              value={form.clientId}
              onChange={e => setForm(f => ({ ...f, clientId: e.target.value }))}
              placeholder="123456789-abc.apps.googleusercontent.com"
              className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs text-white placeholder-gray-600"
            />
          </FormField>
          <FormField label="Google OAuth Client Secret" labelClassName="block text-xs text-gray-400 mb-1">
            <input
              type="password"
              value={form.clientSecret}
              onChange={e => setForm(f => ({ ...f, clientSecret: e.target.value }))}
              placeholder="GOCSPX-..."
              className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs text-white placeholder-gray-600"
            />
          </FormField>
          <button
            onClick={saveCredentials}
            disabled={saving || !form.clientId || !form.clientSecret}
            className="flex items-center gap-1 rounded bg-port-accent px-2.5 py-1.5 text-xs text-white hover:bg-port-accent/80 disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save & Authorize'}
          </button>
        </div>
      </details>
    </div>
  );
}

export function GoogleWorkspaceAccessNote({ product }) {
  return (
    <p className="text-xs text-port-text-muted">
      Use Google OAuth for regular {product} access. Google’s{' '}
      <a href="https://developers.google.com/workspace/guides/quota-usage-tiers" target="_blank" rel="noreferrer"
        className="text-port-accent underline">Standard Tier</a>{' '}
      is free and doesn’t require Cloud Billing. AI features require a separate Google-approved connection.{' '}
      <a href="https://workspace.google.com/terms/ai-tools/" target="_blank" rel="noreferrer"
        className="text-port-accent underline">Google’s agent-access rules</a>
    </p>
  );
}
