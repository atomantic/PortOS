import { useCallback, useEffect, useState } from 'react';
import { formatCount, formatPercent, plural } from '../../lib/formatters';
import { getKeepRates } from '../../services/apiProductionRules';
import Banner from '../ui/Banner';
import InlineStatus from '../ui/InlineStatus';

function RateTable({ caption, rows, minimum, missing }) {
  return (
    <div className="min-w-0 rounded-lg border border-port-border bg-port-card p-3">
      <table className="w-full table-fixed text-sm">
        <caption className="pb-2 text-left font-semibold text-white">{caption}</caption>
        <thead className="text-xs text-port-text-muted">
          <tr>
            <th scope="col" className="w-[45%] py-1 pr-2 text-left font-normal">Model</th>
            <th scope="col" className="py-1 pr-2 text-right font-normal">Takes</th>
            <th scope="col" className="py-1 pr-2 text-right font-normal">Kept</th>
            <th scope="col" className="py-1 text-right font-normal">Rate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ model, takes, kept }) => (
            <tr key={model} className="border-t border-port-border/60">
              <th scope="row" className="break-words py-1.5 pr-2 text-left font-normal">{model}</th>
              <td className="py-1.5 pr-2 text-right tabular-nums">{formatCount(takes)}</td>
              <td className="py-1.5 pr-2 text-right tabular-nums">{formatCount(kept)}</td>
              <td className="py-1.5 text-right tabular-nums">
                {takes < minimum ? <span className="whitespace-nowrap text-port-text-muted">too few</span> : formatPercent((kept / takes) * 100, { decimals: 0 })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="text-sm text-port-text-muted">No takes with a recorded model yet.</p>}
      {missing > 0 && <p className="pt-2 text-xs text-port-text-muted">{plural(missing, 'more take')} with no recorded model.</p>}
    </div>
  );
}

/** How many of each model's stills and clips ended up in a shot. */
export default function KeepRates() {
  const [rates, setRates] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => {
    setError(null);
    getKeepRates({ silent: true }).then(setRates).catch((err) => setError(err.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <section aria-labelledby="keep-rates" className="space-y-3">
      <div>
        <h2 id="keep-rates" className="text-lg font-semibold text-white">Keep rates</h2>
        <p className="mt-1 text-sm text-port-text-muted">
          How many takes from each model you use in a shot, over the last {rates?.days ?? 90} days of Music Video and Film.
        </p>
      </div>
      {error && <Banner tone="error" size="sm" role="alert" actions={<button type="button" className="port-btn port-btn-secondary" onClick={load}>Retry</button>}>{error}</Banner>}
      {!rates && !error && <InlineStatus label="Counting takes" />}
      {rates && (
        <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2">
          <RateTable caption="Stills" rows={rates.stills} minimum={rates.minimum} missing={rates.noModel.stills} />
          <RateTable caption="Clips" rows={rates.clips} minimum={rates.minimum} missing={rates.noModel.clips} />
        </div>
      )}
    </section>
  );
}
