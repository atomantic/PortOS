/**
 * SyncView — generic deep-linkable route wrapper for SyncDetailDrawer.
 *
 * Used by the universe + pipeline-series sync routes:
 *   /universes/:universeId/sync       → kind='universe', param='universeId'
 *   /pipeline/series/:seriesId/sync   → kind='series', param='seriesId'
 * (The /media/collections/:id/sync route uses MediaCollectionSyncView.)
 *
 * Props:
 *   kind      — record kind passed straight to SyncDetailDrawer
 *   param     — the URL param name containing the record id (e.g. 'universeId')
 *   backPath  — absolute path to navigate to when the drawer is closed
 */

import { useParams, useNavigate, Link } from '../lib/router/index.js';
import { useState } from 'react';
import SyncDetailDrawer from '../components/sync/SyncDetailDrawer';

export default function SyncView({ kind, param, backPath }) {
  const params = useParams();
  const navigate = useNavigate();
  const [notFound, setNotFound] = useState(false);

  // The router already URL-decodes useParams values; don't decode again
  // (double-decode throws on malformed `%` or mangles ids containing `%25`).
  const recordId = params[param] ?? '';

  if (notFound) {
    const label = kind === 'universe' ? 'universe' : 'series';
    return (
      <div className="mx-auto max-w-4xl py-16 text-center">
        <p className="text-sm text-gray-400">This {label} no longer exists.</p>
        <Link to={backPath} className="mt-3 inline-flex items-center gap-1.5 text-sm text-port-accent hover:underline">← Back</Link>
      </div>
    );
  }

  return (
    <SyncDetailDrawer
      kind={kind}
      recordId={recordId}
      onClose={() => navigate(backPath)}
      onRecordNotFound={() => setNotFound(true)}
    />
  );
}
