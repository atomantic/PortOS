import { useEffect, useId, useRef, useState } from 'react';
import {
  DndContext, KeyboardSensor, PointerSensor, closestCenter, useDraggable, useDroppable,
  useSensor, useSensors, arrayMove,
} from '../../lib/dnd/index.js';
import { Check, ChevronDown, ChevronUp, GripVertical, Pencil, Plus, Trash2 } from '../icons';
import Pill from '../ui/Pill';
import { reviewerLabel } from './constants';
import ReviewerPicker from './ReviewerPicker';
import { createFreeDroppableKeyboardCoordinates } from '../../lib/dndKeyboardCoordinates';
import { dndTransformToCss } from '../../lib/dndTransform';
import { formatDateTime } from '../../lib/formatters';
import { activeReviewerGroupIndex } from '../../../../server/lib/reviewerHealth.js';
import { prioritizeToolFreeReviewers } from '../../../../server/lib/reviewerConfig.js';

const EMPTY_HEALTH = Object.freeze({});
const tierName = index => index === 0 ? 'Primary' : `Fallback ${index}`;
const memberId = (group, token) => `${group}/${token}`;
// A member lands on another member row, or on a tier whose rows aren't rendered (empty or collapsed).
const isTarget = (active, target) => active?.kind === 'tier' ? target?.kind === 'tier' : target?.kind === 'member' || (target?.kind === 'tier' && target.acceptsMembers);
const keyboardCoordinates = createFreeDroppableKeyboardCoordinates({
  isSkipped: ({ id, data, active }) => id === active.id || !isTarget(active.data.current, data),
});
const collisionDetection = args => closestCenter({
  ...args,
  // Prefer member rows over their enclosing tier. Empty and collapsed tiers remain targets.
  droppableContainers: args.droppableContainers.filter(container => isTarget(args.active.data.current, container.data.current)),
});

function DraggableReviewItem({ id, data, disabled, handles, children, className = '' }) {
  const drag = useDraggable({ id, data, disabled });
  const drop = useDroppable({ id, data, disabled });
  return (
    <div ref={node => { drag.setNodeRef(node); drop.setNodeRef(node); }}
      className={`min-w-0 relative ${className} ${drop.isOver ? 'ring-1 ring-port-accent' : ''}`}
      style={{ transform: dndTransformToCss(drag.transform && { ...drag.transform, scaleX: 1, scaleY: 1 }), zIndex: drag.isDragging ? 10 : undefined }}>
      {children(
        <button type="button" ref={node => { drag.setActivatorNodeRef(node); if (node) handles.current.set(id, node); else handles.current.delete(id); }}
          {...drag.attributes} {...drag.listeners} disabled={disabled}
          aria-label={`Drag ${data.label}`} className="touch-none min-h-11 pointer-fine:sm:min-h-8 min-w-11 pointer-fine:sm:min-w-8 flex items-center justify-center text-gray-400 hover:text-white disabled:opacity-40">
          <GripVertical size={18} />
        </button>
      )}
    </div>
  );
}

/** UI-only tier ids keep focus and drag identity stable; persistence is string[][].
 * Pins are shared by token across memberships. Only an explicit removal of the
 * last membership prunes its pins; unrelated saved pins are left untouched.
 */
