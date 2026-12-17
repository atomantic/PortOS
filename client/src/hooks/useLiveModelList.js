/**
 * A model library list kept live from per-record `<model>:changed` events.
 *
 * Each event re-reads only the named row and patches it; a 404 removes it.
 * Reads coalesce per id: one in flight, plus one trailing read for changes that
 * arrive meanwhile, so a burst of progress events converges on the latest state.
 * Reconnect and tab-show refresh the whole list once. Use when: a library page
 * lists model records (image-to-3D, Three.js) whose rows change over time.
 */

import { useCallback, useEffect, useRef } from 'react';
import useListResource from './useListResource';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

/**
 * `list` and `read` must be referentially stable (module-level). `read(id, options)`
 * rejects with `.status` on failure; a 404 means the record was deleted.
 * Returns `useListResource`'s `{ items, state, error, retry }` plus `upsert(record)`,
 * which applies a mutation response to its row (or prepends an unseen record).
 */
export default function useLiveModelList({ list, read, event }) {
  const { items, state, error, retry, setItems } = useListResource(list, { retainOnRetry: true });
  const readRef = useRef(read);
  readRef.current = read;
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const upsert = useCallback((record) => {
    if (!record?.id) return;
    setItems((prev) => (prev.some((row) => row.id === record.id)
      ? prev.map((row) => (row.id === record.id ? { ...row, ...record } : row))
      : [record, ...prev]));
  }, [setItems]);

  useEffect(() => {
    let disposed = false;
    // id -> { running, trailing }: one read in flight per id, plus one trailing read.
    const slots = new Map();

    const applyRead = (id, record) => {
      if (disposed) return;
      if (record) upsert(record);
      else setItems((prev) => prev.filter((row) => row.id !== id));
    };

    const refresh = (id) => {
      const slot = slots.get(id) || { running: false, trailing: false };
      slots.set(id, slot);
      if (slot.running) {
        slot.trailing = true;
        return;
      }
      slot.running = true;
      readRef.current(id, { silent: true }).then(
        (record) => applyRead(id, record || null),
        (err) => {
          if (err?.status === 404) applyRead(id, null);
          else if (!disposed) console.warn(`Model row refresh failed for ${id}: ${err?.message || 'unknown error'}`);
        },
      ).finally(() => {
        slot.running = false;
        if (slot.trailing && !disposed) {
          slot.trailing = false;
          refresh(id);
        } else {
          slots.delete(id);
        }
      });
    };

    // Only rows already shown are re-read; an unseen id is picked up by the next list read.
    const unsubscribe = subscribeSocketEvent(event, (payload) => {
      if (payload?.id && itemsRef.current.some((row) => row.id === payload.id)) refresh(payload.id);
    });
    const stopReconcile = subscribeSocketReconcile(() => retry());
    return () => {
      disposed = true;
      unsubscribe();
      stopReconcile();
    };
  }, [event, retry, setItems, upsert]);

  return { items, state, error, retry, upsert };
}
