import ProgressBar from '../../ui/ProgressBar.jsx';


/**
 * Which launch tuning won, per model.
 *
 * Only rendered for models measured under two or more tunings — one reading is
 * not a comparison, and presenting it as "the best tuning" would dress a single
 * measurement up as a conclusion. The server enforces the same rule.
 */
export default function TuningComparison({ rows, runtimeLabelFor }) {
  if (!rows?.length) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold text-white">Tuning comparison</h3>
      <details className="text-[11px]">
        <summary className="cursor-pointer text-gray-400">How tunings are compared</summary>
        <p className="text-gray-400 pt-1">
          Throughput of each launch configuration, relative to the best one measured for that model.
          The comparison uses exact tokens/s when every variant reports tokenizer counts; otherwise it
          uses chars/s so estimates and missing usage do not decide the winner.
        </p>
      </details>
      {rows.map((row) => (
        <div key={`${row.backend}:${row.modelId}`} className="bg-port-card border border-port-border rounded-lg p-3 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-white font-mono break-all">{row.modelId}</span>
            <span className="text-[11px] text-gray-400">{runtimeLabelFor(row.backend)}</span>
          </div>
          {row.variants.map((variant, index) => (
            <div key={`${row.backend}:${row.modelId}@${variant.label}`} className="grid grid-cols-[1fr_auto] gap-2 items-center text-[11px]">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className={index === 0 ? 'text-emerald-400 font-medium' : 'text-gray-200'}>{variant.label}</span>
                  {index === 0 && <span className="text-[10px] uppercase tracking-wide text-emerald-400">best</span>}
                </div>
                <ProgressBar
                  percent={Math.round(variant.deltaPercent ?? 0)}
                  label={`${variant.label} throughput gain`}
                  role="meter"
                  valueText={`${Math.round(variant.deltaPercent ?? 0)}%`}
                  tone={index === 0 ? 'success' : 'accent'}
                  track="border"
                  size="md"
                  className="mt-1 max-w-[260px]"
                />
              </div>
              <div className="text-right shrink-0 tabular-nums">
                <div className="text-sm font-semibold text-white">{variant.deltaPercent}%</div>
                <div className="text-[10px] text-gray-400">
                  {Number.isFinite(variant.rate)
                    ? `${variant.rate} ${row.metricLabel || (row.metric === 'tokensPerSecond' ? 'tokens/s' : 'chars/s')}`
                    : <span className="italic">not measured</span>}
                </div>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
