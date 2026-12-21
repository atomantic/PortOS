/**
 * One shot's take repair pin (#25126) for the Film and Music Video compare views: load, keep, edit, promote, clear and check.
 *
 * Reads once when the view opens and applies each write's answer. A write carries the pin's
 * revision; when another editor changed it first the write is refused, the pin is read again
 * and the director decides again. Nothing here selects, approves or renders a take.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from '../components/ui/Toast';
import { takeRepairPinApi } from '../services/apiTakeRepairPins.js';

/** `{ status: 'loading' | 'ready' | 'error', pin, busy, keep, save, clear, record, reload }` for `shotId`. */
export default function useTakeRepairPin({ domain, ownerId, shotId }) {
  const api = useMemo(() => (ownerId ? takeRepairPinApi(domain, ownerId) : null), [domain, ownerId]);
  // undefined while loading, null when the read failed: a failed read never looks like "no pin".
  const [pins, setPins] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const [loads, setLoads] = useState(0);

  useEffect(() => {
    if (!api) return undefined;
    let active = true;
    setPins(undefined);
    api.read({ silent: true })
      .then((data) => { if (active) setPins(data?.pins && typeof data.pins === 'object' ? data.pins : {}); })
      .catch(() => { if (active) setPins(null); });
    return () => { active = false; };
  }, [api, loads]);

  const reload = useCallback(() => setLoads((n) => n + 1), []);
  const pin = pins?.[shotId] ?? null;

  const run = useCallback(async (call, success) => {
    if (!api || busy) return false;
    setBusy(true);
    const result = await call().catch((err) => {
      if (err?.code === 'TAKE_REPAIR_PIN_CONFLICT') {
        toast.error('This repair pin changed elsewhere. Showing the current pin.');
        reload();
      } else toast.error(`Could not save the repair pin: ${err.message}`);
      return null;
    });
    setBusy(false);
    if (!result) return false;
    setPins(result.pins);
    if (success) toast.success(success);
    return true;
  }, [api, busy, reload]);

  const write = useCallback((next, success) => run(
    () => api.write(shotId, { baseRevision: pin?.revision ?? null, pin: next }, { silent: true }), success,
  ), [api, run, shotId, pin]);

  return {
    status: pins === undefined ? 'loading' : pins === null ? 'error' : 'ready',
    pin,
    busy,
    reload,
    // Pin a take (or promote a candidate). Its own recorded request becomes the baseline; the
    // protected details carry over, the fault and range start fresh for the new media.
    // `take` is { kind: 'still' | 'clip', id, takeId?, label }.
    keep: (take, { request, version = null } = {}) => write({
      media: { kind: take.kind, id: take.id, takeId: take.takeId ?? null, label: take.label }, version, request: request ?? {}, preserve: pin?.preserve ?? [], fault: pin && pin.media.id === take.id ? pin.fault : '',
      ...(pin && pin.media.id === take.id && pin.range ? { range: pin.range } : {}),
    }, pin ? `Repair baseline is now ${take.label}` : `Pinned ${take.label} as the repair baseline`),
    // Edit the notes and range of the current pin; its media and recorded request stay.
    save: ({ preserve, fault, range }) => write({ media: pin.media, version: pin.version, preserve, fault, range }, 'Repair pin saved'),
    clear: () => write(null, 'Repair pin cleared'),
    record: (check) => run(() => api.check(shotId, { baseRevision: pin.revision, check }, { silent: true }), 'Check recorded'),
  };
}
