/**
 * Sharing → Duplicates. Lists same-named-but-different-id Universes / Series
 * that cross-install sync produced, and lets the user MERGE (smart field-union
 * + cascade) or RENAME one to disambiguate. "Keep both" hides the group for the
 * session (the records are legitimately distinct).
 *
 * The merge flow itself lives in shared pieces so the Universes page can offer
 * the same resolution inline: `useRecordMerge` (orchestration), `MergeModal`
 * (conflict picker), and `DuplicateGroup` (per-group rows + rename).
 */

import { useEffect, useState, useCallback } from 'react';

import { Link } from '../../lib/router/index.js';
import { listUniverseDuplicates, listSeriesDuplicates } from '../../services/apiSyncReview.js';
import { useRecordMerge } from '../../hooks/useRecordMerge';
import LoadFailedState from '../ui/LoadFailedState';
import DuplicateGroup from './DuplicateGroup';
import MergeModal from './MergeModal';
import InlineStatus from '../ui/InlineStatus';

export default function DuplicatesTab() {
  const [loading, setLoading] = useState(true);
  const [universeGroups, setUniverseGroups] = useState(null);
  const [seriesGroups, setSeriesGroups] = useState(null);
  const [orphanCount, setOrphanCount] = useState(0);
  const [dismissed, setDismissed] = useState(() => new Set());

  const load = useCallback(async () => {
    setLoading(true);
    const [uni, ser] = await Promise.all([
      listUniverseDuplicates({ silent: true })
        .then((value) => ({ value: Array.isArray(value?.groups) ? value : null }))
        .catch(() => ({ value: null })),
      listSeriesDuplicates({ silent: true })
        .then((value) => ({ value: Array.isArray(value?.series) ? value : null }))
        .catch(() => ({ value: null })),
    ]);
    setUniverseGroups(uni.value?.groups ?? null);
    setSeriesGroups(ser.value?.series ?? null);
    setOrphanCount(ser.value?.orphanCount || 0);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const { merge, setMerge, openMerge, runPreview, executeMerge, runAIMerge, updateOverride } = useRecordMerge({ onMerged: load });

  const groupKey = (kind, normalizedName, scope = '') => `${kind}:${scope}:${normalizedName}`;

  if (loading) {
    return <InlineStatus as="div" iconSize={16} className="flex items-center gap-2 text-gray-400 text-sm py-8">Scanning for duplicates…</InlineStatus>;
  }

  const visibleUniverse = (universeGroups || []).filter((g) => !dismissed.has(groupKey('universe', g.normalizedName)));
  const visibleSeries = (seriesGroups || []).filter((g) => !dismissed.has(groupKey('series', g.normalizedName, g.universeId)));
  const nothing = visibleUniverse.length === 0 && visibleSeries.length === 0;
  const failed = universeGroups === null || seriesGroups === null;

  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-400">
        Cross-install sync can leave two records with the same name but different ids (e.g. both machines created
        “Clandestiny”). Merge folds one into the other (unioning canon, re-pointing children) or rename one to keep both.
      </p>

      {universeGroups === null && <LoadFailedState title="Could not load universe duplicates." hint="Retry to try again." onRetry={load} />}
      {seriesGroups === null && <LoadFailedState title="Could not load series duplicates." hint="Retry to try again." onRetry={load} />}
      {nothing && !failed && (
        <div className="text-sm text-gray-500 py-8 text-center border border-port-border rounded-lg">
          ✓ No duplicates found.
        </div>
      )}
      {orphanCount > 0 && (
        <p className="text-xs text-port-warning">
          {orphanCount} series {orphanCount === 1 ? 'has no universe, so it' : 'have no universe, so they'} cannot be merged. Choose the Linked Universe on the series page.{' '}
          <Link to="/pipeline" className="underline">Open the series</Link>
        </p>
      )}

      {visibleUniverse.map((g) => (
        <DuplicateGroup
          key={groupKey('universe', g.normalizedName)} kind="universe" label="Universe" group={g}
          onMerge={openMerge} onRenamed={load}
          onKeepBoth={() => setDismissed((s) => new Set(s).add(groupKey('universe', g.normalizedName)))}
        />
      ))}
      {visibleSeries.map((g) => (
        <DuplicateGroup
          key={groupKey('series', g.normalizedName, g.universeId)} kind="series"
          label={`Series in “${g.universeName || g.universeId}”`} group={g}
          onMerge={openMerge} onRenamed={load}
          onKeepBoth={() => setDismissed((s) => new Set(s).add(groupKey('series', g.normalizedName, g.universeId)))}
        />
      ))}

      {merge && (
        <MergeModal
          merge={merge} setMerge={setMerge} onExecute={executeMerge}
          onRepreview={(survivorId, loserId) => runPreview(merge.kind, survivorId, loserId, merge.records)}
          onAIMerge={runAIMerge} onUpdateOverride={updateOverride}
        />
      )}
    </div>
  );
}
