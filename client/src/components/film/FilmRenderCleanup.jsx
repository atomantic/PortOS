// Review and retire superseded derivative MP4s without deleting a Film or its cut.
import { useState } from 'react';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { earlierFilmRenderStorage, retireEarlierFilmRenders } from '../../services/apiImageVideo.js';
import { formatBytes, plural } from '../../lib/formatters.js';
import ListLoadError from '../ui/ListLoadError.jsx';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import toast from '../ui/Toast';

const EXPORT_EVENTS = ['media:history:changed', 'writers-room:film-cuts', 'media-publish:changed'];

export default function FilmRenderCleanup({ projectId, title = 'Review earlier Film renders' }) {
  const [open, setOpen] = useState(false);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="text-xs space-y-1">
    <summary className="cursor-pointer text-port-accent">{title}</summary>
    {open && <EarlierFilmRenderInventory projectId={projectId} />}
  </details>;
}

function EarlierFilmRenderInventory({ projectId }) {
  const { data, error, loading, refetch } = useSocketResource(
    ({ signal }) => earlierFilmRenderStorage(projectId, { signal, silent: true }),
    { events: EXPORT_EVENTS, resourceKey: projectId, coalesceMs: 150 },
  );
  const [saving, setSaving] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const removable = (data?.rows || []).filter(row => !row.reason);
  const clean = async () => {
    if (!confirmation || data.preview !== confirmation.preview || loading || saving) return;
    setSaving(true);
    try {
      await retireEarlierFilmRenders(projectId, confirmation.preview);
      toast.success('Earlier renders moved to Trash');
    } catch { /* request reports the conflict */ }
    finally { setSaving(false); setConfirmation(null); refetch(); }
  };
  if (error) return <ListLoadError what="earlier Film renders" error={error} onRetry={refetch} retrying={loading} />;
  if (!data) return <p role="status">Checking earlier Film renders…</p>;
  return <div className="space-y-2 text-port-text-muted">
    <p>Keep the latest verified render of each native format, source media, saved Film cuts and receipts.</p>
    {(data.rows || []).map(row => <p key={row.id} className="break-all">{row.filename} · {formatBytes(row.bytes)} · {row.reason || 'Can move to Trash'}</p>)}
    {!removable.length && <p>No superseded renders ready to retire.</p>}
    {confirmation && data.preview !== confirmation.preview && <p role="status">The export list changed. Review it again.</p>}
    {removable.length > 0 && (confirmation && data.preview === confirmation.preview
      ? <ConfirmButtonPair prompt={`Move ${plural(confirmation.count, 'earlier MP4')} to Trash?`} ariaLabel="Confirm earlier Film render cleanup" confirmText="Move to Trash"
        confirmDisabled={saving || loading} onConfirm={clean} onCancel={() => setConfirmation(null)} className="flex-wrap" />
      : <button type="button" className="port-btn port-btn-secondary" disabled={loading || saving} onClick={() => setConfirmation({ preview: data.preview, count: removable.length })}>
        Review cleanup · {formatBytes(removable.reduce((sum, row) => sum + row.bytes, 0))}
      </button>)}
  </div>;
}

