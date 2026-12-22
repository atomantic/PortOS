/** Arrange timeline lanes as a per-project browser preference, independent of media and editing data. */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../../../lib/safeStorage.js';
import Drawer from '../../Drawer.jsx';
import { ArrowDown, ArrowUp } from '../../icons';

export function useShotTimelineTrackOrder(editor, projectId, defaultRows) {
  const key = projectId ? `portos.timeline-track-order.${editor}.${projectId}.v1` : `ephemeral:${editor}`;
  const persisted = useMemo(() => {
    if (!projectId) return [];
    const value = safeReadJsonStorage(key);
    return Array.isArray(value) ? value.filter(id => typeof id === 'string') : [];
  }, [key, projectId]);
  const [override, setOverride] = useState(null);
  const [openKey, setOpenKey] = useState(null);
  const saved = override?.key === key ? override.ids : persisted;
  // Retain an ordering slot for a temporarily hidden lane, such as an effects
  // track with no clips. A newly available lane gets appended in default order.
  const ids = [...new Set([...saved, ...defaultRows.map(row => row.id)])];
  const rowById = new Map(defaultRows.map(row => [row.id, row]));
  const rows = ids.map(id => rowById.get(id)).filter(Boolean);
  const move = (id, offset) => {
    const index = rows.findIndex(row => row.id === id);
    const neighbor = rows[index + offset];
    if (index < 0 || !neighbor) return;
    const a = ids.indexOf(id);
    const b = ids.indexOf(neighbor.id);
    [ids[a], ids[b]] = [ids[b], ids[a]];
    if (projectId) safeWriteJsonStorage(key, ids);
    setOverride({ key, ids });
  };
  const reset = () => {
    if (projectId) safeRemoveStorage(key);
    setOverride({ key, ids: [] });
  };
  return { rows, move, reset, hasCustomOrder: saved.length > 0, arranging: openKey === key,
    open: () => setOpenKey(key), close: () => setOpenKey(null) };
}

export default function ShotTimelineTrackOrder({ stack, recording }) {
  const { rows, move, reset, hasCustomOrder, arranging, close } = stack;
  const restoreFocus = useRef(null);
  useLayoutEffect(() => {
    // Moving a keyed row may relocate its focused button in the DOM.
    restoreFocus.current?.focus({ preventScroll: true });
    restoreFocus.current = null;
  });
  return (
    <Drawer open={arranging && !recording} onClose={close} title="Arrange timeline tracks"
      subtitle="Changes only this timeline’s layout in this browser."
      footer={<button type="button" className="port-btn port-btn-secondary" onClick={close}>Done</button>}>
      <div className="space-y-3">
        <ol className="space-y-1" aria-label="Track order">
          {rows.map((row, index) => (
            <li key={row.id} className="flex items-center gap-2 rounded border border-port-border bg-port-card px-2 py-1">
              <span className="min-w-0 flex-1 break-words text-sm">{row.label}</span>
              {[-1, 1].map(offset => {
                const direction = offset < 0 ? 'up' : 'down';
                const atEdge = !rows[index + offset];
                const label = `Move ${row.label} ${direction}`;
                return (
                  <button key={direction} type="button" className="port-btn port-btn-secondary min-h-11 min-w-11 px-2 aria-disabled:opacity-40"
                    aria-label={label} title={label} aria-disabled={atEdge || undefined} onClick={(event) => {
                      if (atEdge) return;
                      restoreFocus.current = event.currentTarget;
                      move(row.id, offset);
                    }}>
                    {offset < 0 ? <ArrowUp size={16} aria-hidden="true" /> : <ArrowDown size={16} aria-hidden="true" />}
                  </button>
                );
              })}
            </li>
          ))}
        </ol>
        <button type="button" className="port-btn port-btn-secondary" disabled={!hasCustomOrder} onClick={reset}>Reset track order</button>
      </div>
    </Drawer>
  );
}
