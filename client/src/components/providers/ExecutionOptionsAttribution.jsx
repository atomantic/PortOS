import { EXECUTION_OPTION_DEFINITIONS } from '../../../../server/lib/executionOptions.js';

export default function ExecutionOptionsAttribution({ value, compact = false }) {
  if (compact) {
    const tier = value?.requested?.serviceTier;
    if (tier !== 'fast' && tier !== 'ultrafast') return null;
    const source = value.provenance?.serviceTier;
    const details = `Speed: requested ${tier}; effective ${value.effective?.serviceTier ?? 'unconfirmed'}.${source ? ` Source: ${source}.` : ''} ${EXECUTION_OPTION_DEFINITIONS.serviceTier.help}`;
    return <span className="px-2 py-0.5 text-xs rounded bg-amber-500/20 text-amber-400 shrink-0" title={details}>
      <span aria-hidden="true">{tier}</span><span className="sr-only">{details}</span>
    </span>;
  }
  if (!value?.requested || !Object.keys(value.requested).length) return null;
  return <span className="block text-xs text-port-text-muted" aria-label="Execution options used">
    {Object.entries(value.requested).map(([key, requested]) => <span className="block" key={key}>
      {EXECUTION_OPTION_DEFINITIONS[key]?.label || key}: requested {String(requested)}; effective {value.effective?.[key] ?? 'unconfirmed'}.
      {' '}{value.provenance?.[key] ? `Source: ${value.provenance[key]}. ` : ''}
      {EXECUTION_OPTION_DEFINITIONS[key]?.help}
    </span>)}
  </span>;
}
