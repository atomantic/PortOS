/** Local open-file telemetry and bounded count-only diagnostic history. */
import { useState } from 'react';
import { getFileDescriptorPressureDetails } from '../../services/apiSystem.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { formatCount, formatDateTime } from '../../lib/formatters.js';
import { fileDescriptorCountLabel, fileDescriptorRatio } from '../../lib/fileDescriptorHealth.js';
import { healthMeterTone } from '../../lib/healthStyle.js';
import ProgressBar from '../ui/ProgressBar.jsx';

const EVENTS = ['system:health:changed'];
const isExhausted = sample =>
  sample?.reason === 'system-file-table-exhausted' || sample?.reason === 'process-file-limit-exhausted';
const textTone = (severity, sample) =>
  severity === 'critical' || isExhausted(sample)
    ? 'text-port-error'
    : severity === 'warning'
      ? 'text-port-warning'
      : 'text-port-text';
const isOperatorAccessError = err => err?.code === 'HOST_CONTROL_FORBIDDEN' || err?.status === 403;

function diagnosticsErrorMessage(err) {
  if (err?.code === 'REQUEST_TIMEOUT') return 'Loading open-file diagnostics timed out. Try again.';
  if (err?.code === 'SERVER_UNREACHABLE') return 'Could not reach the server to load open-file diagnostics. Check your connection and try again.';
  return 'Could not load open-file diagnostics. The server may be busy or restarting.';
}

function remediationGuidance(sample) {
  if (sample?.reason === 'system-file-table-exhausted') {
    return 'The host has reached its open-file limit. Review top processes below or restart busy services to free open files.';
  }
  if (sample?.reason === 'process-file-limit-exhausted') {
    return 'This app has reached its open-file limit. Review top processes below or restart busy services to free open files.';
  }
  if (sample?.severity === 'critical') {
    return 'Open-file usage is critical. Review top processes below or restart busy services before new connections or file operations fail.';
  }
  if (sample?.severity === 'warning') {
    return 'Open-file usage is elevated. Expand history below to review top processes or restart busy services if usage keeps climbing.';
  }
  return null;
}

