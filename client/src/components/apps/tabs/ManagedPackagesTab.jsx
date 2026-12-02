import { useAppOperation } from '../../../hooks/useAppOperation';
import { formatDateTime } from '../../../utils/formatters';
import ListLoadError from '../../ui/ListLoadError';

export default function ManagedPackagesTab({ app, onRefresh }) {
  const { isOperating, steps, error, startUpdate } = useAppOperation({ appId: app.id });
  const pending = app.dependencyState?.filter(row => row.status !== 'matching');
  if (!pending) return <ListLoadError what="installed package status" onRetry={onRefresh} />;
  return (
    <section className="space-y-4">
      {pending.length ? (
        <>
          <h2 className="font-semibold">Installed packages are older than the lockfile</h2>
          <ul className="space-y-1">
            {pending.map(row => (
              <li key={row.path} className="break-all">
                <code>{row.path}</code> · {row.status} · {row.receiptAt ? `Receipt ${formatDateTime(row.receiptAt)}` : 'No install receipt'}
              </li>
            ))}
          </ul>
          <button type="button" disabled={isOperating} onClick={() => startUpdate(app.id, app.name, { installPackages: true })}
            className="rounded border border-port-border px-3 py-2 hover:border-port-accent disabled:opacity-50">
            Install packages
          </button>
        </>
      ) : <p>{app.dependencyState.length ? 'Installed packages match the lockfiles.' : 'No supported lockfile found.'}</p>}
      {steps.map(step => <p key={step.step} role="status">{step.message}</p>)}
      {error && <p role="alert" className="text-port-error">{error}</p>}
    </section>
  );
}
