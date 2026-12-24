/**
 * What the Persistent Mind receives on each wake: the queued signals waiting
 * for its decision (live, configurable) and the other inputs every wake carries.
 */
import { useState } from 'react';
import { Inbox } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import ToggleSwitch from '../ToggleSwitch';
import MindMediaPolicyCard from './MindMediaPolicyCard';
import ListLoadError from '../ui/ListLoadError';
import { Link } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { getPersistentMindSignals, previewMindGrokVideoRule, updateCosConfig } from '../../services/apiAgents.js';
import { formatDateTime } from '../../lib/formatters';

const SIGNAL_EVENTS = ['cos:mind:signals', 'creative-sketch:changed'];
const ITEM_CHOICES = [3, 5, 10, 20, 30];
const GRANT_LABELS = { readPortos: 'Read PortOS', createTasks: 'Create tasks', fileIssues: 'File issues' };
const fieldClass = 'rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text';

function SignalCard({ signal, saving, onSave }) {
  const waiting = signal.total == null ? 'Unavailable' : `${signal.total} waiting`;
  return (
    <section aria-label={signal.label} className="rounded-xl border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-sm font-medium text-port-text">{signal.label} <span className="ml-1 rounded-full bg-port-bg px-2 py-0.5 text-xs text-port-text-muted">{waiting}</span></h4>
          <p className="mt-1 text-xs text-port-text-muted">{signal.description}</p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1 text-xs text-port-text">
            <input type="checkbox" checked={signal.enabled} disabled={saving} onChange={(event) => onSave(signal.id, { enabled: event.target.checked })} />
            Send on wake
          </label>
          <label className="flex items-center gap-1 text-xs text-port-text-muted">
            Up to
            <select aria-label={`Items of ${signal.label} per wake`} className={fieldClass} value={signal.maxItems} disabled={saving || !signal.enabled} onChange={(event) => onSave(signal.id, { maxItems: Number(event.target.value) })}>
              {[...new Set([...ITEM_CHOICES, signal.maxItems])].sort((a, b) => a - b).map((count) => <option key={count} value={count}>{count}</option>)}
            </select>
          </label>
        </div>
      </div>
      {signal.missingCapabilities?.length > 0 && (
        <p className="mt-2 text-xs text-port-warning">
          The Mind can see these but not act on them until <Link to="/cos/mind?panel=tools" className="underline">{signal.missingCapabilities.map((id) => GRANT_LABELS[id] || id).join(' and ')}</Link> is on.
        </p>
      )}
      {signal.error && <p role="status" className="mt-2 text-xs text-port-error">{signal.error}</p>}
      {signal.items.length > 0 ? (
        <ul className="mt-2 divide-y divide-port-border">
          {signal.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 text-xs">
              <Link to={item.link} className="min-w-0 truncate text-port-text hover:text-port-accent">{item.label}</Link>
              <span className="text-port-text-muted">{item.detail}{item.done?.length ? ` · done: ${item.done.join(', ')}` : ''}</span>
              {item.since && <span className="w-full text-[11px] text-port-text-muted">Waiting since {formatDateTime(item.since, '')}</span>}
            </li>
          ))}
          {signal.total > signal.items.length && <li className="py-1.5 text-xs text-port-text-muted">+{signal.total - signal.items.length} more wait for later wakes</li>}
        </ul>
      ) : signal.total === 0 && <p className="mt-2 text-xs text-port-text-muted">Nothing waiting.</p>}
      <Link to={signal.link} className="mt-2 inline-block text-xs font-medium text-port-accent hover:underline">Open {signal.label.toLowerCase()}</Link>
    </section>
  );
}

const PLAY_STATE = {
  'work-waiting': 'Other work waits, so the next wake does that first.',
  'day-used': 'That is all for today.',
  'awaiting-reaction': 'Paused while three ideas from the Mind have no like, dislike or note.',
  'gpu-busy': 'The GPU is busy right now.',
};