export default function ReviewerGroupsEditor({ groups, onGroupsChange, reviewerHealth = EMPTY_HEALTH, onChange, disabled = false, headingLevel = 3, ...pickerProps }) {
  const Heading = `h${headingLevel}`;
  const id = useId();
  const serial = useRef(0);
  const handles = useRef(new Map());
  const pendingFocus = useRef(null);
  const [announcement, setAnnouncement] = useState('');
  // Fallback tiers open for editing; the rest show a one-line summary.
  const [editing, setEditing] = useState(() => new Set());
  const [now, setNow] = useState(Date.now);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: keyboardCoordinates }),
  );
  const arrays = groups.map(group => group.reviewers);
  const activeIndex = activeReviewerGroupIndex(arrays, reviewerHealth, now);
  const allReviewers = [...new Set(arrays.flat())];

  // Wake at the next pause expiry, without a fetch or a settings mutation.
  useEffect(() => setNow(Date.now()), [reviewerHealth]);
  useEffect(() => {
    const current = Date.now();
    const expiries = Object.values(reviewerHealth).map(entry => Number(entry?.pausedUntil)).filter(expiry => expiry > current);
    if (!expiries.length) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.min(...expiries) - current, 2147483647));
    return () => clearTimeout(timer);
  }, [reviewerHealth, now]);
  useEffect(() => {
    if (pendingFocus.current) handles.current.get(pendingFocus.current)?.focus();
    pendingFocus.current = null;
  }, [groups]);

  const changeGroups = (next, message, focus = null) => {
    if (disabled) return;
    pendingFocus.current = focus;
    onGroupsChange(next);
    setAnnouncement(message);
  };
  const pruneRemoved = (next, snapshot = pickerProps) => {
    const remaining = new Set(next.flatMap(group => group.reviewers));
    const removed = new Set(allReviewers.filter(token => !remaining.has(token)).map(token => token.toLowerCase()));
    const keepMap = value => Object.fromEntries(Object.entries(value || {}).filter(([token]) => !removed.has(token.toLowerCase())));
    return {
      ...snapshot,
      optionalReviewers: (snapshot.optionalReviewers || []).filter(token => !removed.has(token.toLowerCase())),
      reviewerMaxRounds: keepMap(snapshot.reviewerMaxRounds),
      reviewerModels: keepMap(snapshot.reviewerModels),
      reviewerEfforts: keepMap(snapshot.reviewerEfforts),
    };
  };
  const updateTier = (group, value) => {
    const next = groups.map(item => item.id === group.id ? { ...item, reviewers: value.reviewers } : item);
    // A picker removes its local token pins. Restore those for memberships that
    // still exist elsewhere, then prune only globally orphaned memberships.
    const removedHere = group.reviewers.filter(token => !value.reviewers.includes(token));
    const restored = { ...value };
    for (const key of ['reviewerModels', 'reviewerEfforts', 'reviewerMaxRounds']) {
      restored[key] = { ...value[key] };
      for (const [token, pin] of Object.entries(pickerProps[key] || {})) {
        if (removedHere.some(removed => removed.toLowerCase() === token.toLowerCase())) restored[key][token] = pin;
      }
    }
    restored.optionalReviewers = removedHere.length
      ? (pickerProps.optionalReviewers || []).filter(token => value.optionalReviewers.includes(token)
        || removedHere.some(removed => removed.toLowerCase() === token.toLowerCase()))
      : value.optionalReviewers;
    onGroupsChange(next);
    onChange(pruneRemoved(next, restored));
  };
  const moveTier = (from, to) => {
    if (from < 0 || to < 0 || to >= groups.length || from === to) return;
    changeGroups(arrayMove(groups, from, to), `${tierName(from)} moved to ${tierName(to)}.`, groups[from].id);
  };
  const moveMember = (sourceId, token, destinationId, beforeToken) => {
    const source = groups.find(group => group.id === sourceId);
    const destination = groups.find(group => group.id === destinationId);
    if (!source || !destination || (source === destination && token === beforeToken)) return;
    // Moving onto an existing membership merges the memberships, not their pins.
    const members = destination.reviewers.filter(value => value !== token);
    const target = beforeToken ? members.indexOf(beforeToken) : -1;
    if (source === destination && beforeToken) {
      const from = destination.reviewers.indexOf(token);
      const to = destination.reviewers.indexOf(beforeToken);
      members.splice(0, members.length, ...arrayMove(destination.reviewers, from, to));
    } else if (!destination.reviewers.includes(token) || source === destination) {
      members.splice(target < 0 ? members.length : target, 0, token);
    } else {
      members.splice(destination.reviewers.indexOf(token), 0, token);
    }
    const next = groups.map(group => group.id === destinationId
      ? { ...group, reviewers: prioritizeToolFreeReviewers(members) }
      : group.id === sourceId ? { ...group, reviewers: group.reviewers.filter(value => value !== token) } : group);
    changeGroups(next, `${token} moved to ${tierName(groups.indexOf(destination))}. Configured providers and local models run first.`, memberId(destinationId, token));
  };
  const drop = ({ active, over }) => {
    if (disabled || !over || active.id === over.id) return;
    const from = active.data.current;
    const to = over.data.current;
    if (from.kind === 'tier' && to.kind === 'tier') moveTier(groups.findIndex(group => group.id === from.groupId), groups.findIndex(group => group.id === to.groupId));
    if (from.kind === 'member') moveMember(from.groupId, from.token, to.groupId, to.token);
  };

  const labelFor = token => reviewerLabel(token, pickerProps.modelOptions?.providers || []);
  const pinFor = (map, token) => {
    const key = Object.keys(map || {}).find(k => k.toLowerCase() === token.toLowerCase());
    return key === undefined ? undefined : map[key];
  };
  const toggleEditing = groupId => setEditing(prev => {
    const next = new Set(prev);
    if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
    return next;
  });
  const iconBase = 'min-h-11 min-w-11 pointer-fine:sm:min-h-8 pointer-fine:sm:min-w-8 items-center justify-center rounded text-gray-400 hover:text-white hover:bg-port-bg disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-400';

  return (
    <div className="space-y-3 min-w-0">
      <DndContext sensors={sensors} collisionDetection={collisionDetection} onDragEnd={drop}
        accessibility={{
          screenReaderInstructions: { draggable: 'Press Space to pick up. Use arrow keys to move between reviewers or tiers. Press Space to drop, or Escape to cancel. Configured providers and local models always run first.' },
          announcements: {
            onDragStart: ({ active }) => `Picked up ${active.data.current.label}.`,
            onDragOver: ({ over }) => over ? `Over ${over.data.current.label}.` : 'Outside a drop target.',
            onDragEnd: ({ active, over }) => over ? `Dropped ${active.data.current.label} at ${over.data.current.label}. Configured providers and local models run first.` : 'Move cancelled.',
            onDragCancel: () => 'Move cancelled.',
          },
        }}>
        <ol className="space-y-2 min-w-0">
          {groups.map((group, index) => {
            const name = tierName(index);
            const isPrimary = index === 0;
            const empty = !group.reviewers.length;
            // Primary and empty drafts are always open: one is the chain that runs, the other has nothing to summarize.
            const open = isPrimary || empty || editing.has(group.id);
            const paused = group.reviewers.filter(token => Number(reviewerHealth[token]?.pausedUntil) > now);
            const active = index === activeIndex;
            const tierFailures = group.reviewers.reduce((sum, token) => sum + (Number(reviewerHealth[token]?.failureCount) || 0), 0);
            const failureSuffix = tierFailures > 0 ? ` (${tierFailures} failure${tierFailures === 1 ? '' : 's'})` : '';
            const tierStatus = empty
              ? 'Empty draft'
              : active
                ? paused.length ? `Selected · paused members${failureSuffix}` : 'Active tier'
                : paused.length ? `Paused members${failureSuffix}` : `Standby${failureSuffix}`;
            const statusTone = empty ? 'note' : paused.length ? 'warning' : active ? 'success' : 'muted';
            const promote = () => changeGroups(arrayMove(groups, index, 0), `${name} is now Primary.`, group.id);
            // A button may only hold phrasing content, so a promotable tier names itself with a span.
            const TitleTag = isPrimary ? Heading : 'span';
            const title = (
              <>
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <TitleTag className="font-semibold text-sm text-white">{name}</TitleTag>
                  <Pill tone={statusTone} size="xs">{tierStatus}</Pill>
                  {!isPrimary && !disabled && <span className="text-xs text-gray-500 group-hover:text-port-accent group-focus-visible:text-port-accent">Make primary</span>}
                </span>
                {!open && (
                  <span className="mt-1.5 flex flex-wrap gap-1.5">
                    {group.reviewers.map(token => {
                      const isPaused = Number(reviewerHealth[token]?.pausedUntil) > now;
                      const failures = Number(reviewerHealth[token]?.failureCount) || 0;
                      const detail = [pinFor(pickerProps.reviewerModels, token), pinFor(pickerProps.reviewerEfforts, token)].filter(Boolean).join(' · ');
                      const health = [isPaused && 'paused', failures > 0 && `${failures} failure${failures === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
                      return (
                        <Pill key={token} tone={isPaused ? 'warning' : 'muted'} size="xs" className="max-w-full" title={[labelFor(token), detail, health].filter(Boolean).join(' · ')}>
                          <span className="truncate">{labelFor(token)}{detail && <span className="text-gray-500 font-mono"> · {detail}</span>}{health && ` · ${health}`}</span>
                        </Pill>
                      );
                    })}
                  </span>
                )}
              </>
            );
            return <li key={group.id} className="min-w-0 list-none">
              <DraggableReviewItem id={group.id} data={{ kind: 'tier', groupId: group.id, label: name, acceptsMembers: !open || empty }}
                disabled={disabled} handles={handles}
                className={`rounded-lg border bg-port-card ${isPrimary ? 'border-port-accent/60 shadow-sm' : 'border-port-border'}`}>
                {handle => <section aria-label={name} className="min-w-0">
                  <div className="flex items-start gap-1 p-2">
                    {handle}
                    <span aria-hidden="true" className={`mt-2 pointer-fine:sm:mt-1 shrink-0 w-6 h-6 rounded-full flex items-center justify-center text-xs font-mono font-semibold ${isPrimary ? 'bg-port-accent/15 text-port-accent' : 'bg-port-bg text-gray-400'}`}>
                      {index + 1}
                    </span>
                    {isPrimary ? (
                      <div className="min-w-0 flex-1 px-2 py-1.5 pointer-fine:sm:py-1">{title}</div>
                    ) : (
                      <button type="button" disabled={disabled} onClick={promote} aria-label={`Make ${name} primary`}
                        title="Move this tier to the top so it runs first"
                        className="group min-w-0 flex-1 min-h-11 pointer-fine:sm:min-h-8 px-2 py-1.5 pointer-fine:sm:py-1 rounded text-left hover:bg-port-bg focus-visible:bg-port-bg disabled:hover:bg-transparent">
                        {title}
                      </button>
                    )}
                    {/* Phones drop the one-step arrows: tapping a tier promotes it, and drag still reorders. */}
                    <div className="flex shrink-0 items-center">
                      <button type="button" disabled={disabled || isPrimary} onClick={() => moveTier(index, index - 1)} aria-label={`Move ${name} earlier`} title="Run earlier" className={`hidden sm:flex ${iconBase}`}><ChevronUp size={16} /></button>
                      <button type="button" disabled={disabled || index === groups.length - 1} onClick={() => moveTier(index, index + 1)} aria-label={`Move ${name} later`} title="Run later" className={`hidden sm:flex ${iconBase}`}><ChevronDown size={16} /></button>
                      {!isPrimary && !empty && (
                        <button type="button" onClick={() => toggleEditing(group.id)} aria-expanded={open} aria-label={open ? `Close ${name}` : `Edit ${name}`} title={open ? 'Close' : 'Edit reviewers'}
                          className={`flex ${iconBase} ${open ? 'text-port-accent' : ''}`}>
                          {open ? <Check size={16} /> : <Pencil size={15} />}
                        </button>
                      )}
                      <button type="button" disabled={disabled} aria-label={`Remove ${name}`} title="Remove tier" className={`flex ${iconBase} hover:text-port-error`}
                        onClick={() => {
                          const next = groups.filter(item => item.id !== group.id);
                          changeGroups(next, `${name} removed.`, next[Math.min(index, next.length - 1)]?.id);
                          onChange(pruneRemoved(next));
                        }}><Trash2 size={15} /></button>
                    </div>
                  </div>
                  {open && <div className="border-t border-port-border/60 px-3 pb-3 pt-2">
                    <ReviewerPicker {...pickerProps} reviewers={group.reviewers} onChange={value => updateTier(group, value)} disabled={disabled} showUsernames={false} showRunFlags={false} addersLast
                      renderReviewer={(token, row) => <DraggableReviewItem key={token} id={memberId(group.id, token)}
                        data={{ kind: 'member', groupId: group.id, token, label: `${token} in ${name}` }} disabled={disabled} handles={handles}>
                        {memberHandle => {
                          const memberHealth = reviewerHealth[token];
                          const isPaused = Number(memberHealth?.pausedUntil) > now;
                          const memberFailures = Number(memberHealth?.failureCount) || 0;
                          const failureLabel = `${memberFailures} failure${memberFailures === 1 ? '' : 's'}`;
                          const statusText = isPaused
                            ? `Paused until ${formatDateTime(memberHealth.pausedUntil)}${memberFailures > 0 ? ` · ${failureLabel}` : ''}`
                            : memberFailures > 0 ? failureLabel : null;
                          return (
                            <div className="min-w-0 border-t border-port-border/40 first:border-t-0 py-1">
                              <div className="flex flex-wrap items-center gap-2">
                                {memberHandle}
                                <label htmlFor={`${id}-${group.id}-${token}-tier`} className="text-xs text-gray-500">Tier</label>
                                <select id={`${id}-${group.id}-${token}-tier`} aria-label={`Tier for ${token} in ${name}`} value={group.id} disabled={disabled}
                                  onChange={event => moveMember(group.id, token, event.target.value)} className="min-w-0 max-w-full min-h-11 pointer-fine:sm:min-h-8 px-1.5 bg-port-bg border border-port-border rounded text-xs text-gray-300">
                                  {groups.map((target, targetIndex) => <option key={target.id} value={target.id}>{tierName(targetIndex)}</option>)}
                                </select>
                                {statusText && <Pill tone={isPaused ? 'warning' : 'muted'} size="xs">{statusText}</Pill>}
                              </div>
                              {row}
                            </div>
                          );
                        }}
                      </DraggableReviewItem>}
                    />
                  </div>}
                </section>}
              </DraggableReviewItem>
            </li>;
          })}
        </ol>
      </DndContext>
      {!allReviewers.length && <p className="text-xs text-gray-400">AI review is disabled. Forge reviewers below are preserved.</p>}
      <button type="button" disabled={disabled} title="Empty tiers are drafts and are dropped when you save."
        className="w-full min-h-11 pointer-fine:sm:min-h-9 flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-port-border text-sm text-gray-400 hover:text-port-accent hover:border-port-accent disabled:opacity-40"
        onClick={() => {
          const tierId = `${id}-tier-${serial.current++}`;
          changeGroups([...groups, { id: tierId, reviewers: [] }], 'Empty tier added. Empty tiers are dropped when you save.');
        }}><Plus size={14} />Add tier</button>
      <p role="status" className="text-xs text-gray-400 min-h-4">{announcement}</p>
      <section aria-label="Forge reviewers and run options" className="rounded-lg border border-port-border bg-port-card p-3 space-y-2">
        <Heading className="font-semibold text-sm text-white">Forge reviewers and run options</Heading>
        <p className="text-xs text-gray-500">These apply whichever tier runs.</p>
        <ReviewerPicker {...pickerProps} reviewers={allReviewers} onChange={onChange} disabled={disabled} showReviewers={false} />
      </section>
    </div>
  );
}
