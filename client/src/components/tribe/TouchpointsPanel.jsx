import { useCallback, useEffect, useRef, useState } from 'react';
import { Calendar, MessageCircle, Pencil, Trash2, UserRound, Users } from '../icons';
import {
  createTribeTouchpoint,
  deleteTribeTouchpoint,
  getTribeTouchpoints,
  updateTribeTouchpoint,
} from '../../services/apiTribe.js';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import useListResource from '../../hooks/useListResource';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { localDateKey } from '../../lib/formatters.js';
import TouchpointForm, { touchpointInstant } from './TouchpointForm';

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

const dayOf = (touchpoint) => (touchpoint.happenedAt ? localDateKey(new Date(touchpoint.happenedAt)) : '');
const newestFirst = (a, b) => String(b.happenedAt).localeCompare(String(a.happenedAt));
const ICON_BUTTON = 'inline-flex min-h-8 min-w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center justify-center rounded text-port-text-muted';

function TouchpointRow({ touchpoint, mode, saving, onMode, onSave, onDelete }) {
  const day = dayOf(touchpoint);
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
        <div className="mt-2">
          <TouchpointForm initialNote={touchpoint.summary} initialDate={day} submitLabel="Save" saving={saving} onSubmit={onSave} onCancel={() => onMode(null)} />
        </div>
      ) : (
        <p className="mt-1 text-sm text-port-text break-words">{touchpoint.summary || touchpoint.channel || 'Touchpoint'}</p>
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
  const limitRef = useRef(FIRST_PAGE);
  // The page size of the rows on screen; `limitRef` runs ahead while "Load more" is in flight.
  const loadedLimitRef = useRef(FIRST_PAGE);
  // Each response carries its own page size, so a superseded one changes nothing.
  const limitByList = useRef(new WeakMap());
  // One row past the page tells whether there is more to load.
  const fetchTouchpoints = useCallback(async () => {
    const limit = limitRef.current;
    const result = await getTribeTouchpoints(personId, limit + 1, { silent: true });
    const list = [...(result?.touchpoints || [])];
    limitByList.current.set(list, limit);
    return list;
  }, [personId]);
  const { items, state, error, retry, setItems } = useListResource(fetchTouchpoints, { enabled: !!personId, retainOnRetry: true });
  // Background syncs and "Log touch" write touchpoints; payloads without a personId touch many people.
  useSocketEvent('tribe:changed', (payload) => {
    if (personId && (!payload?.personId || payload.personId === personId)) retry();
  }, { reconcile: personId ? retry : undefined });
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

  // A local edit makes a new array, which keeps the last committed page size.
  const loadedLimit = limitByList.current.get(items) ?? loadedLimitRef.current;
  useEffect(() => { loadedLimitRef.current = loadedLimit; }, [loadedLimit]);

  if (!personId) return null;

  const log = async ({ note, date }) => {
    const result = await write(() => createTribeTouchpoint(personId, {
      ...touchpointInstant(date), summary: note, source: 'user',
    }, { silent: true }), 'Failed to log touchpoint');
    if (!result) return false;
    const { person: _person, ...created } = result;
    setItems((current) => [created, ...current.filter((item) => item.id !== created.id)].sort(newestFirst));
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
    setItems((current) => current.map((item) => (item.id === touchpoint.id ? result.touchpoint : item)).sort(newestFirst));
    setActive(null);
    return true;
  };

  const remove = async (touchpoint) => {
    const result = await write(() => deleteTribeTouchpoint(personId, touchpoint.id, { silent: true }), 'Failed to delete touchpoint');
    if (!result) return;
    setActive(null);
    setRemoving((current) => new Set(current).add(touchpoint.id));
  };

  const hasMore = items.length > loadedLimit;
  const touchpoints = hasMore ? items.slice(0, loadedLimit) : items;

  const loadMore = () => {
    // Counted from what is on screen, so retrying a failed load asks for the same page.
    limitRef.current = loadedLimit + PAGE_STEP;
    retry();
  };

  return (
    <section className="mt-4 border border-port-border bg-port-card rounded p-4">
      <h2 className="text-sm font-semibold text-port-text">Touchpoints</h2>
      <div className="mt-3">
        <TouchpointForm submitLabel="Log touchpoint" saving={saving} onSubmit={log} />
      </div>
      <div className="mt-3">
        {state === 'error' && <ListLoadError what="touchpoints" error={error} onRetry={retry} className="mb-2" />}
        {touchpoints.map((touchpoint) => (
          <CollapsibleListItem
            key={touchpoint.id}
            removing={removing.has(touchpoint.id)}
            onExited={() => {
              setItems((current) => current.filter((item) => item.id !== touchpoint.id));
              setRemoving((current) => new Set([...current].filter((id) => id !== touchpoint.id)));
              // Removing a row used up the look-ahead one: read it again.
              if (hasMore) retry();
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
        {!touchpoints.length && state === 'ready' && <p className="text-sm text-port-text-muted">No touchpoints logged yet.</p>}
        {hasMore && (
          <button type="button" onClick={loadMore} disabled={state === 'loading'} className="port-btn port-btn-secondary">
            Load more
          </button>
        )}
      </div>
    </section>
  );
}
