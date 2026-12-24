import { useEffect, useId, useRef, useState } from 'react';
import { compareLook } from '../../services/apiImageVideo.js';
import { formatPercent } from '../../lib/formatters.js';
import { formatSeconds } from '../../lib/lookCompareFormat.js';
import DataTable, { DataTableHead, DataTableHeaderCell } from '../ui/DataTable.jsx';

const pts = (n) => `${n > 0 ? '+' : ''}${(n * 100).toFixed(1)}`;
const toRef = (entry, stage) => ({ ...entry.ref, ...(entry.trim ? { trim: entry.trim } : {}), stage });

function RoleError({ label, role, onRetry }) {
  return (
    <p role="alert" className="flex flex-wrap items-center gap-2 rounded border border-port-error/40 bg-port-error/10 px-2 py-1 text-[11px] text-port-error">
      <span>{label}: {role.reason}</span>
      <button type="button" className="port-btn port-btn-secondary" onClick={onRetry}>Retry</button>
    </p>
  );
}

function Window({ role, entry }) {
  if (!role?.window) return null;
  const { startSec, endSec, durationSec, trimmed } = role.window;
  return (
    <span className="text-[11px] text-port-text-muted">
      {entry}: {formatSeconds(startSec)}–{formatSeconds(endSec)} of {formatSeconds(durationSec)}{trimmed ? ' (trimmed)' : ''} · {role.stage === 'rendered' ? 'rendered result' : 'original media'}
    </span>
  );
}

