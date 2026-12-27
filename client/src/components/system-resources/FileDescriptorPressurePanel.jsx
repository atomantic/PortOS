/** Local file-table telemetry and bounded count-only diagnostic history. */
import { useState } from 'react';
import { getFileDescriptorPressureDetails } from '../../services/apiSystem.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { formatCount, formatDateTime } from '../../lib/formatters.js';
import { fileDescriptorCountLabel, fileDescriptorRatio } from '../../lib/fileDescriptorHealth.js';
import { healthMeterTone } from '../../lib/healthStyle.js';
import ProgressBar from '../ui/ProgressBar.jsx';

const EVENTS = ['system:health:changed'];
const textTone = severity => severity === 'critical' ? 'text-port-error' : severity === 'warning' ? 'text-port-warning' : 'text-port-text';

export default function FileDescriptorPressurePanel({ sample }) {
  const [expanded, setExpanded] = useState(false);
  const { data, error, loading } = useSocketResource(
    ({ signal }) => getFileDescriptorPressureDetails({ signal }),
    { namespace: 'readiness', events: EVENTS, enabled: Boolean(sample && sample.status !== 'unsupported' && expanded) },
  );
  // Older servers omit the field rather than returning an invented zero.
  if (!sample) return null;
  const { thresholds, lastKnown } = sample;
  const usable = sample.status === 'ok';
  const recent = (data?.observations || []).slice(-12).reverse();
  const peak = (data?.observations || []).reduce((highest, item) =>
    item.status === 'ok' && (!highest || item.usagePercent > highest.usagePercent) ? item : highest, null);
  const census = data?.lastCensus;
  return (
    <section id="file-descriptor-pressure" className="rounded-xl border border-port-border bg-port-card p-4">
      <h3 className="text-sm font-semibold text-port-text">Host file table</h3>
      <div className={`mt-1 text-xl font-semibold ${textTone(sample.severity)}`}>{fileDescriptorRatio(sample)}</div>
      <p className="text-xs text-port-text-muted">{fileDescriptorCountLabel(sample)}{usable && ' allocated file handles / system limit'}</p>
      {usable && <ProgressBar percent={Math.min(100, sample.usagePercent)} role="meter" label="Host file table pressure"
        tone={healthMeterTone(sample.usagePercent, thresholds.warn, thresholds.critical)} track="border" className="mt-2" />}
      <p className="mt-2 text-xs text-port-text-muted">
        {sample.status === 'unsupported'
          ? 'Native file-table counters are unavailable on this platform.'
          : `Warn at ${thresholds.warn}% · Critical at ${thresholds.critical}% · ${sample.observedAt ? formatDateTime(sample.observedAt) : 'Awaiting first sample'}`}
      </p>
      {lastKnown && <p className="mt-1 text-xs text-port-text-muted">Last known: {fileDescriptorRatio(lastKnown)} ({fileDescriptorCountLabel(lastKnown)}) at {formatDateTime(lastKnown.observedAt)}.</p>}
      {sample.status !== 'unsupported' && (
        <details className="mt-3 border-t border-port-border pt-3" onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary className="cursor-pointer text-sm text-port-accent">Descriptor pressure history and process counts</summary>
          {expanded && (
            <div className="mt-3 space-y-3 text-sm">
              {loading && !data && <p className="text-port-text-muted">Loading local diagnostics…</p>}
              {error && <p role="status" className="text-port-warning">Local diagnostics unavailable. Process counts require operator access.</p>}
              {data && (
                <>
                  {data.persistenceAvailable === false && <p role="status" className="text-port-warning">Recent readings could not be saved to disk. Showing available observations.</p>}
                  <p className="text-xs text-port-text-muted">Peak in retained 24-hour history: {peak ? `${fileDescriptorRatio(peak)} at ${formatDateTime(peak.observedAt)}` : 'No measured samples'}.</p>
                  {recent.length > 0 && <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <caption className="sr-only">Recent host file table pressure observations</caption>
                      <thead><tr className="text-port-text-muted"><th scope="col" className="pr-3">Observed</th><th scope="col" className="pr-3">Pressure</th><th scope="col">File handles / limit</th></tr></thead>
                      <tbody>{recent.map(item => <tr key={item.observedAt} className="border-t border-port-border">
                        <td className="py-1 pr-3">{formatDateTime(item.observedAt)}</td><td className={`pr-3 ${textTone(item.severity)}`}>{fileDescriptorRatio(item)}</td><td>{fileDescriptorCountLabel(item)}</td>
                      </tr>)}</tbody>
                    </table>
                  </div>}
                  <h4 className="font-semibold text-port-text">Last process descriptor census</h4>
                  <p className="text-xs text-port-text-muted">Best-effort counts only. Sampled at elevated use, never during critical pressure. Counts may overlap because processes share file handles.</p>
                  {census ? <>
                    <p className="text-xs text-port-text-muted">{formatDateTime(census.observedAt)} · {formatCount(census.scanned)} inspected · {formatCount(census.skipped)} skipped{census.partial ? ' · partial coverage' : ''}</p>
                    {census.rows.length ? <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <caption className="sr-only">Last process descriptor census</caption>
                        <thead><tr className="text-port-text-muted"><th scope="col">Process</th><th scope="col" className="px-2">PID</th><th scope="col" className="text-right">Descriptors</th></tr></thead>
                        <tbody>{census.rows.map(row => <tr key={row.pid} className="border-t border-port-border">
                          <td className="py-1 break-all">{row.name}</td><td className="px-2">{row.pid}</td><td className="text-right tabular-nums">{formatCount(row.count)}</td>
                        </tr>)}</tbody>
                      </table>
                    </div> : <p className="text-port-text-muted">No readable process counts.</p>}
                  </> : <p className="text-port-text-muted">No recent readable elevated-pressure census.</p>}
                </>
              )}
            </div>
          )}
        </details>
      )}
    </section>
  );
}