function CreativePlayCard({ signal, saving, onSave }) {
  const { enabled, timesPerDay, usedToday, hold, missingCapabilities } = signal;
  const state = [
    usedToday > 0 && `Used ${usedToday} of ${timesPerDay} today.`,
    PLAY_STATE[hold] || (usedToday === 0 && !hold && 'Ready for the next quiet wake.'),
  ].filter(Boolean).join(' ');
  return (
    <section aria-label={signal.label} className="rounded-xl border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-64">
          <h4 className="text-sm font-medium text-port-text">{signal.label}</h4>
          <p className="mt-1 text-xs text-port-text-muted">{signal.description} Pictures and clips render on this machine only.</p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1 text-xs text-port-text-muted">
            Times per day
            <select className={fieldClass} value={timesPerDay} disabled={saving || !enabled} onChange={(event) => onSave({ timesPerDay: Number(event.target.value) })}>
              {[1, 2, 3, 4, 5, 6].map((count) => <option key={count} value={count}>{count}</option>)}
            </select>
          </label>
          <ToggleSwitch size="sm" ariaLabel={signal.label} enabled={enabled} disabled={saving} onChange={() => onSave({ enabled: !enabled })} />
        </div>
      </div>
      {enabled && missingCapabilities.length > 0 && (
        <p className="mt-2 text-xs text-port-warning">
          Needs <Link to="/cos/mind?panel=tools" className="underline">{missingCapabilities.map((id) => GRANT_LABELS[id] || id).join(' and ')}</Link>, which is off.
        </p>
      )}
      {signal.error ? <p role="status" className="mt-2 text-xs text-port-error">{signal.error}</p>
        : enabled && !missingCapabilities.length && state && <p className="mt-2 text-xs text-port-text">{state}</p>}
      <Link to={`${signal.link}?source=mind`} className="mt-2 inline-block text-xs font-medium text-port-accent hover:underline">Open the Mind’s ideas</Link>
    </section>
  );
}

const RULE_FIELDS = [
  { key: 'normalAbove', label: 'More than (%)', min: 1, max: 99 },
  { key: 'nearResetAtLeast', label: 'Or at least (%)', min: 1, max: 100 },
  { key: 'withinHours', label: 'If reset is within (hours)', min: 0, max: 168 },
];

