import { useVivixCatalog } from '../../hooks/useVivixCatalog.js';
import { formatCount } from '../../lib/formatters';
import { Link } from '../../lib/router/index.js';

const LEDGER_LABELS = Object.freeze({ A: 'A credits (avatar)', W: 'W credits (W1.2 video)' });

/**
 * The Vivix key's credit balances and enabled models, with Refresh. A model PortOS
 * cannot use yet (Streaming World sessions) is listed so the account's reach is visible.
 */
export default function VivixCatalogStatus({ className = '' }) {
  const { catalog, refresh, refreshing } = useVivixCatalog();
  const balances = catalog?.balances || [];
  const live = catalog && !catalog.bundled;
  const missingKey = catalog?.keyConfigured === false;
  return (
    <div className={`text-[11px] text-gray-500 leading-snug space-y-1 ${className}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {balances.map((row) => (
          <span key={row.scope} className={row.available != null && row.available <= 0 ? 'text-port-warning' : 'text-gray-300'}>
            {`${LEDGER_LABELS[row.scope] || row.scope}: ${formatCount(row.available, { maximumFractionDigits: 1 })}`}
          </span>
        ))}
        <button
          type="button"
          onClick={refresh}
          disabled={refreshing}
          className="px-2.5 py-1.5 min-h-[44px] pointer-fine:sm:min-h-0 text-xs rounded-lg border border-port-border text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          {refreshing ? 'Refreshing…' : 'Refresh models'}
        </button>
      </div>
      {missingKey ? (
        <p role="status" className="text-port-warning">
          No Vivix API key is configured.{' '}
          <Link to="/settings/credentials" className="underline text-port-accent">Open Settings → Credentials</Link>
        </p>
      ) : (
        catalog?.error && <p role="status" className="text-port-warning">{catalog.error}</p>
      )}
      {live && catalog.models?.length > 0 && (
        <p>{`Enabled for this key: ${[...new Set(catalog.models.map((m) => (m.tag ? `${m.name}:${m.tag}` : m.name)))].join(', ')}`}</p>
      )}
      {live && catalog.unsupported?.length > 0 && (
        <ul className="space-y-0.5">
          {catalog.unsupported.map((row) => <li key={row.id}><span className="text-gray-300">{row.id}</span>{` · ${row.reason}`}</li>)}
        </ul>
      )}
    </div>
  );
}