function RoleTable({ title, role, onPick, pickedAt }) {
  const headingId = useId();
  const rows = role.vsTarget?.samples || [];
  return (
    <section aria-label={`${title} differences`} className="space-y-1">
      <h4 id={headingId} className="text-[11px] font-medium text-port-text">{title} vs target (points of full scale, source minus target)</h4>
      <div className="overflow-x-auto">
        <DataTable ariaLabelledBy={headingId} className="w-full text-left text-[11px]">
          <DataTableHead className="text-port-text-muted">
            <tr>
              <DataTableHeaderCell className="pr-2">Time</DataTableHeaderCell>
              <DataTableHeaderCell className="pr-2">Shadows</DataTableHeaderCell>
              <DataTableHeaderCell className="pr-2">Mid</DataTableHeaderCell>
              <DataTableHeaderCell className="pr-2">Highlights</DataTableHeaderCell>
              <DataTableHeaderCell className="pr-2">Hue</DataTableHeaderCell>
              <DataTableHeaderCell className="pr-2">Clip</DataTableHeaderCell>
              <DataTableHeaderCell><span className="sr-only">Actions</span></DataTableHeaderCell>
            </tr>
          </DataTableHead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.atSec} className={pickedAt === row.atSec ? 'bg-port-accent/10' : undefined}>
                <td className="pr-2">{formatSeconds(row.atSec)}</td>
                <td className="pr-2">{pts(row.lumaP5)}</td>
                <td className="pr-2">{pts(row.lumaP50)}</td>
                <td className="pr-2">{pts(row.lumaP95)}</td>
                <td className="pr-2">{row.hueShiftDeg == null ? 'neutral' : `${row.hueShiftDeg > 0 ? '+' : ''}${row.hueShiftDeg.toFixed(0)}°`}</td>
                <td className="pr-2">{formatPercent(role.samples.find((s) => s.atSec === row.atSec)?.stats.clipHighShare * 100)}</td>
                <td>
                  <button type="button" className="port-btn port-btn-tint" onClick={() => onPick(role, row.atSec)}>
                    Show {formatSeconds(row.atSec)}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </div>
      {role.vsTarget && (
        <p className="text-[11px] text-port-text-muted">
          Starts {pts(role.vsTarget.start.lumaP50)} mid from the target; the largest difference is at {formatSeconds(role.vsTarget.largest.atSec)}.
          {' '}Spread inside the window: {pts(role.summary.spread.lumaMean)} brightness.
          {role.summary.acrossCut ? ' Crosses a detected cut; parts are summarized separately.' : ''}
        </p>
      )}
      {role.unavailable?.length > 0 && (
        <p className="text-[11px] text-port-warning">Not measured: {role.unavailable.map((u) => `${formatSeconds(u.atSec)} (${u.reason})`).join(', ')}</p>
      )}
      <ul className="list-disc pl-4 text-[11px] text-port-text">
        {(role.observations || []).map((o) => (
          <li key={o.code}>{o.text}{o.check ? <span className="text-port-text-muted"> {o.check}</span> : null}</li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Compare look: pin a target still or take, measure a source (and an optional candidate) against it
 * over the shot's trim, and read the timestamped differences. Read-only: it never changes the film
 * look, a match, a project or an export. A changed selection discards the previous result.
 */
export default function LookComparePanel({ media = [], onSeek = null }) {
  const ids = { source: useId(), target: useId(), candidate: useId() };
  const [pick, setPick] = useState({ source: '', target: '', candidate: '' });
  const [stage, setStage] = useState('original');
  const [state, setState] = useState({ status: 'idle', result: null, error: null });
  const [shown, setShown] = useState(null);
  const seq = useRef(0);

  useEffect(() => () => { seq.current += 1; }, []);

  const byId = (id) => media.find((entry) => entry.id === id) || null;
  // Any change of selection or stage voids the shown result and any request still in flight.
  const discard = () => {
    seq.current += 1;
    setState({ status: 'idle', result: null, error: null });
    setShown(null);
  };
  const update = (role, value) => {
    setPick((previous) => ({ ...previous, [role]: value }));
    discard();
  };
  const source = byId(pick.source);
  const target = byId(pick.target);
  const candidate = byId(pick.candidate);
  const ready = Boolean(source && target);

  const measure = async () => {
    if (!ready) return;
    const mine = ++seq.current;
    setState({ status: 'loading', result: null, error: null });
    setShown(null);
    try {
      const result = await compareLook({
        source: toRef(source, stage),
        target: toRef(target, stage),
        ...(candidate ? { candidate: toRef(candidate, stage) } : {}),
      }, { silent: true });
      if (mine === seq.current) setState({ status: 'done', result, error: null });
    } catch (err) {
      if (mine === seq.current) setState({ status: 'error', result: null, error: err?.message || 'Comparison failed' });
    }
  };

  const { result } = state;
  const select = (role, label) => (
    <div className="flex items-center gap-2 text-xs">
      <label htmlFor={ids[role]} className="w-16 shrink-0 text-port-text-muted">{label}</label>
      <select id={ids[role]} value={pick[role]} onChange={(event) => update(role, event.target.value)}
        className="min-h-[44px] min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0">
        <option value="">{role === 'candidate' ? 'None' : 'Choose a take'}</option>
        {media.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
      </select>
    </div>
  );
  const pickSample = (role, atSec) => {
    setShown({ role, atSec });
    onSeek?.(atSec, role);
  };
  const shownSample = shown ? shown.role.samples.find((s) => s.atSec === shown.atSec) : null;

  return (
    <details className="rounded border border-port-border bg-port-bg/40 p-2 text-xs">
      <summary className="cursor-pointer font-medium text-port-text">Compare look</summary>
      <div className="mt-2 space-y-2">
        {media.length === 0 ? (
          <p className="text-port-text-muted">No stills or takes to compare yet.</p>
        ) : (
          <>
            {select('target', 'Target')}
            {select('source', 'Source')}
            {select('candidate', 'Candidate')}
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1 text-port-text-muted">
                <input type="checkbox" checked={stage === 'rendered'} onChange={(event) => { setStage(event.target.checked ? 'rendered' : 'original'); discard(); }} />
                These are rendered results
              </label>
              <button type="button" className="port-btn port-btn-secondary" disabled={!ready || state.status === 'loading'} onClick={measure}>
                {state.status === 'loading' ? 'Measuring…' : 'Measure'}
              </button>
            </div>
            {state.status === 'error' && (
              <p role="alert" className="flex flex-wrap items-center gap-2 text-port-error">
                <span>{state.error}</span>
                <button type="button" className="port-btn port-btn-secondary" onClick={measure}>Retry</button>
              </p>
            )}
          </>
        )}
        {result && (
          <div className="space-y-2" aria-live="polite">
            <div className="flex flex-col gap-0.5">
              <Window role={result.target} entry="Target" />
              <Window role={result.source} entry="Source" />
              <Window role={result.candidate} entry="Candidate" />
            </div>
            {result.target.status !== 'ok' && <RoleError label="Target" role={result.target} onRetry={measure} />}
            {result.source.status !== 'ok' && <RoleError label="Source" role={result.source} onRetry={measure} />}
            {result.candidate && result.candidate.status !== 'ok' && <RoleError label="Candidate" role={result.candidate} onRetry={measure} />}
            {result.source.status === 'ok' && result.target.status === 'ok' && (
              <RoleTable title="Source" role={result.source} onPick={pickSample} pickedAt={shown?.role === result.source ? shown.atSec : null} />
            )}
            {result.candidate?.status === 'ok' && result.target.status === 'ok' && (
              <RoleTable title="Candidate" role={result.candidate} onPick={pickSample} pickedAt={shown?.role === result.candidate ? shown.atSec : null} />
            )}
            {shownSample && result.target.status === 'ok' && (
              <div className="grid grid-cols-2 gap-2">
                <figure><img src={result.target.samples[0].thumbnail} alt="Target frame" className="w-full rounded" /><figcaption className="text-[11px] text-port-text-muted">Target</figcaption></figure>
                <figure><img src={shownSample.thumbnail} alt={`Frame at ${formatSeconds(shownSample.atSec)}`} className="w-full rounded" /><figcaption className="text-[11px] text-port-text-muted">At {formatSeconds(shownSample.atSec)}</figcaption></figure>
              </div>
            )}
          </div>
        )}
      </div>
    </details>
  );
}
