import { useCallback, useRef, useState } from 'react';
import { Calendar, MessageCircle, Pencil, Trash2, UserRound, Users } from '../icons';
import {
  createTribeTouchpoint,
  deleteTribeTouchpoint,
  getTribeTouchpoints,
  updateTribeTouchpoint,
} from '../../services/apiTribe.js';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { localDateKey } from '../../lib/formatters.js';
import TouchpointForm, { touchpointInstant } from './TouchpointForm';
import { isGoogleActivitySource } from '../../lib/aiPrivate';

const FIRST_PAGE = 8;
const PAGE_STEP = 20;

// Icon + label per touchpoint source so an auto-logged calendar/message
// touchpoint is visually distinct from a hand-logged one (#2033).
const SOURCE_BADGES = {
  calendar: { Icon: Calendar, label: 'Calendar' },
  message: { Icon: MessageCircle, label: 'Message' },
  imessage: { Icon: MessageCircle, label: 'iMessage' },
  signal: { Icon: MessageCircle, label: 'Signal' },
  slack: { Icon: MessageCircle, label: 'Slack' },
  telegram: { Icon: MessageCircle, label: 'Telegram' },
  whatsapp: { Icon: MessageCircle, label: 'WhatsApp' },
  import: { Icon: Users, label: 'Import' },
  user: { Icon: UserRound, label: 'Manual' },
};

function TouchpointSource({ source }) {
  const badge = SOURCE_BADGES[source] || SOURCE_BADGES.user;
  const { Icon, label } = badge;
  return (
    <span className="inline-flex items-center gap-1" title={`Source: ${label}`}>
      <Icon size={12} aria-hidden="true" />
      {label}
    </span>
  );
}

// The day last contact was computed from; rows without one show this browser's day.
const dayOf = (touchpoint) => touchpoint.metadata?.contactDay
  || (touchpoint.happenedAt ? localDateKey(new Date(touchpoint.happenedAt)) : '');
// The server's page order.
const newestFirst = (a, b) => String(b.happenedAt).localeCompare(String(a.happenedAt)) || String(b.id).localeCompare(String(a.id));
const ICON_BUTTON = 'inline-flex min-h-8 min-w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center justify-center rounded text-port-text-muted';

function TouchpointRow({ touchpoint, mode, saving, onMode, onSave, onDelete }) {
  const day = dayOf(touchpoint);
  const aiPrivate = isGoogleActivitySource(touchpoint.source) || undefined;
  return (
    <div className="rounded border border-port-border bg-port-bg p-3">
      <div className="flex items-center justify-between gap-3 text-xs text-port-text-muted">
        <span>{day}</span>
        <div className="flex items-center gap-1">
          <TouchpointSource source={touchpoint.source} />
          <button type="button" className={`${ICON_BUTTON} hover:text-port-text`} aria-label={`Edit touchpoint from ${day}`} title="Edit" onClick={() => onMode('edit')}>
            <Pencil size={13} aria-hidden="true" />
          </button>
          <button type="button" className={`${ICON_BUTTON} hover:text-port-error`} aria-label={`Delete touchpoint from ${day}`} title="Delete" onClick={() => onMode('delete')}>
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
      {mode === 'edit' ? (
        <div data-ai-private={aiPrivate} className="mt-2">
          <TouchpointForm initialNote={touchpoint.summary} initialDate={day} submitLabel="Save" saving={saving} onSubmit={onSave} onCancel={() => onMode(null)} />
        </div>
      ) : (
        <p data-ai-private={aiPrivate} className="mt-1 text-sm text-port-text break-words">{touchpoint.summary || touchpoint.channel || 'Touchpoint'}</p>
      )}
      {mode === 'delete' && (
        <InlineConfirmRow
          className="mt-2"
          question="Delete this touchpoint?"
          aria-label={`Delete touchpoint from ${day}?`}
          autoFocus
          dismissOnEscape
          confirmDisabled={saving}
          onConfirm={onDelete}
          onCancel={() => onMode(null)}
        />
      )}
    </div>
  );
}

