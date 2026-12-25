// Turns a track's lyrics into one POST memory item, then links to it. Used beside the lyrics field.
import { useEffect, useRef, useState } from 'react';
import { Brain, RefreshCw } from '../../icons';
import { Link, useLocation } from '../../../lib/router/index.js';
import { createMemoryItem, getMemoryItems, updateMemoryItem } from '../../../services/apiMeatspace.js';
import { useInstanceFeatures } from '../../../hooks/useInstanceFeatures.js';
import { plural } from '../../../lib/formatters.js';
import { memoryLineText } from '../../../../../server/lib/post/postMemoryText.js';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';
import { lyricMemoryLines } from './lyricMemoryLines.js';

const TITLE_CHARS = 200;
const sectionCount = (item) => plural(item.content.chunks.length, 'section');

export default function MemorizeLyrics({ trackId, title, lyrics }) {
  const { features } = useInstanceFeatures();
  if (!trackId || !lyrics.trim() || features?.find((feature) => feature.id === 'post')?.enabled !== true) return null;
  return <TrackMemoryItem key={trackId} trackId={trackId} title={title} lyrics={lyrics} />;
}

function TrackMemoryItem({ trackId, title, lyrics }) {
  const { pathname, search } = useLocation();
  const [item, setItem] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const statusRef = useRef(null);

  useEffect(() => {
    let current = true;
    getMemoryItems({ silent: true })
      .then((items) => { if (current) setItem(items.find((candidate) => candidate.trackId === trackId) || null); })
      // Not knowing is safe: creating returns the track's existing item.
      .catch(() => {})
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [trackId]);

  if (loading) return null;

  const lines = lyricMemoryLines(lyrics);
  const sung = lines.filter(Boolean);
  const changed = item && JSON.stringify(item.content.lines.map(memoryLineText)) !== JSON.stringify(sung);
  if (!item && sung.length < 2) {
    return (
      <p className="text-sm text-port-text-muted">
        Too few sung lines to practice yet.{' '}
        <Link to={`/post/launcher?${new URLSearchParams({ start: 'one', returnTo: `${pathname}${search}` })}`} className="py-3 text-port-accent hover:underline">
          Do a one-minute drill
        </Link>
      </p>
    );
  }

  const save = async (write, describe) => {
    setSaving(true);
    setError('');
    await write({ title: (title || 'Untitled song').slice(0, TITLE_CHARS), lines }, { silent: true }).then((saved) => {
      setItem(saved);
      setStatus(describe(saved));
      // The pressed button is about to be replaced; keep the keyboard's place.
      statusRef.current?.focus();
    }, (err) => setError(err.message || 'Could not save these lyrics.'));
    setSaving(false);
  };

  return (
    <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {item ? (
          <Link to={`/post/memory/${item.id}`} className="port-btn port-btn-secondary min-h-11 flex gap-1.5">
            <Brain size={14} aria-hidden="true" />
            Practice these lyrics
          </Link>
        ) : (
          <button type="button" disabled={saving} className="port-btn port-btn-secondary min-h-11 flex gap-1.5"
            onClick={() => save((data, options) => createMemoryItem({ ...data, type: 'song', trackId }, options), (saved) => `Added to ${WORKSPACES.brainTraining.label} in ${sectionCount(saved)}.`)}>
            <Brain size={14} aria-hidden="true" />
            {saving ? 'Adding...' : 'Memorize these lyrics'}
          </button>
        )}
        {changed && sung.length > 1 && (
          <button type="button" disabled={saving} className="port-btn port-btn-secondary min-h-11 flex gap-1.5"
            onClick={() => save((data, options) => updateMemoryItem(item.id, data, options), (saved) => `Updated in ${sectionCount(saved)}. Sections you did not change keep their progress.`)}>
            <RefreshCw size={14} aria-hidden="true" />
            {saving ? 'Updating...' : 'Update from track'}
          </button>
        )}
      </div>
      <p ref={statusRef} role="status" tabIndex={-1} className="text-xs outline-hidden text-port-text-muted">
        {changed ? `The lyrics changed since you added them to ${WORKSPACES.brainTraining.label}.` : status}
      </p>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
    </div>
  );
}
