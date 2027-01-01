import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, Trash2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { formatBytes, formatCount } from '../../lib/formatters';
import { pluralize } from '../../lib/textUtils';
import { getRetiredFeatureData, removeRetiredFeatureData } from '../../services/apiSystem.js';
import toast from '../ui/Toast';

// Leftover data of features PortOS removed. An upgrade never deletes it; the user does, here.
// Renders nothing once every retired feature's data is gone.

const countLabel = (count, noun) => pluralize(count, noun).replace(/^\d+/, formatCount(count));

function holdingsSummary({ dirs, tables }) {
  const parts = dirs.map((dir) => `${dir.path}: ${formatBytes(dir.size)}${dir.fileCount == null ? '' : `, ${countLabel(dir.fileCount, 'file')}`}`);
  if (tables.length) {
    const rows = tables.reduce((sum, table) => sum + table.rows, 0);
    parts.push(`${countLabel(tables.length, 'database table')}, ${countLabel(rows, 'row')}`);
  }
  return parts.join(' · ');
}

export default function RetiredFeatureDataSection({ onRemoved }) {
  const [features, setFeatures] = useState(null);
  const [error, setError] = useState(false);
  const [confirming, setConfirming] = useState(null);
  const requestRef = useRef(0);

  const load = useCallback(() => {
    const token = ++requestRef.current;
    setError(false);
    return getRetiredFeatureData({ silent: true }).then((data) => {
      if (token !== requestRef.current) return;
      setFeatures(Array.isArray(data?.features) ? data.features : []);
    }, () => {
      if (token === requestRef.current) setError(true);
    });
  }, []);

  useEffect(() => {
    load();
    return () => { requestRef.current++; };
  }, [load]);

  const [remove, removing] = useAsyncAction(async (feature) => {
    const result = await removeRetiredFeatureData(feature.id, { silent: true });
    setConfirming(null);
    setFeatures((prev) => prev?.map((entry) => (entry.id === feature.id ? { ...entry, dirs: [], tables: [], present: false } : entry)) ?? prev);
    toast.success(`Deleted the retired ${feature.label} data`);
    onRemoved?.();
    return result;
  }, { errorMessage: 'Could not delete the retired data' });

  if (error) {
    return (
      <div className="bg-port-card border border-port-border rounded-xl p-4">
        <p role="alert" className="text-xs text-port-error">
          Could not check for retired feature data.{' '}
          <button type="button" onClick={load} className="underline">Retry</button>
        </p>
      </div>
    );
  }

  const present = (features ?? []).filter((feature) => feature.present);
  if (!present.length) return null;

  return (
    <section aria-labelledby="retired-feature-data-heading" className="bg-port-card border border-port-border rounded-xl p-4 space-y-3">
      <div>
        <div className="flex items-center gap-2">
          <Archive size={14} className="text-gray-500" />
          <h2 id="retired-feature-data-heading" className="text-gray-400 uppercase tracking-wider text-[11px] font-medium">Retired feature data</h2>
        </div>
        <p className="mt-1 text-gray-500 text-xs">
          These features were removed from PortOS. Updating kept their data so you can decide what to do with it. To keep using a feature, stay on the last release that has it.
        </p>
      </div>
      <ul className="space-y-2">
        {present.map((feature) => (
          <li key={feature.id} className="border border-port-border rounded-lg p-3 space-y-2">
            <div className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm text-white">{feature.label} <span className="text-xs text-gray-500">removed in {feature.retiredIn}</span></div>
                <p className="text-xs text-gray-500">{feature.description}</p>
                <p className="text-xs text-gray-400 break-words">{holdingsSummary(feature)}</p>
              </div>
              {confirming !== feature.id && (
                <button
                  type="button"
                  onClick={() => setConfirming(feature.id)}
                  disabled={removing}
                  aria-label={`Delete ${feature.label} data`}
                  className="border border-port-error/40 text-port-error hover:bg-port-error/10 disabled:opacity-40 px-3 py-1.5 rounded text-xs font-medium flex items-center gap-1.5 min-h-[44px] pointer-fine:sm:min-h-0"
                >
                  <Trash2 size={12} />
                  Delete
                </button>
              )}
            </div>
            {confirming === feature.id && (
              <InlineConfirmRow
                question={`Delete all retired ${feature.label} data? This permanently removes it and cannot be undone.`}
                confirmText={removing ? 'Deleting…' : 'Delete'}
                confirmDisabled={removing}
                cancelDisabled={removing}
                confirmTitle={`Confirm deleting ${feature.label} data`}
                cancelTitle="Keep the data"
                onConfirm={() => remove(feature)}
                onCancel={() => setConfirming(null)}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
