import { useState } from 'react';
import { X, GripVertical } from '../icons';
import {
  DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors,
  SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable,
} from '../../lib/dnd/index.js';
import { dndTransformToCss } from '../../lib/dndTransform';
import ReorderControls, { ReorderLiveRegion, useReorderFeedback } from '../ui/ReorderControls.jsx';
import { WORLD_INFLUENCE_ENTRY_MAX, WORLD_INFLUENCES_PER_LIST_MAX } from '../../services/apiUniverseBuilder.js';

const TONE_CLASS = {
  success: 'bg-port-success/15 text-port-success border-port-success/40',
  error: 'bg-port-error/15 text-port-error border-port-error/40',
  accent: 'bg-port-accent/20 text-port-accent border-port-accent/40',
};

/**
 * Chip input for the style-prompt (embrace) or negative-prompt (avoid) token
 * list. Used by both the inline Universe Builder editor and the Refine modal
 * — extracting one implementation keeps Enter/comma/paste/Backspace behavior,
 * dedupe rules, per-entry caps, and drag-to-reorder in lockstep across both
 * surfaces.
 *
 * Order is meaningful: the renderer joins each list verbatim into the
 * positive / negative prompt, so dragging a chip toward the front gives it
 * priority in the rendered prompt.
 *
 * `readOnly` collapses the editor to a plain chip preview (no input, no X
 * buttons, no drag handles) so locked influences render with the same chrome.
 *
 * `ariaLabel` names the trailing entry field. The two lists render side by side
 * with identical chrome, so "Add reference" alone would read the same for both
 * — callers pass which list they are (`Style prompt reference`, `Negative
 * prompt reference`).
 */