export default function TouchpointsPanel({ personId, onPersonChanged }) {
  const fetchTouchpoints = useCallback(async ({ cursor, signal }) => {
    const result = await getTribeTouchpoints(personId, { limit: cursor ? PAGE_STEP : FIRST_PAGE, before: cursor }, { silent: true, signal });
    return { items: result?.touchpoints || [], nextCursor: result?.nextCursor ?? null };
  }, [personId]);
  const { items, loaded, loading, error, hasMore, loadMore, setItems, removeItem, syncFirst } = usePagedCollection(
    fetchTouchpoints, { enabled: !!personId, compare: newestFirst },
  );
  // A re-read drops a deleted row at once, and the server announces a delete before
  // it answers it: hold re-reads from the request until the row has collapsed.
  const exiting = useRef(new Set());
  const held = useRef(false);
  const sync = () => {
    if (exiting.current.size) held.current = true;
    else syncFirst();
  };
  const release = (id) => {
    exiting.current.delete(id);
    if (!held.current || exiting.current.size) return;
    held.current = false;
    syncFirst();
  };
  // Background syncs and "Log touch" write touchpoints; payloads without a personId touch many people.
  useSocketEvent('tribe:changed', (payload) => {
    if (personId && (!payload?.personId || payload.personId === personId)) sync();
  }, { reconcile: personId ? sync : undefined });
  const [active, setActive] = useState(null); // { id, mode: 'edit' | 'delete' }
  // A set: a second delete can be confirmed while the first row is still collapsing.
  const [removing, setRemoving] = useState(() => new Set());
  const [saving, setSaving] = useState(false);

  const write = useSingleFlight(async (request, failure) => {
    setSaving(true);
    const result = await request().catch((err) => { toast.error(err.message || failure); return null; });
    setSaving(false);
    if (result?.person) onPersonChanged?.(result.person);
    return result;
  });

  if (!personId) return null;

  const log = async ({ note, date }) => {
    const result = await write(() => createTribeTouchpoint(personId, {
      ...touchpointInstant(date), summary: note, source: 'user',
    }, { silent: true }), 'Failed to log touchpoint');
    if (!result) return false;
    const { person: _person, ...created } = result;
    setItems((current) => [created, ...current.filter((item) => item.id !== created.id)]);
    return true;
  };

  const save = async (touchpoint, { note, date }) => {
    // Send only what changed: an unchanged day keeps the stored instant, and an
    // unchanged synced summary is never re-validated against the note cap.
    const data = {};
    if (note !== (touchpoint.summary || '').trim()) data.summary = note;
    if (date !== dayOf(touchpoint)) Object.assign(data, touchpointInstant(date, touchpoint.happenedAt));
    if (!Object.keys(data).length) {
      setActive(null);
      return true;
    }
    const result = await write(() => updateTribeTouchpoint(personId, touchpoint.id, data, { silent: true }), 'Failed to save touchpoint');
    if (!result) return false;
    setItems((current) => current.map((item) => (item.id === touchpoint.id ? result.touchpoint : item)));
    setActive(null);
    return true;
  };

  const remove = async (touchpoint) => {
    exiting.current.add(touchpoint.id);
    const result = await write(() => deleteTribeTouchpoint(personId, touchpoint.id, { silent: true }), 'Failed to delete touchpoint');
    if (!result) {
      release(touchpoint.id);
      return;
    }
    setActive(null);
    setRemoving((current) => new Set(current).add(touchpoint.id));
  };

  const touchpoints = [...items].sort(newestFirst);

  return (
    <section className="mt-4 border border-port-border bg-port-card rounded p-4">
      <h2 className="text-sm font-semibold text-port-text">Touchpoints</h2>
      <div className="mt-3">
        <TouchpointForm submitLabel="Log touchpoint" saving={saving} onSubmit={log} />
      </div>
      <div className="mt-3">
        {!loaded && error && <ListLoadError what="touchpoints" error={error} onRetry={loadMore} className="mb-2" />}
        {touchpoints.map((touchpoint) => (
          <CollapsibleListItem
            key={touchpoint.id}
            removing={removing.has(touchpoint.id)}
            onExited={() => {
              removeItem(touchpoint.id);
              setRemoving((current) => new Set([...current].filter((id) => id !== touchpoint.id)));
              release(touchpoint.id);
            }}
          >
            <TouchpointRow
              touchpoint={touchpoint}
              mode={active?.id === touchpoint.id ? active.mode : null}
              saving={saving}
              onMode={(mode) => setActive(mode ? { id: touchpoint.id, mode } : null)}
              onSave={(values) => save(touchpoint, values)}
              onDelete={() => remove(touchpoint)}
            />
          </CollapsibleListItem>
        ))}
        {!touchpoints.length && loaded && !hasMore && !error && <p className="text-sm text-port-text-muted">No touchpoints logged yet.</p>}
        {loaded && (hasMore || error) && (
          <InfiniteScrollFooter hasMore={hasMore} loading={loading} error={error} onLoadMore={loadMore} autoLoad={false} />
        )}
      </div>
    </section>
  );
}
