import { CloudUpload, Sparkles } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { FormField } from '../../ui/FormField';
import ProviderModelSelector from '../../ProviderModelSelector';
import { strictToolFreeOneShotSelectionPolicy, supportsStrictToolFreeOneShot } from '../../../lib/providers/providerSelection';

// Obsidian mirror + activity-digest settings drawer body for DailyLogTab. State
// and save handlers stay in the parent (they share the entry/date lifecycle);
// this component only renders them.
export default function DailyLogSettingsPanel({
  vaultsResource,
  settings,
  setSettings,
  saveSettings,
  syncing,
  onSyncObsidian,
  settingsError,
  onRetrySettings,
  digestSettings,
  setDigestSettings,
  saveDigestSettings,
  providers,
  digestProvider,
}) {
  return (
    <div className="p-3 border-b border-port-border space-y-3">
      {vaultsResource.state === 'error' ? (
        <div>
          <span className="block text-xs text-gray-400 mb-1">Obsidian vault (mirror logs)</span>
          <ListLoadError what="Obsidian vaults" error={vaultsResource.error} onRetry={vaultsResource.retry} />
        </div>
      ) : (
        <FormField label="Obsidian vault (mirror logs)" labelClassName="block text-xs text-gray-400 mb-1">
          <select
            value={settings?.obsidianVaultId || ''}
            onChange={(e) => saveSettings({ obsidianVaultId: e.target.value || null })}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
          >
            <option value="">None — PortOS only</option>
            {vaultsResource.items.map((v) => (
              <option key={v.id} value={v.id}>{v.name}</option>
            ))}
          </select>
        </FormField>
      )}
      <FormField label="Folder inside vault" labelClassName="block text-xs text-gray-400 mb-1">
        <input
          type="text"
          value={settings?.obsidianFolder || ''}
          onChange={(e) => setSettings((s) => ({ ...(s || {}), obsidianFolder: e.target.value }))}
          onBlur={(e) => saveSettings({ obsidianFolder: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
          placeholder="Daily Log"
        />
      </FormField>
      <label className="flex items-center gap-2 text-xs text-gray-400">
        <input
          type="checkbox"
          checked={!!settings?.autoSync}
          onChange={(e) => saveSettings({ autoSync: e.target.checked })}
        />
        Auto-mirror to Obsidian on every save
      </label>
      <button
        onClick={onSyncObsidian}
        disabled={!settings?.obsidianVaultId || syncing}
        className="flex items-center gap-2 w-full px-3 py-1.5 rounded bg-port-card text-gray-300 text-xs hover:text-white hover:bg-port-border disabled:opacity-50"
      >
        <CloudUpload size={12} className={syncing ? 'animate-pulse' : ''} />
        Re-sync all entries now
      </button>
      <p className="text-[10px] text-gray-600">
        In a note, PortOS changes only its own marked part. Your other text stays.
      </p>
      <p className="text-[10px] text-gray-600">
        Entries embed into the Chief-of-Staff memory system automatically so agents can search
        across daily logs.
      </p>

      <div className="pt-3 border-t border-port-border space-y-3">
        <div className="flex items-center gap-2">
          <Sparkles size={13} className="text-port-accent" />
          <span className="text-xs font-medium text-white">Activity Digest auto-drafts</span>
        </div>
        <p className="text-[10px] text-gray-600">
          Summarizes each day&apos;s activity timeline (conversations, meetings, media) into a
          clearly-marked section of that day&apos;s log. Your typed and dictated text is never
          changed. Runs only when enabled below.
        </p>
        {settingsError ? (
          <ListLoadError what="the digest settings and AI provider list" onRetry={onRetrySettings} />
        ) : (<>
        <label htmlFor="digest-enabled" className="flex items-center gap-2 text-xs text-gray-400">
          <input
            id="digest-enabled"
            type="checkbox"
            checked={!!digestSettings?.enabled}
            onChange={(e) => saveDigestSettings({ enabled: e.target.checked })}
          />
          Enable the scheduled evening draft
        </label>
        <ProviderModelSelector
          label="AI provider (optional — narrative summary)"
          providers={providers}
          selectedProviderId={digestSettings?.provider || ''}
          onProviderChange={(id) => saveDigestSettings({ provider: id || null })}
          selectionPolicy={strictToolFreeOneShotSelectionPolicy}
          emptyProviderOption="None — structured summary only (no AI)"
        />
        {digestProvider && (
          <FormField label="Model (optional)" labelClassName="block text-xs text-gray-400 mb-1">
            <input
              id="digest-model"
              type="text"
              value={digestSettings?.model || ''}
              onChange={(e) => setDigestSettings((s) => ({ ...(s || {}), model: e.target.value }))}
              onBlur={(e) => saveDigestSettings({ model: e.target.value || null })}
              className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
              placeholder={digestProvider.defaultModel || 'provider default'}
            />
          </FormField>
        )}
        <FormField label="Evening run time" labelClassName="block text-xs text-gray-400 mb-1">
          <input
            id="digest-runtime"
            type="time"
            value={digestSettings?.runTime || '21:00'}
            onChange={(e) => setDigestSettings((s) => ({ ...(s || {}), runTime: e.target.value }))}
            onBlur={(e) => e.target.value && saveDigestSettings({ runTime: e.target.value })}
            className="bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
          />
        </FormField>
        <FormField label="Catch-up days (0–30)" labelClassName="block text-xs text-gray-400 mb-1">
          <input
            id="digest-catch-up-days"
            type="number"
            min="0"
            max="30"
            step="1"
            value={digestSettings?.catchUpDays ?? 3}
            onChange={(e) => setDigestSettings((s) => ({ ...(s || {}), catchUpDays: e.target.value === '' ? '' : Number(e.target.value) }))}
            onBlur={(e) => {
              if (e.target.value === '') return;
              const value = Math.max(0, Math.min(30, Math.trunc(Number(e.target.value))));
              e.target.value = String(value);
              saveDigestSettings({ catchUpDays: value });
            }}
            className="bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
          />
        </FormField>
        {digestSettings?.lastRunDate && (
          <p className="text-xs text-gray-500">Last auto-draft: {digestSettings.lastRunDate}</p>
        )}
        <p className="text-[10px] text-gray-600">
          {digestProvider && !supportsStrictToolFreeOneShot(digestProvider)
            ? `${digestProvider.name || digestProvider.id} cannot run tool-free, so drafts stay a structured summary with no AI narrative. The digest quotes other people's calendar and message text, so only API or tool-free providers draft it.`
            : digestProvider
            ? `Scheduled drafts will call ${digestProvider.name || digestProvider.id}. Use the Draft action in the toolbar to run it now.`
            : 'No AI provider selected — drafts are a deterministic structured summary with zero AI calls.'}
          {' '}Google Calendar and Gmail events are listed in the digest, but they stay out of the AI narrative and out of the copy that Ask and agents read.
        </p>
        </>)}
      </div>
    </div>
  );
}