export default function InfluenceChipsInput({
  tokens,
  onChange,
  tone = 'accent',
  placeholder = 'Add reference, press Enter',
  ariaLabel = 'Add reference',
  readOnly = false,
  emptyLabel = '(none)',
}) {
  const [input, setInput] = useState('');
  const { announcement, registerControl, announceMove } = useReorderFeedback();
  const safe = Array.isArray(tokens) ? tokens : [];
  const toneClass = TONE_CLASS[tone] || TONE_CLASS.accent;

  // 8px activation distance keeps single clicks on the X button (remove) and
  // the trailing input from accidentally triggering a drag — drag has to be
  // a deliberate gesture. Keyboard sensor enables accessible reordering via
  // space/enter to grab + arrow keys.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  if (readOnly && safe.length === 0) {
    return <div className="text-[11px] text-gray-600">{emptyLabel}</div>;
  }

  const commit = (raw) => {
    const incoming = (raw || '')
      .split(/[,\n]/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => t.slice(0, WORLD_INFLUENCE_ENTRY_MAX));
    if (!incoming.length) return;
    const seen = new Set(safe.map((v) => v.toLowerCase()));
    const next = [...safe];
    for (const t of incoming) {
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(t);
      if (next.length >= WORLD_INFLUENCES_PER_LIST_MAX) break;
    }
    onChange(next);
    setInput('');
  };

  const removeAt = (idx) => onChange(safe.filter((_, i) => i !== idx));

  const moveToken = (oldIdx, newIdx, { focus = false } = {}) => {
    if (oldIdx < 0 || newIdx < 0 || newIdx >= safe.length || oldIdx === newIdx) return;
    const token = safe[oldIdx];
    const next = arrayMove(safe, oldIdx, newIdx);
    onChange(next);
    announceMove(`Moved ${token} to position ${newIdx + 1} of ${next.length}.`, focus ? token : null);
  };

  const handleDragEnd = (event) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIdx = safe.findIndex((t) => t === active.id);
    const newIdx = safe.findIndex((t) => t === over.id);
    moveToken(oldIdx, newIdx);
  };

  // focus-within carries the focus indicator for the borderless inner input,
  // which sets `focus:outline-hidden` to blend into the chip row.
  const containerCls = `flex flex-wrap items-center gap-1.5 p-2 bg-port-bg border border-port-border rounded focus-within:border-port-accent ${readOnly ? 'opacity-70' : ''}`;

  // Read-only path: no DnD wrapper, no input, no remove buttons — just chips.
  if (readOnly) {
    return (
      <div className={containerCls}>
        {safe.map((v, idx) => (
          <span
            key={`${v}-${idx}`}
            className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full border ${toneClass}`}
          >
            {v}
          </span>
        ))}
      </div>
    );
  }

  return (
    <div className={containerCls}>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={safe} strategy={rectSortingStrategy}>
          {safe.map((v, idx) => (
            <SortableChip
              key={v}
              token={v}
              index={idx}
              total={safe.length}
              toneClass={toneClass}
              onRemove={() => removeAt(idx)}
              onMoveLeft={() => moveToken(idx, idx - 1, { focus: true })}
              onMoveRight={() => moveToken(idx, idx + 1, { focus: true })}
              controlRef={registerControl(v)}
            />
          ))}
        </SortableContext>
      </DndContext>
      <ReorderLiveRegion announcement={announcement} />
      {safe.length < WORLD_INFLUENCES_PER_LIST_MAX && (
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              commit(input);
            } else if (e.key === 'Backspace' && !input && safe.length) {
              onChange(safe.slice(0, -1));
            }
          }}
          onBlur={() => commit(input)}
          onPaste={(e) => {
            const text = e.clipboardData.getData('text');
            if (text && /[,\n]/.test(text)) {
              e.preventDefault();
              commit(text);
            }
          }}
          placeholder={placeholder}
          aria-label={ariaLabel}
          maxLength={WORLD_INFLUENCE_ENTRY_MAX}
          className="flex-1 min-w-[120px] bg-transparent text-sm text-white placeholder-gray-500 focus:outline-hidden"
        />
      )}
      {safe.length >= WORLD_INFLUENCES_PER_LIST_MAX && (
        <span className="text-[11px] text-gray-500">Max {WORLD_INFLUENCES_PER_LIST_MAX} reached</span>
      )}
    </div>
  );
}

function SortableChip({ token, index, total, toneClass, onRemove, onMoveLeft, onMoveRight, controlRef }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: token });
  const style = {
    transform: dndTransformToCss(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    zIndex: isDragging ? 10 : 'auto',
  };
  return (
    <span
      ref={setNodeRef}
      style={style}
      className={`inline-flex items-center gap-1 pl-1 pr-2 py-0.5 text-xs rounded-full border ${toneClass} ${isDragging ? 'cursor-grabbing' : ''}`}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        className="inline-flex items-center justify-center pointer-coarse:min-w-11 pointer-coarse:min-h-11 port-hit-target-24 touch-none cursor-grab active:cursor-grabbing text-current/60 hover:text-current focus:outline-hidden focus-visible:ring-1 focus-visible:ring-port-accent rounded"
        aria-label={`Drag ${token} to reorder`}
        title="Drag to reorder"
      >
        <GripVertical size={11} />
      </button>
      {token}
      {total > 1 && (
        <ReorderControls
          itemLabel={token}
          orientation="horizontal"
          canMoveUp={index > 0}
          canMoveDown={index < total - 1}
          onMoveUp={onMoveLeft}
          onMoveDown={onMoveRight}
          controlRef={controlRef}
          stopPropagation
          triggerClassName="min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-5 pointer-fine:sm:min-w-5 inline-flex items-center justify-center rounded text-current/70 hover:text-current focus:outline-hidden focus:ring-1 focus:ring-port-accent"
        />
      )}
      <button
        type="button"
        onClick={onRemove}
        onPointerDown={(e) => e.stopPropagation()}
        className="inline-flex items-center justify-center pointer-coarse:min-w-11 pointer-coarse:min-h-11 port-hit-target-24 text-current/70 hover:text-current"
        aria-label={`Remove ${token}`}
      >
        <X size={11} />
      </button>
    </span>
  );
}
