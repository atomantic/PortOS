import { useEffect, useId, useMemo, useState } from 'react';
import Drawer from '../../Drawer.jsx';
import InlineConfirmRow from '../../ui/InlineConfirmRow.jsx';
import FormAlert from '../../ui/FormAlert.jsx';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm.jsx';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard.js';
import { formatDateTime } from '../../../lib/formatters.js';
import { previewSourceWatch, removeSourceWatch, saveSourceWatch } from '../../../services/apiBrain.js';
import { watchStatus } from './SourceWatchButton.jsx';

const field = 'block w-full rounded-md border border-port-border bg-port-bg p-2 text-sm';
const button = 'min-h-11 rounded-md border border-port-border px-3 text-sm hover:border-port-accent disabled:opacity-50';
const keywordList = value => [...new Set(value.split('\n').map(word => word.trim()).filter(Boolean))];
const makeDraft = (watch, type) => ({
  mode: watch?.settings.mode ?? (type === 'feed' ? 'feed_items' : 'page_text'),
  intervalMinutes: watch?.settings.intervalMinutes ?? 60,
  include: watch?.settings.includeKeywords.join('\n') ?? '',
  exclude: watch?.settings.excludeKeywords.join('\n') ?? '',
  notifyOnBaseline: watch?.settings.notifyOnBaseline ?? false,
});

export default function SourceWatchDrawer({ source, type, resource, onClose }) {
  const watch = resource.watches[source.id];
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState(null);
  const [closing, setClosing] = useState(false);
  const saved = makeDraft(watch, type);
  const current = draft ?? saved;
  // The number input yields a string, so a retyped interval must still compare equal to the saved number.
  const dirty = JSON.stringify({ ...current, intervalMinutes: Number(current.intervalMinutes) }) !== JSON.stringify(saved);
  const saving = Boolean(pending) && pending !== 'test';
  // Removing the watch discards the draft on purpose, so nothing asks while it runs.
  const guarded = dirty && pending !== 'remove';

  // Close is page state rather than a navigation, so it raises the same one question as the router guard.
  const guard = useUnsavedChangesGuard(guarded);
  const question = useMemo(() => ({
    blocked: guard.blocked || (closing && guarded),
    reset: () => { setClosing(false); guard.reset(); },
  }), [guard, closing, guarded]);
  useEffect(() => {
    if (!guarded) setClosing(false);
  }, [guarded]);

  const requestClose = () => {
    if (!guarded) onClose();
    else if (!saving) setClosing(true);
  };
  const discardAndLeave = () => {
    setDraft(null);
    guard.proceed();
    if (closing) onClose();
  };

  return (
    <Drawer
      open
      onClose={requestClose}
      title="Watch for changes"
      subtitle={source.title || source.url}
      closeOnEsc={!dirty && !saving}
      closeOnBackdrop={!dirty && !saving}
      beforeBody={(
        <UnsavedChangesConfirm
          guard={question}
          when={!saving}
          question="Discard your unsaved changes to this watch?"
          label={`Discard unsaved watch changes for ${source.title || source.url}`}
          onDiscard={discardAndLeave}
        />
      )}
    >
      {resource.loading && <p role="status">Loading watch…</p>}
      {resource.error && (
        <div className="mb-3 space-y-2">
          <p role="alert">Could not load watches.</p>
          <button type="button" className={button} onClick={resource.refetch}>Retry</button>
        </div>
      )}
      {resource.loaded && (
        <SourceWatchForm sourceId={source.id} type={type} watch={watch} onChange={resource.apply} onClose={onClose}
          current={current} dirty={dirty} setDraft={setDraft} pending={pending} setPending={setPending} />
      )}
    </Drawer>
  );
}

