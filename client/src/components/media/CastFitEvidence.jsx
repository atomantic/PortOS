import { formatPercent } from '../../lib/formatters.js';
import { CAST_QUALITY_GATES, castSurfaceSummary } from '../../../../server/lib/catalog/catalogMetaHumanQuality.js';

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

const OUTCOMES = {
  'reported-met': 'Reported measurements meet target',
  'not-met': 'Reported measurements exceed target',
  plateau: 'Stopped at a fitting plateau',
  unverifiable: 'Likeness target could not be verified',
  'resource-limit': 'Stopped at a resource limit',
  unverified: 'Likeness target unverified',
};

const TONES = { success: 'text-port-success', warning: 'text-port-warning', error: 'text-port-error' };
const GATE_STATUS = { failed: 'failed', 'not-evaluated': 'not evaluated' };

/** The measured face surface of a saved model in one sentence. */
export function CastSurfaceResult({ quality }) {
  const { tone, text } = castSurfaceSummary(quality);
  return <p className={`break-words text-xs ${TONES[tone]}`}>{text}</p>;
}

function QualityReport({ quality }) {
  const open = quality.gates.filter(gate => gate.status !== 'passed');
  return <div className="mt-2 space-y-1 rounded border border-port-border p-2 text-xs" aria-label="Quality checks">
    <CastSurfaceResult quality={quality} />
    {quality.startedFrom === 'clean-baseline' && <p>The agent reports that it restarted from the original model.</p>}
    {open.length > 0 && <details>
      <summary className="cursor-pointer">Not fully accepted: {open.map(gate => CAST_QUALITY_GATES[gate.id] || gate.id).join(', ')}</summary>
      <ul className="mt-1 space-y-1">
        {open.map(gate => <li key={gate.id} className="break-words">
          <span className="font-medium text-port-text">{CAST_QUALITY_GATES[gate.id] || gate.id}</span> {GATE_STATUS[gate.status] || gate.status} ({gate.source === 'portos-measured' ? 'measured by PortOS' : 'reported by the agent'}){gate.reason && <>: {gate.reason}</>}
        </li>)}
      </ul>
    </details>}
  </div>;
}

export default function CastFitEvidence({ evidence, likeness, quality }) {
  if (!evidence && !likeness && !quality) return null;
  return <>
    {quality && <QualityReport quality={quality} />}
    {(evidence || likeness) && <AgentFitEvidence evidence={evidence} likeness={likeness} />}
  </>;
}

function AgentFitEvidence({ evidence, likeness }) {
  return <div className="mt-2 space-y-1 rounded border border-port-border p-2 text-xs" aria-label="Agent-reported fit evidence">
    {likeness && <div className="space-y-1">
      <p className="font-medium text-port-text">Likeness target · {likeness.target.label}</p>
      <p>Landmarks ≤ {percent(likeness.target.landmarkTolerance)} · Contours ≤ {percent(likeness.target.contourTolerance)} · Holdout regression ≤ {percent(likeness.target.holdoutRegressionTolerance)}</p>
      <p className="font-medium">{OUTCOMES[likeness.status] || likeness.status}{likeness.iteration && <> · {likeness.iteration.iterationCount} iterations</>}</p>
      <p className="whitespace-pre-wrap break-words">{likeness.reason}</p>
      {likeness.iteration && likeness.iteration.reason !== likeness.reason && <p className="whitespace-pre-wrap break-words">{likeness.iteration.reason}</p>}
    </div>}
    {evidence && <p className="font-medium text-port-text">Agent-reported fit evidence · {evidence.status}</p>}
    <p>These measurements are reported by the modeling agent, not independently verified by the importer.</p>
    {evidence?.method && <p className="whitespace-pre-wrap break-words">{evidence?.method}</p>}
    {evidence?.metrics?.length > 0 && <ul className="max-h-60 space-y-1 overflow-auto">
      {evidence.metrics.map((metric, index) => (
        <li key={index} className="rounded bg-port-bg/60 p-1.5 break-words">
          <p className="font-medium text-port-text">{metric.region} · {metric.split === 'holdout' ? 'Holdout' : 'Fit'} · {metric.sampleCount} samples</p>
          <p>{METRICS[metric.metric] || metric.metric}: {percent(metric.before)} → {percent(metric.after)} of {NORMALIZERS[metric.normalizer] || metric.normalizer}</p>
          <p className="text-[10px]">{metric.sourceMediaKey}</p>
        </li>
      ))}
    </ul>}
    {(evidence?.reason || evidence?.limitations) && <p className="whitespace-pre-wrap break-words text-port-warning">{evidence.reason || evidence.limitations}</p>}
  </div>;
}
