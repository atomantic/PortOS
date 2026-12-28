import { Save, Loader2, RefreshCw } from '../../icons';
import FormField from '../../ui/FormField';

export default function ScheduledSyncSection({
  idPrefix, heading, enabledLabel, intervalLabel, intervalHelp,
  settings, onSave, onRunNow, running, runDisabled, runLabel, disabledNotice,
}) {
  const { enabled, setEnabled, intervalMinutes, setIntervalMinutes, dirty, saving, loadError } = settings;
  return (
    <div className="space-y-3">
      <h4 className="text-sm font-semibold text-gray-200">{heading}</h4>
      <label htmlFor={`${idPrefix}-enabled`} className="flex items-center gap-2 text-sm text-gray-200 cursor-pointer">
        <input id={`${idPrefix}-enabled`} type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="w-4 h-4 accent-port-accent" />
        {enabledLabel}
      </label>
      <FormField label={intervalLabel} labelClassName="block text-xs uppercase tracking-wider text-gray-500 mb-1">
        <input
          id={`${idPrefix}-interval`}
          type="number"
          min={1}
          max={1440}
          value={intervalMinutes}
          onChange={(e) => setIntervalMinutes(e.target.value)}
          className="w-32 px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
        />
        {intervalHelp && <p className="text-xs text-gray-500 mt-1">{intervalHelp}</p>}
      </FormField>
      <div className="flex flex-wrap gap-2 pt-1">
        <button type="button" onClick={onSave} disabled={!dirty || saving || loadError} className="port-btn port-btn-tint gap-2 min-h-[40px] px-4 py-2 rounded-lg text-sm disabled:opacity-40 disabled:cursor-not-allowed">
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          {saving ? 'Saving...' : 'Save'}
        </button>
        <button type="button" onClick={onRunNow} disabled={runDisabled ?? running} className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-accent text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40">
          {running ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          {runLabel}
        </button>
      </div>
      {disabledNotice && <p className="text-xs text-gray-500">{disabledNotice}</p>}
    </div>
  );
}
