/**
 * `useIdeas({ source, kind, statuses, openId, setOpenId })`: the feed's sketches in pages, the record of the open
 * one, and what the user can do with them. A `creative-sketch:changed` event re-reads only the sketches it names.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePagedCollection } from '../../hooks/usePagedCollection.js';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { decideSketch, deleteSketch, getSketch, listSketches, rateSketch } from '../../services/apiCreativeSketches.js';
import { showBoardUndoToast } from '../ui/BoardUndoToast';
import toast from '../ui/Toast';
import { statusBeforePark } from './ideaRows';

const FIRST_PAGE = 12;
const NEXT_PAGE = 24;

// The list's shape of a full record.
const listed = (sketch) => ({ ...sketch, premise: sketch.request?.premise ?? null, excerpt: sketch.output?.slice(0, 2000) ?? null });
const later = (a, b) => (a.updated_at === b.updated_at ? (a.id < b.id ? 1 : -1) : a.updated_at < b.updated_at ? 1 : -1);

export default function useIdeas({ source, kind, statuses, openId, setOpenId }) {
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const limit = cursor ? NEXT_PAGE : FIRST_PAGE;
    const items = await listSketches({ source, kind, status: statuses, limit, before: cursor }, { silent: true, signal });
    return { items, nextCursor: items.length === limit ? items.at(-1).id : null };
  }, [source, kind, statuses]);
  const page = usePagedCollection(fetchPage, { compare: later });
  const { setItems, mergeFirst, syncFirst } = page;
  const [opened, setOpened] = useState(null); // { id, sketch } or { id, error }

  const latest = useRef({});
  latest.current = { items: page.items, openId, setOpenId };
  // Sketches this page changed itself: their echo needs no read.
  const own = useRef(new Set());
  // The newest change to each sketch's rating or status. The answer to an earlier one says nothing about the card any more.
  const newest = useRef(new Map());
  const readTokens = useRef(new Map());

  const store = useCallback((id, patch) => {
    setItems((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setOpened((now) => (now?.id === id && now.sketch ? { id, sketch: { ...now.sketch, ...patch } } : now));
  }, [setItems]);

  const drop = useCallback((id) => setItems((rows) => rows.filter((row) => row.id !== id)), [setItems]);
  const belongs = useCallback((status) => statuses.split(',').includes(status), [statuses]);

  const read = useCallback(async (id) => {
    const token = Symbol(id);
    readTokens.current.set(id, token);
    const result = await getSketch(id, { silent: true }).then((sketch) => ({ id, sketch: listed(sketch) }), (error) => ({ id, error }));
    if (readTokens.current.get(id) !== token) return;
    readTokens.current.delete(id);
    if (latest.current.openId === id) setOpened(result);
    if (!latest.current.items.some((row) => row.id === id)) return;
    if (result.error?.status === 404) { drop(id); return; }
    if (!result.sketch) return;
    // One that was put away on another screen leaves this one.
    if (belongs(result.sketch.status)) store(id, result.sketch);
    else drop(id);
  }, [belongs, drop, store]);
  useEffect(() => { if (openId) read(openId); }, [openId, read]);

  useSocketEvent('creative-sketch:changed', ({ ids = [] } = {}) => {
    const { items, openId: open } = latest.current;
    const others = ids.filter((id) => !own.current.delete(id));
    const onPage = others.filter((id) => items.some((row) => row.id === id));
    others.filter((id) => id === open || onPage.includes(id)).forEach(read);
    if (onPage.length < others.length) mergeFirst();
  }, { reconcile: () => { own.current.clear(); syncFirst(); if (latest.current.openId) read(latest.current.openId); } });

  const actions = useMemo(() => {
    const put = (sketch) => setItems((rows) => [...rows.filter((row) => row.id !== sketch.id), sketch]);
    // Shows the change at once, and takes it back when the server refuses it.
    const change = async (sketch, patch, send) => {
      const before = Object.fromEntries(Object.keys(patch).map((field) => [field, sketch[field]]));
      const key = `${sketch.id} ${'status' in patch ? 'status' : 'rating'}`;
      const turn = Symbol(key);
      const settle = (fields) => { if (newest.current.get(key) === turn) store(sketch.id, fields); };
      newest.current.set(key, turn);
      own.current.add(sketch.id);
      store(sketch.id, patch);
      return send().then((saved) => {
        settle(Object.fromEntries(Object.keys(patch).map((field) => [field, saved[field]])));
        return saved;
      }, (error) => {
        own.current.delete(sketch.id);
        settle(before);
        toast.error(error?.message || 'That could not be saved');
        return null;
      });
    };
    const decide = async (sketch, action, status) => {
      const saved = await change(sketch, { status }, () => decideSketch(sketch.id, { action }, { silent: true }));
      if (saved && !belongs(status)) drop(sketch.id);
      return saved;
    };
    return {
      /** `{ rating: 'good' | 'bad' | null, note }`; an omitted field stays. */
      react: (sketch, reaction) => change(sketch, { ...reaction, rated_at: reaction.rating ? new Date().toISOString() : sketch.rated_at },
        () => rateSketch(sketch.id, reaction, { silent: true })),
      toggleKeep: (sketch) => (sketch.status === 'kept' ? decide(sketch, 'restore', 'ready') : sketch.status === 'ready' ? decide(sketch, 'keep', 'kept') : null),
      restore: async (sketch) => {
        const saved = await decide(sketch, 'restore', statusBeforePark(sketch));
        // An earlier version was not on the page.
        if (saved && belongs(saved.status)) put({ ...sketch, status: saved.status });
      },
      remove: async (sketch, nextId) => {
        own.current.add(sketch.id);
        try {
          await deleteSketch(sketch.id, { silent: true });
          readTokens.current.delete(sketch.id);
          drop(sketch.id);
          if (latest.current.openId === sketch.id) latest.current.setOpenId(nextId ?? null);
          toast.success('Sketch deleted. Your feedback was retained.');
          return true;
        } catch (error) {
          own.current.delete(sketch.id);
          toast.error(error?.message || 'The sketch could not be deleted');
          read(sketch.id); // Reconcile a lost response without reviving an erased item.
          return false;
        }
      },
      park: async (sketch, nextId) => {
        if (!await decide(sketch, 'park', 'parked')) return;
        if (latest.current.openId === sketch.id) latest.current.setOpenId(nextId ?? null);
        const undo = async () => {
          const back = await decideSketch(sketch.id, { action: 'restore' }, { silent: true }).catch((error) => { toast.error(error?.message || 'That could not be undone'); });
          // A note still in its field was saved after the press on Park.
          if (back) put({ ...sketch, rating: back.rating, note: back.note, status: back.status });
          return !!back;
        };
        // A draft that waits for its text has nothing to bring back.
        showBoardUndoToast('Parked', undo, !!statusBeforePark(sketch));
      },
      /** Tries a failed picture, clip or tune again. It is off the page until there is something to see, or a new reason. */
      retry: async (sketch) => {
        own.current.add(sketch.id);
        drop(sketch.id);
        store(sketch.id, { status: sketch.kind === 'synth' ? 'running' : 'queued' });
        const now = await decideSketch(sketch.id, { action: 'retry' }, { silent: true }).then(listed, (error) => {
          own.current.delete(sketch.id);
          toast.error(error?.message || 'This could not be started again');
          return sketch;
        });
        store(sketch.id, now);
        if (belongs(now.status)) put(now);
        if (now === sketch) read(sketch.id); // Another screen may have been faster.
      },
      revise: async (sketch, feedback) => {
        own.current.add(sketch.id);
        const next = await decideSketch(sketch.id, { action: 'revise', feedback }, { silent: true })
          .catch((error) => { own.current.delete(sketch.id); toast.error(error?.message || 'The revision could not be queued'); });
        if (!next) return;
        drop(sketch.id);
        latest.current.setOpenId(next.id);
      },
    };
  }, [belongs, drop, read, setItems, store]);

  const row = page.items.find(({ id }) => id === openId) ?? null;
  const record = opened?.id === openId ? opened : null;
  return { ...page, actions, open: row || record?.sketch ? { ...row, ...record?.sketch } : null, openError: record?.error ?? null };
}