function GrokVideoRule({ rule, saving, onSave }) {
  const [draft, setDraft] = useState({});
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState(null);
  const dirty = Object.keys(draft).some(key => Number(draft[key]) !== rule[key]);
  const buttonClass = 'rounded border border-port-border px-3 py-1.5 text-xs text-port-text hover:border-port-accent disabled:opacity-50';
  const check = async () => {
    setChecking(true);
    setPreview(null);
    try {
      setPreview(await previewMindGrokVideoRule({ silent: true }));
    } catch {
      setPreview({ decision: 'unknown', reason: 'Could not check the Grok video allowance.' });
    } finally {
      setChecking(false);
    }
  };
  return (
    <form onSubmit={async (event) => {
      event.preventDefault();
      await onSave({ grokVideoRule: Object.fromEntries(RULE_FIELDS.map(({ key }) => [key, Number(draft[key] ?? rule[key])])) });
    }} className="mt-3 space-y-2 border-t border-port-border pt-3">
      <h4 className="text-sm font-semibold text-port-text">Grok video rule preview</h4>
      <p className="text-xs text-port-text-muted">Check the weekly allowance from the video renderer’s CLI. This does not render or enable unattended use. Set hours to 0 to disable the exception.</p>
      <div className="flex flex-wrap gap-2">
        {RULE_FIELDS.map(({ key, label, min, max }) => (
          <label key={key} htmlFor={`grok-rule-${key}`} className="flex flex-col gap-1 text-xs text-port-text-muted">
            {label}
            <input id={`grok-rule-${key}`} className={`${fieldClass} w-24`} type="number" min={min} max={max} step={1}
              required value={draft[key] ?? rule[key]} disabled={saving || checking}
              onChange={(event) => { setDraft(previous => ({ ...previous, [key]: event.target.value })); setPreview(null); }} />
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={buttonClass} disabled={!dirty || saving || checking}>Save rule</button>
        <button type="button" className={buttonClass} disabled={dirty || saving || checking} onClick={check}>{checking ? 'Checking…' : 'Check saved rule'}</button>
      </div>
      {preview && <p role="status" className="text-xs text-port-text">
        {preview.decision === 'unknown' ? preview.reason
          : `${preview.decision === 'matches' ? 'Matches the rule' : 'Below the threshold'}: ${Number(preview.remaining.toFixed(2))}% remaining. Resets ${formatDateTime(preview.resetsAt, 'at an unknown time')}.`}
      </p>}
    </form>
  );
}

export default function PersistentMindWakeSignalsPanel({ active = true }) {
  const { data, loading, error, refetch } = useSocketResource(
    ({ signal }) => getPersistentMindSignals({ signal, silent: true }),
    { namespace: 'cos', events: SIGNAL_EVENTS, enabled: active },
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  const save = async (patch) => {
    setSaving(true);
    setSaveError('');
    await updateCosConfig({ persistentMindWakeSignals: patch }, { silent: true })
      .then(() => refetch())
      .catch((nextError) => setSaveError(nextError?.message || 'Could not save'))
      .finally(() => setSaving(false));
  };

  if (error && !data) return <ListLoadError what="the Mind's wake inputs" error={error} onRetry={refetch} />;
  if (!data) return loading ? <BrailleSpinner /> : null;
  const queues = data.signals.filter(({ id }) => id !== 'creative-play');
  const creativePlay = data.signals.find(({ id }) => id === 'creative-play');
  const waiting = queues.reduce((sum, signal) => sum + (signal.enabled && signal.total ? signal.total : 0), 0);

  return (
    <div className="space-y-4">
      <div>
        <h3 className="flex items-center gap-2 text-sm font-semibold text-port-text"><Inbox size={16} /> Waiting for the Mind</h3>
        <p className="mt-1 text-xs text-port-text-muted">
          {waiting ? `${waiting} item${waiting === 1 ? '' : 's'} reach the Mind on its next wake, oldest first.` : 'Nothing is queued for the Mind right now.'} Each item stays queued until the Mind handles it. Updates live.
        </p>
        {saveError && <p role="status" className="mt-1 text-xs text-port-error">{saveError}</p>}
      </div>
      {queues.map((signal) => <SignalCard key={signal.id} signal={signal} saving={saving} onSave={(id, patch) => save({ signals: { [id]: patch } })} />)}
      {creativePlay && <CreativePlayCard signal={creativePlay} saving={saving} onSave={(patch) => save({ signals: { 'creative-play': patch } })} />}
      {data.mediaPolicy && data.mediaBackends && <MindMediaPolicyCard policy={data.mediaPolicy} backends={data.mediaBackends} saving={saving} onSave={mediaPolicy => save({ mediaPolicy })} />}
      <section aria-label="Provider usage" className="rounded-xl border border-port-border bg-port-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-port-text">Provider usage</h3>
          <ToggleSwitch size="sm" ariaLabel="Include provider usage on wake" enabled={data.includeProviderUsage === true}
            disabled={saving} onChange={() => save({ includeProviderUsage: data.includeProviderUsage !== true })} />
        </div>
        <p className="mt-1 text-xs text-port-text-muted">
          Send this instance’s last saved subscription readings and reset times to the selected Mind model. This does not grant spending access.
          Grok Build usage does not verify a video allowance.
        </p>
        <Link to="/devtools/usage" className="mt-2 inline-block text-xs font-medium text-port-accent hover:underline">Open provider usage</Link>
        {data.grokVideoRule && <GrokVideoRule rule={data.grokVideoRule} saving={saving} onSave={save} />}
      </section>
      <section aria-label="Every wake also carries">
        <h3 className="text-sm font-semibold text-port-text">Every wake also carries</h3>
        <ul className="mt-2 divide-y divide-port-border rounded-xl border border-port-border bg-port-card">
          {data.inputs.map((input) => (
            <li key={input.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <span className={input.on ? 'text-port-text' : 'text-port-text-muted line-through'}>{input.label}</span>
              <span className="text-port-text-muted">{input.on ? 'On' : 'Off'} · {input.control}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
