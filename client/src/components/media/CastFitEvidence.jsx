import { formatPercent } from '../../lib/formatters.js';

const METRICS = {
  'landmark-mean': 'Mean landmark distance',
  'landmark-rmse': 'Landmark RMS distance',
  'contour-mean-absolute': 'Mean absolute contour distance',
};
const NORMALIZERS = {
  'image-height': 'reference image height',
  'face-width': 'reference face width',
  'body-height': 'reference body height',
};
const percent = value => formatPercent(value * 100, { decimals: 2 });

export default function CastFitEvidence({ evidence }) {
  if (!evidence) return null;
  return <div className="mt-2 space-y-1 rounded border border-port-border p-2 text-xs" aria-label="Agent-reported fit evidence">
    <p className="font-medium text-port-text">Agent-reported fit evidence · {evidence.status}</p>
    <p>These measurements are reported by the modeling agent, not independently verified by the importer.</p>
    {evidence.method && <p className="whitespace-pre-wrap break-words">{evidence.method}</p>}
    {evidence.metrics?.length > 0 && <ul className="max-h-60 space-y-1 overflow-auto">
      {evidence.metrics.map((metric, index) => (
        <li key={index} className="rounded bg-port-bg/60 p-1.5 break-words">
          <p className="font-medium text-port-text">{metric.region} · {metric.split === 'holdout' ? 'Holdout' : 'Fit'} · {metric.sampleCount} samples</p>
          <p>{METRICS[metric.metric] || metric.metric}: {percent(metric.before)} → {percent(metric.after)} of {NORMALIZERS[metric.normalizer] || metric.normalizer}</p>
          <p className="text-[10px]">{metric.sourceMediaKey}</p>
        </li>
      ))}
    </ul>}
    {(evidence.reason || evidence.limitations) && <p className="whitespace-pre-wrap break-words text-port-warning">{evidence.reason || evidence.limitations}</p>}
  </div>;
}