export default function FileDescriptorPressurePanel({ sample }) {
  const [expanded, setExpanded] = useState(false);
  const { data, error, loading, refetch } = useSocketResource(
    ({ signal }) => getFileDescriptorPressureDetails({ signal }),
    { namespace: 'readiness', events: EVENTS, enabled: Boolean(sample && sample.status !== 'unsupported' && expanded) },
  );
  // Older servers omit the field rather than returning an invented zero.
  if (!sample) return null;
  const { thresholds, lastKnown } = sample;
  const usable = sample.status === 'ok';
  const guidance = remediationGuidance(sample);
  const criticalGuidance = sample.severity === 'critical' || isExhausted(sample);
  const recent = (data?.observations || []).slice(-12).reverse();
  const peak = (data?.observations || []).reduce((highest, item) =>
    item.status === 'ok' && (!highest || item.usagePercent > highest.usagePercent) ? item : highest, null);
  const census = data?.lastCensus;
  const operatorAccessDenied = error ? isOperatorAccessError(error) : false;
  return (
    <section id="file-descriptor-pressure" className="rounded-xl border border-port-border bg-port-card p-4">
      <h3 className="text-sm font-semibold text-port-text">Open files</h3>
      <div className={`mt-1 text-xl font-semibold ${textTone(sample.severity, sample)}`}>{fileDescriptorRatio(sample)}</div>
      <p className="text-xs text-port-text-muted">{fileDescriptorCountLabel(sample)}{usable && ' open files / system limit'}</p>
      {usable && <ProgressBar percent={Math.min(100, sample.usagePercent)} role="meter" label="Open files usage"
        tone={healthMeterTone(sample.usagePercent, thresholds.warn, thresholds.critical)} track="border" className="mt-2" />}
      <p className="mt-2 text-xs text-port-text-muted">
        {sample.status === 'unsupported'
          ? 'Open-file counters are unavailable on this platform.'
          : `Warn at ${thresholds.warn}% · Critical at ${thresholds.critical}% · ${sample.observedAt ? formatDateTime(sample.observedAt) : 'Awaiting first sample'}`}
      </p>
      {guidance && (
        <p role="status" className={`mt-2 rounded-lg border px-3 py-2 text-xs ${criticalGuidance ? 'border-port-error/30 bg-port-error/10 text-port-error' : 'border-port-warning/30 bg-port-warning/10 text-port-warning'}`}>
          {guidance}
        </p>
      )}
      {lastKnown && <p className="mt-1 text-xs text-port-text-muted">Last known: {fileDescriptorRatio(lastKnown)} ({fileDescriptorCountLabel(lastKnown)}) at {formatDateTime(lastKnown.observedAt)}.</p>}
      {sample.status !== 'unsupported' && (
        <details className="mt-3 border-t border-port-border pt-3" onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary className="cursor-pointer text-sm text-port-accent">Open-file history and top processes</summary>
          {expanded && (
            <div className="mt-3 space-y-3 text-sm">
              {loading && !data && <p className="text-port-text-muted">Loading open-file diagnostics…</p>}
              {error && (operatorAccessDenied ? (
                <p role="status" className="text-port-warning">Process open-file counts require operator access.</p>
              ) : (
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-port-warning/30 bg-port-warning/10 px-3 py-2 text-port-warning">
                  <span>{diagnosticsErrorMessage(error)}</span>
                  <button
                    type="button"
                    onClick={() => refetch()}
                    className="port-btn port-btn-secondary min-h-[36px] pointer-coarse:min-h-11 shrink-0 text-xs"
                  >
                    Try again
                  </button>
                </div>
              ))}
              {data && (
                <>
                  {data.persistenceAvailable === false && <p role="status" className="text-port-warning">Recent readings could not be saved to disk. Showing available observations.</p>}
                  <p className="text-xs text-port-text-muted">Peak in last 24 hours: {peak ? `${fileDescriptorRatio(peak)} at ${formatDateTime(peak.observedAt)}` : 'No measured samples'}.</p>
                  {recent.length > 0 && <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <caption className="sr-only">Recent open-file usage readings</caption>
                      <thead><tr className="text-port-text-muted"><th scope="col" className="pr-3">Observed</th><th scope="col" className="pr-3">Usage</th><th scope="col">Open files / limit</th></tr></thead>
                      <tbody>{recent.map(item => <tr key={item.observedAt} className="border-t border-port-border">
                        <td className="py-1 pr-3">{formatDateTime(item.observedAt)}</td><td className={`pr-3 ${textTone(item.severity, item)}`}>{fileDescriptorRatio(item)}</td><td>{fileDescriptorCountLabel(item)}</td>
                      </tr>)}</tbody>
                    </table>
                  </div>}
                  <h4 className="font-semibold text-port-text">Top processes by open files</h4>
                  <p className="text-xs text-port-text-muted">Best-effort counts sampled during elevated usage and skipped during critical load. Totals may overlap because processes can share open files.</p>
                  {census ? <>
                    <p className="text-xs text-port-text-muted">{formatDateTime(census.observedAt)} · {formatCount(census.scanned)} inspected · {formatCount(census.skipped)} skipped{census.partial ? ' · partial coverage' : ''}</p>
                    {census.rows.length ? <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <caption className="sr-only">Top processes by open files</caption>
                        <thead><tr className="text-port-text-muted"><th scope="col">Process</th><th scope="col" className="px-2">PID</th><th scope="col" className="text-right">Open files</th></tr></thead>
                        <tbody>{census.rows.map(row => <tr key={row.pid} className="border-t border-port-border">
                          <td className="py-1 break-all">{row.name}</td><td className="px-2">{row.pid}</td><td className="text-right tabular-nums">{formatCount(row.count)}</td>
                        </tr>)}</tbody>
                      </table>
                    </div> : <p className="text-port-text-muted">No process open-file counts available.</p>}
                  </> : <p className="text-port-text-muted">No recent process snapshot yet. PortOS captures top processes when open-file usage becomes elevated.</p>}
                </>
              )}
            </div>
          )}
        </details>
      )}
    </section>
  );
}
