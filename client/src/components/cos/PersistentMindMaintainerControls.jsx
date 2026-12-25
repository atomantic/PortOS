import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { formatCount, plural } from '../../lib/formatters.js';
import useMindConfigDraft from './mind/useMindConfigDraft.js';
import MindDraftServerChanged from './mind/MindDraftServerChanged.jsx';
import FormAlert from '../ui/FormAlert.jsx';
import { getCosConfig, getPersistentMindMaintainer, previewPersistentMindMaintenance, updateCosConfig } from '../../services/apiAgents.js';
import { LOCAL_MODEL_ENGINES } from '../../../../server/lib/ui/copyGlossary.js';

export default function PersistentMindMaintainerControls({ onOpenTools, onAccessSaved }) {
  const id = useId();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const [rehearsing, setRehearsing] = useState(false);
  const [rehearsal, setRehearsal] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const [refreshWarning, setRefreshWarning] = useState(null);
  const loadVersion = useRef(0);
  // The role is the editable part; `pendingGrants` are app permissions that land with it on save.
  const server = useMemo(() => ({ role: data?.role ?? null, pendingGrants: [] }), [data?.role]);
  const form = useMindConfigDraft({ id: 'maintainer', server });
  const draft = form.values.role;
  const pendingGrants = form.values.pendingGrants;
  const { saving } = form;
  const load = useCallback(() => {
    const version = ++loadVersion.current;
    return getPersistentMindMaintainer({ silent: true }).then(next => {
      if (version !== loadVersion.current) return;
      setData(next);
      setRefreshWarning(null);
    }).catch(err => {
      if (version === loadVersion.current) throw err;
    });
  }, []);
  useEffect(() => {
    let active = true;
    load().catch(err => { if (active) setError(err?.message || 'Could not load maintainer settings'); });
    // A newer server value is adopted by the draft only while it is clean; otherwise it is surfaced.
    const stop = subscribeSocketEvent('cos:config:changed', () => {
      load().catch(err => { if (active) setRefreshWarning(err?.message || 'Could not refresh maintainer settings'); });
    });
    return () => { active = false; stop(); };
  }, [load]);
  const change = patch => { form.set('role', current => ({ ...current, ...patch })); setSaved(false); setRehearsal(null); setPreviewError(null); };
  const setPendingGrants = update => form.set('pendingGrants', update);
  const available = (data?.availableApps || []).filter(app => app.available);
  const selected = available.filter(app => draft?.appIds.includes(app.id));
  const allCovered = selected.length === available.length && draft?.appIds.length === available.length
    && selected.every(app => app.granted || pendingGrants.includes(app.id));
  const dirty = form.isDirty;
  const selectAll = () => {
    change({ appIds: available.map(app => app.id) });
    setPendingGrants(available.filter(app => !app.granted).map(app => app.id));
  };
  const toggleApp = (appId, checked) => {
    change({ appIds: checked ? [...draft.appIds, appId] : draft.appIds.filter(value => value !== appId) });
    if (!checked) setPendingGrants(current => current.filter(value => value !== appId));
  };
  const save = async event => {
    event.preventDefault();
    if (saving || !dirty) return;
    setError(null); setSaved(false); setRefreshWarning(null);
    await form.runSave(async () => {
      try {
        const patch = { persistentMindMaintainer: draft };
        if (pendingGrants.length) {
          // The shared allowlist can include task-only apps outside this roster.
          // An omitted list already grants every app, including future additions.
          const { persistentMindCapabilities } = await getCosConfig({ silent: true });
          const current = persistentMindCapabilities?.allowedAppIds;
          if (!persistentMindCapabilities || (current !== undefined && !Array.isArray(current))) {
            throw new Error('Could not read existing app permissions. Try saving again.');
          }
          if (Array.isArray(current)) {
            patch.persistentMindCapabilities = { allowedAppIds: [...new Set([...current, ...pendingGrants])] };
          }
        }
        const config = await updateCosConfig(patch, { silent: true });
        const role = config.persistentMindMaintainer;
        const granted = new Set(pendingGrants);
        setData(current => ({
          ...current,
          role,
          availableApps: (current?.availableApps || []).map(app => granted.has(app.id) ? { ...app, granted: true } : app),
        }));
        form.markSaved({ role, pendingGrants: [] });
        setSaved(true);
        onAccessSaved?.(config.persistentMindCapabilities);
        // The save has landed; a failed re-read is only a stale-view warning.
        await load().catch(err => setRefreshWarning(err?.message || 'Could not refresh maintainer settings'));
      } catch (err) {
        setError(err?.message || 'Could not save maintainer settings');
      }
    });
  };
  const preview = async () => {
    setRehearsing(true);
    setPreviewError(null);
    setRehearsal(null);
    await previewPersistentMindMaintenance({ silent: true })
      .then(setRehearsal)
      .catch(err => setPreviewError(err?.message || 'Could not rehearse maintenance'))
      .finally(() => setRehearsing(false));
  };
  const apps = [...(data?.availableApps || [])];
  for (const app of data?.apps || []) if (!apps.some(candidate => candidate.id === app.id)) apps.push(app);
  return (
    <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} className="text-sm font-semibold text-port-text">Development maintainer</h3>
      <p className="mt-1 text-xs text-port-text-muted">Save your repository selection and rehearse with the role off. Enable the role when you want Mind to check these repositories.</p>
      {error && <p role="alert" className="mt-2 text-xs text-port-error">{error}</p>}
      {!draft ? <p className="mt-2 text-xs text-port-text-muted">{error ? 'Settings unavailable.' : 'Loading maintainer settings…'}</p> : <form onSubmit={save} aria-describedby={previewError ? `${id}-preview-error` : undefined} className="mt-3 space-y-3">
        <MindDraftServerChanged draft={form} />
        <fieldset disabled={saving || rehearsing} className="space-y-3 disabled:opacity-60">
          <div className="flex items-center gap-2">
            <input id={`${id}-enabled`} type="checkbox" checked={draft.enabled} onChange={event => change({ enabled: event.target.checked })} />
            <label htmlFor={`${id}-enabled`} className="text-sm text-port-text">Enable maintainer role on this instance</label>
          </div>
          <fieldset className="space-y-2">
            <legend className="mb-2 text-xs font-medium text-port-text">Repository scope</legend>
            {available.length > 0 && <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto text-xs text-port-text">{formatCount(selected.length)} of {formatCount(available.length)} available repositories selected</span>
                <button type="button" onClick={selectAll}
                  disabled={allCovered}
                  className="min-h-11 rounded border border-port-accent/50 px-3 py-2 text-xs font-medium text-port-accent hover:bg-port-accent/10 focus-visible:ring-2 disabled:opacity-50">
                  Select and allow all
                </button>
                {dirty && <button type="button" onClick={() => { form.discard(); setSaved(false); setRehearsal(null); setPreviewError(null); }}
                  className="min-h-11 rounded border border-port-border px-3 py-2 text-xs text-port-text hover:bg-port-bg focus-visible:ring-2">Reset changes</button>}
              </div>
              <p className="text-xs text-port-text-muted">Select and allow all replaces the selection with currently available repositories and adds missing permissions on save. Checkboxes alone change only the maintenance scope.</p>
              {pendingGrants.length > 0 && <p role="status" className="text-xs text-port-warning">Saving will give enabled tools access to {plural(pendingGrants.length, 'additional app')}.</p>}
            </>}
            {apps.length === 0 && <p className="text-xs text-port-text-muted">No managed repositories are available. Add an app and configure its repository first.</p>}
            {apps.map(app => <div key={app.id} className="flex items-start gap-2">
              <input id={`${id}-app-${app.id}`} type="checkbox" checked={draft.appIds.includes(app.id)} onChange={event => toggleApp(app.id, event.target.checked)} />
              <label htmlFor={`${id}-app-${app.id}`} className="min-w-0 break-words text-xs text-port-text">{app.name}{app.repository ? ` · ${app.repository}` : ''}<span className="text-port-text-muted">{!app.available ? ' · Repository unavailable' : pendingGrants.includes(app.id) ? ' · Access on save' : !app.granted ? ' · Permission required' : ''}</span></label>
            </div>)}
          </fieldset>
          <div className="max-w-xs">
            <label htmlFor={`${id}-cadence`} className="text-xs font-medium text-port-text">Check interval (minutes)</label>
            <input id={`${id}-cadence`} type="number" min="5" max="10080" step="1" required value={draft.intervalMinutes} onChange={event => change({ intervalMinutes: event.target.value === '' ? '' : Number(event.target.value) })} className="mt-1 block w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text" />
            <p className="mt-1 text-xs text-port-text-muted">Mind checks the repositories when it wakes and the last check is older than this. It never starts issue claims: those start from each app’s claim schedule or Run now.</p>
          </div>
          <div className="max-w-xs space-y-1">
            <label htmlFor={`${id}-priority-classifier`} className="text-xs font-medium text-port-text">Priority classifier</label>
            <select id={`${id}-priority-classifier`} value={draft.priorityClassifier || 'none'} onChange={event => change({ priorityClassifier: event.target.value })}
              className="block w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text">
              <option value="none">Off</option>
              <option value="jev-shadow">{LOCAL_MODEL_ENGINES.jev.name} (compare only)</option>
            </select>
            <p className="text-xs text-port-text-muted">Compares observed priorities only when the {LOCAL_MODEL_ENGINES.jev.name} is already running. Never changes priorities or grants.</p>
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={saving || rehearsing || !dirty || !Number.isInteger(draft.intervalMinutes) || draft.intervalMinutes < 5 || draft.intervalMinutes > 10080} className="port-studio-btn port-studio-btn-primary">{saving ? 'Saving…' : 'Save maintainer settings'}</button>
          {saved && <p role="status" className="text-xs text-port-success">Maintainer settings saved.</p>}
          {refreshWarning && <p role="status" className="text-xs text-port-warning">Settings are saved, but the latest status could not be refreshed: {refreshWarning}</p>}
        </div>
        <div className="text-xs text-port-text-muted">
          <p>Saved role: {data.role.enabled ? 'Enabled' : 'Disabled'}. Prerequisites below reflect saved settings.</p>
          {(data.prerequisites || []).length > 0 ? <ul className="mt-2 list-disc space-y-1 pl-5">{data.prerequisites.map(item => <li key={item}>{item}</li>)}</ul> : <p className="mt-2">Configuration prerequisites are satisfied. This does not verify operational health.</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={preview} disabled={saving || rehearsing || Boolean(dirty) || !data.role.appIds.length}
            className="min-h-9 rounded border border-port-accent/50 px-3 py-1.5 text-xs text-port-accent hover:bg-port-accent/10 disabled:opacity-50">
            {rehearsing ? 'Checking repositories…' : 'Rehearse maintenance'}
          </button>
          {onOpenTools && <button type="button" onClick={onOpenTools} className="min-h-9 rounded border border-port-border px-3 py-1.5 text-xs text-port-text hover:bg-port-bg">Review app permissions</button>}
        </div>
        <p className="text-xs text-port-text-muted">A rehearsal checks the saved scope without starting Mind. Save scope changes before rehearsing.</p>
        <FormAlert id={`${id}-preview-error`} as="p" className="text-xs text-port-error">{previewError}</FormAlert>
        {rehearsal && <MaintenanceRehearsal result={rehearsal} applications={apps} />}
        <details className="rounded border border-port-border p-3">
          <summary className="cursor-pointer text-xs font-medium text-port-text">Maintainer charter preview (saved scope)</summary>
          <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs text-port-text-muted">{data.instructions || 'Charter unavailable.'}</pre>
        </details>
      </form>}
    </section>
  );
}

function MaintenanceRehearsal({ result, applications }) {
  const names = new Map(applications.map(app => [app.id, app.name]));
  const blockers = [...new Set((result.blockers || []).map(blocker => blocker.reason ?? blocker))];
  return (
    <section className="space-y-2 rounded border border-port-border bg-port-bg/50 p-3 text-xs" aria-label="Maintenance rehearsal results">
      <p role="status" className="font-medium text-port-text">
        {result.complete ? 'Rehearsal complete.' : 'Rehearsal incomplete.'}
      </p>
      {blockers.length > 0 && <ul className="list-disc space-y-1 pl-4 text-port-warning">
        {blockers.map(blocker => <li key={blocker}>{blocker.replaceAll('-', ' ')}</li>)}
      </ul>}
      {(result.apps || []).map(row => (
        <p key={row.appId} className="break-words text-port-text-muted">
          {names.get(row.appId) || row.appId}: {row.complete ? `${plural(row.issues.length, 'issue')}, ${formatCount(row.eligibleCount)} ready to claim · ${plural(row.pullRequests.length, 'PR')}` : 'could not inspect this repository completely'}
        </p>
      ))}
    </section>
  );
}