function SourceWatchForm({ sourceId, type, watch, onChange, onClose, current, dirty, setDraft, pending, setPending }) {
  const id = useId();
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const validInterval = Number.isInteger(Number(current.intervalMinutes))
    && Number(current.intervalMinutes) >= 15 && Number(current.intervalMinutes) <= 10080;
  const update = patch => {
    setDraft({ ...current, ...patch });
    setPreview(null);
  };

  const settings = {
    enabled: watch?.settings.enabled ?? true,
    paused: watch?.settings.paused ?? false,
    intervalMinutes: Number(current.intervalMinutes),
    mode: current.mode,
    includeKeywords: keywordList(current.include),
    excludeKeywords: keywordList(current.exclude),
    notifyOnBaseline: current.notifyOnBaseline,
  };

  const runAction = async action => {
    setPending(action);
    setError(null);
    try {
      const options = { silent: true };
      if (action === 'test') {
        setPreview(null);
        setPreview(await previewSourceWatch(type, sourceId, settings, options));
      } else if (action === 'remove') {
        await removeSourceWatch(type, sourceId, options);
        onChange(sourceId, null);
        onClose();
      } else {
        const input = action === 'toggle'
          ? { ...watch.settings, enabled: true, paused: watch.settings.enabled && !watch.settings.paused }
          : settings;
        const updated = await saveSourceWatch(type, sourceId, input, options);
        onChange(sourceId, updated);
        setDraft(null);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setPending(null);
    }
  };
  return (
    <form className="space-y-4 text-sm" aria-describedby={error ? `${id}-error` : undefined} onSubmit={event => {
      event.preventDefault();
      if (!pending && validInterval && (!watch || dirty)) void runAction('save');
    }}>
      {watch && (
        <div role="status" className="rounded border border-port-border p-3 space-y-1">
          <p className={watch.lastStatus === 'stale' ? 'text-port-warning' : 'text-white'}>{watchStatus(watch)}</p>
          {watch.lastCheckedAt && <p>Last checked {formatDateTime(watch.lastCheckedAt)}</p>}
          {watch.lastError && <p className="text-port-warning">{watch.lastError}</p>}
        </div>
      )}
      <p>Matching changes appear in Review Hub. The first successful check sets the baseline.</p>
      <fieldset className="space-y-3 disabled:opacity-70" disabled={Boolean(pending)}>
        {type === 'link' && (
          <label className="block space-y-1" htmlFor={`${id}-mode`}>
            Check for
            <select id={`${id}-mode`} className={field} value={current.mode} onChange={e => update({ mode: e.target.value })}>
              <option value="page_text">New or changed page text</option>
              <option value="feed_items">New RSS or Atom items</option>
            </select>
          </label>
        )}
        <label className="block space-y-1" htmlFor={`${id}-interval`}>
          Minutes between checks
          <input id={`${id}-interval`} type="number" min={15} max={10080} required aria-invalid={!validInterval || undefined} className={`${field} max-w-32`}
            value={current.intervalMinutes} onChange={e => update({ intervalMinutes: e.target.value })} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1" htmlFor={`${id}-include`}>
            Include keywords
            <textarea id={`${id}-include`} rows={3} className={field} placeholder="One per line" value={current.include}
              onChange={e => update({ include: e.target.value })} />
          </label>
          <label className="block space-y-1" htmlFor={`${id}-exclude`}>
            Exclude keywords
            <textarea id={`${id}-exclude`} rows={3} className={field} placeholder="One per line" value={current.exclude}
              onChange={e => update({ exclude: e.target.value })} />
          </label>
        </div>
        <label className="flex items-center gap-2" htmlFor={`${id}-notify`}>
          <input id={`${id}-notify`} type="checkbox" checked={current.notifyOnBaseline} onChange={e => update({ notifyOnBaseline: e.target.checked })} />
          Alert for matches on the first check
        </label>
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={button} disabled={Boolean(pending) || !validInterval || (watch && !dirty)}>
          {pending === 'save' ? 'Saving…' : 'Save watch'}
        </button>
        <button type="button" className={button} disabled={Boolean(pending) || !validInterval} onClick={() => runAction('test')}>
          {pending === 'test' ? 'Testing…' : 'Test without notifying'}
        </button>
        {watch && (
          <>
            <button type="button" className={button} disabled={Boolean(pending) || dirty} onClick={() => runAction('toggle')}>
              {watch.settings.paused || !watch.settings.enabled ? 'Resume' : 'Pause'}
            </button>
            <button type="button" className={button} disabled={Boolean(pending)} onClick={() => setConfirmRemove(true)}>Remove watch</button>
          </>
        )}
      </div>
      {confirmRemove && (
        <InlineConfirmRow question="Remove this watch and its alerts?" confirmText="Remove watch" confirmDisabled={Boolean(pending)}
          onConfirm={() => runAction('remove')} onCancel={() => setConfirmRemove(false)} />
      )}
      <FormAlert id={`${id}-error`} as="p" className="text-port-error break-words">{error}</FormAlert>
      {preview && (
        <section aria-label="Preview results" className="space-y-2 rounded border border-port-border p-3 break-words">
          <h3 className="font-medium">Saved baseline</h3>
          <p>{preview.baselineSeededAt ? formatDateTime(preview.baselineSeededAt) : 'No baseline yet'}</p>
          {preview.baseline.length > 0 && <ul className="list-disc pl-5">{preview.baseline.map((text, index) => <li key={`${index}-${text}`}>{text}</li>)}</ul>}
          <h3 className="font-medium">Current matches</h3>
          {preview.error ? <p role="alert" className="text-port-warning">{preview.error}</p> : (
            <>
              <p>{preview.matchCount} {preview.matchCount === 1 ? 'match' : 'matches'}</p>
              {preview.matches.length > 0 && (
                <ul className="list-disc pl-5">
                  {preview.matches.map(match => <li key={match.key}>{match.text}{match.rule && ` (matched “${match.rule}”)`}</li>)}
                </ul>
              )}
            </>
          )}
        </section>
      )}
    </form>
  );
}
