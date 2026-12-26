import ProgressBar from '../ui/ProgressBar.jsx';
import { useState, useMemo, useCallback } from 'react';
import { Link, useNavigate, useSearchParams } from '../../lib/router/index.js';
import {
  ChevronRight, ChevronDown, Plus, GripVertical, Tag, Link2, Crown, Star, Wand2, AlertTriangle, Minus, Circle
} from '../icons';
import toast from '../ui/Toast';
import { DndContext, DragOverlay, KeyboardSensor, PointerSensor, useSensor, useSensors, useDraggable, useDroppable } from '../../lib/dnd/index.js';
import { createFreeDroppableKeyboardCoordinates, keyboardAwareCollisionDetection } from '../../lib/dndKeyboardCoordinates';
import ReorderControls, { ReorderLiveRegion, useReorderFeedback } from '../ui/ReorderControls.jsx';
import { updateGoal } from '../../services/apiGoals.js';
import GoalEvidence from './GoalEvidence';
import GoalDetailPanel from './GoalDetailPanel';
import {
  CATEGORY_CONFIG, HORIZON_OPTIONS, GOAL_TYPE_CONFIG, DEFAULT_NEW_GOAL,
  GOALS_LIST_PATH, NEW_GOAL_PARAM, goalDetailPath, restingGoalLabel
} from './goalConstants';
import OrganizePanel from './OrganizePanel';
import { useGoalOrganize, useGoalCreate } from '../../hooks/useGoalOrganize';
import SearchField from '../ui/SearchField';
import useDraftExit from '../../hooks/useDraftExit.js';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import useSearchQuery from '../../hooks/useSearchQuery';
import EmptyState from '../EmptyState';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { pickedSelection } from '../../lib/providers/providerModels';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';

// Arrow keys step row-to-row through the tree instead of nudging the drag 25px
// at a time. The dragged goal's own row is skipped: it IS a drop target (every
// row is), but dropping a goal onto itself is a no-op `handleDragEnd` discards.
const goalsKeyboardCoordinates = createFreeDroppableKeyboardCoordinates({
  isSkipped: ({ data, active }) => Boolean(data?.goal?.id) && data.goal.id === active?.data?.current?.goal?.id,
});

function urgencyIndicator(urgency) {
  if (urgency == null) return null;
  const [Icon, color] = urgency >= 0.7 ? [AlertTriangle, 'text-red-400']
    : urgency >= 0.4 ? [Minus, 'text-yellow-400']
      : [Circle, 'text-port-success'];
  const label = `${Math.round(urgency * 100)}% urgency`;
  return (
    <span className="shrink-0" title={label}>
      <Icon className={`w-3 h-3 ${color}`} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function GoalRowContent({ goal, isDragOverlay }) {
  const cat = CATEGORY_CONFIG[goal.category] || CATEGORY_CONFIG.mastery;
  const CatIcon = cat.icon;
  return (
    <div className={`flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-2 ${
      isDragOverlay ? 'bg-port-card border border-port-accent/50 rounded-lg shadow-lg' : ''
    }`}>
      <div className={`p-1 rounded ${cat.bg} shrink-0`}>
        <CatIcon className={`w-3.5 h-3.5 ${cat.color}`} />
      </div>
      <span className="text-sm text-white truncate flex-1 min-w-0">{goal.title}</span>
      {goal.goalType && goal.goalType !== 'standard' && (
        <span className={`shrink-0 text-xs px-1.5 py-0.5 rounded ${GOAL_TYPE_CONFIG[goal.goalType]?.bg} ${GOAL_TYPE_CONFIG[goal.goalType]?.color}`}>
          {goal.goalType === 'apex' ? <Crown className="w-3 h-3 inline mr-0.5" /> : <Star className="w-3 h-3 inline mr-0.5" />}
          <span className="hidden sm:inline">{GOAL_TYPE_CONFIG[goal.goalType]?.label}</span>
        </span>
      )}
      <span className="text-xs text-gray-500 shrink-0 px-1 sm:px-1.5 py-0.5 rounded bg-gray-800">
        {HORIZON_OPTIONS.find(h => h.value === goal.horizon)?.label}
      </span>
    </div>
  );
}

function collectDescendantIds(goal, out = new Set()) {
  for (const child of goal.children || []) {
    out.add(child.id);
    collectDescendantIds(child, out);
  }
  return out;
}

function GoalRow({ goal, evidence, depth, expandedIds, onToggle, onSelect, selectedId, onAddChild, draggedId, allGoals, onReparent, registerControl }) {
  const cat = CATEGORY_CONFIG[goal.category] || CATEGORY_CONFIG.mastery;
  const CatIcon = cat.icon;
  const expanded = expandedIds.has(goal.id);
  const hasChildren = goal.children?.length > 0;
  const isSelected = selectedId === goal.id;
  const isDragging = draggedId === goal.id;
  const restingLabel = restingGoalLabel(goal);

  const { attributes, listeners, setNodeRef: setDragRef } = useDraggable({
    id: `drag-${goal.id}`,
    data: { goal }
  });

  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: `drop-${goal.id}`,
    data: { goal }
  });

  const parentDestinations = useMemo(() => {
    const blocked = collectDescendantIds(goal);
    blocked.add(goal.id);
    const items = [
      {
        id: 'root',
        label: 'Top level (root)',
        disabled: !goal.parentId,
        onSelect: () => onReparent(goal, null, null),
      },
    ];
    for (const candidate of allGoals || []) {
      if (blocked.has(candidate.id)) continue;
      items.push({
        id: candidate.id,
        label: candidate.title,
        disabled: goal.parentId === candidate.id,
        onSelect: () => onReparent(goal, candidate.id, candidate.title),
      });
    }
    return items;
  }, [goal, allGoals, onReparent]);

  return (
    <>
      <div
        ref={(node) => { setDragRef(node); setDropRef(node); }}
        className={`py-2 pr-2 pl-[calc(8px+var(--goal-depth)*4px)] @xl/goal-list:pl-[calc(8px+var(--goal-depth)*16px)] transition-colors border-b border-port-border/50 ${
          isSelected ? 'bg-port-accent/10' : ''
        } ${isOver && !isDragging ? 'bg-port-accent/20 border-port-accent' : 'hover:bg-port-border/30'} ${
          isDragging ? 'opacity-30' : ''
        }`}
        style={{ '--goal-depth': Math.min(depth, 4) }}
      >
        <div className="flex flex-wrap @sm/goal-list:flex-nowrap items-center gap-x-1 gap-y-0 @md/goal-list:gap-x-1.5 @xl/goal-list:gap-x-2">
          {/* the drag handle's `attributes` make this a focusable role="button", so it
              needs a name of its own — otherwise it is announced as an unlabeled
              button sitting in front of every goal in the tree. */}
          <div
            className="shrink-0 cursor-grab active:cursor-grabbing touch-none hidden sm:@md/goal-list:block"
            aria-label={`Reparent ${goal.title}`}
            {...attributes}
            {...listeners}
          >
            <GripVertical className="w-3.5 h-3.5 text-gray-600 hover:text-gray-400" />
          </div>

          {hasChildren ? (
            <button
              type="button"
              onClick={() => onToggle(goal.id)}
              aria-expanded={expanded}
              aria-label={`${expanded ? 'Collapse' : 'Expand'} ${goal.title}`}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-gray-500 hover:text-white shrink-0"
              title={expanded ? 'Collapse' : 'Expand'}
            >
              {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
          ) : (
            <div className="w-[44px] shrink-0" />
          )}

          <button
            type="button"
            onClick={() => onSelect(goal)}
            aria-current={isSelected ? 'true' : undefined}
            className="flex flex-1 basis-[calc(100%-56px)] @sm/goal-list:basis-0 items-center gap-1 @md/goal-list:gap-1.5 @xl/goal-list:gap-2 min-w-0 min-h-[44px] text-left cursor-pointer"
          >
            <span className={`p-1 rounded ${cat.bg} shrink-0`}>
              <CatIcon className={`w-3.5 h-3.5 ${cat.color}`} />
            </span>

            <span className={`text-sm truncate flex-1 min-w-0 ${restingLabel ? 'text-port-text-muted' : 'text-port-text'}`}>{goal.title}</span>

            {restingLabel && (
              <span className="shrink-0 text-xs text-port-text-muted px-1.5 py-0.5 rounded border border-port-border">{restingLabel}</span>
            )}

            {goal.goalType && goal.goalType !== 'standard' && (
              <span className={`shrink-0 text-xs px-1.5 py-0.5 rounded ${GOAL_TYPE_CONFIG[goal.goalType]?.bg} ${GOAL_TYPE_CONFIG[goal.goalType]?.color}`}>
                {goal.goalType === 'apex' ? <Crown className="w-3 h-3 inline mr-0.5" /> : <Star className="w-3 h-3 inline mr-0.5" />}
                <span className="hidden @2xl/goal-list:inline">{GOAL_TYPE_CONFIG[goal.goalType]?.label}</span>
              </span>
            )}

            {(goal.progress > 0 || goal.todos?.length > 0) && (
              <span className="hidden @2xl/goal-list:flex shrink-0 items-center gap-1 text-xs text-gray-500">
                <ProgressBar
                  percent={goal.progress ?? 0}
                  label={`${goal.title} progress`}
                  valueText={`${goal.progress ?? 0}%`}
                  tone={goal.progress >= 100 ? 'success' : goal.progress >= 50 ? 'accent' : 'warning'}
                  track="border"
                  className="min-w-12 max-w-12"
                />
                <span className="w-7 text-right">{goal.progress ?? 0}%</span>
              </span>
            )}

            <span className="hidden @md/goal-list:inline text-xs text-gray-500 shrink-0 px-1.5 py-0.5 rounded bg-gray-800">
              {HORIZON_OPTIONS.find(h => h.value === goal.horizon)?.label}
            </span>

            {urgencyIndicator(goal.urgency)}

            {goal.linkedActivities?.length > 0 && (
              <span className="hidden @2xl/goal-list:flex items-center gap-0.5 text-xs text-gray-500 shrink-0" title={`${goal.linkedActivities.length} linked ${goal.linkedActivities.length === 1 ? 'activity' : 'activities'}`}>
                <Link2 className="w-3 h-3" />
                {goal.linkedActivities.length}
              </span>
            )}

            {goal.tags?.length > 0 && (
              <span className="hidden @min-[63rem]/goal-list:flex items-center gap-1 shrink-0">
                {goal.tags.slice(0, 3).map(tag => (
                  <span key={tag} title={tag} className="flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-port-accent/10 text-port-accent text-xs">
                    <Tag className="w-2.5 h-2.5 shrink-0" />
                    <span className="max-w-16 truncate">{tag}</span>
                  </span>
                ))}
                {goal.tags.length > 3 && (
                  <span className="text-xs text-gray-500">+{goal.tags.length - 3}</span>
                )}
              </span>
            )}
          </button>

          {parentDestinations.length > 1 && (
            <ReorderControls
              itemLabel={goal.title}
              destinationsLabel="Move under"
              destinations={parentDestinations}
              controlRef={registerControl(goal.id)}
              className="ml-auto @sm/goal-list:ml-0"
              stopPropagation
            />
          )}

          <button
            type="button"
            onClick={(e) => onAddChild(goal.id, e.currentTarget)}
            aria-label={`Add sub-goal under ${goal.title}`}
            className={`${parentDestinations.length <= 1 ? 'ml-auto @sm/goal-list:ml-0 ' : ''}min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-600 hover:text-port-accent shrink-0`}
            title="Add sub-goal"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        <GoalEvidence evidence={evidence?.[goal.id]} className="pt-1 pl-12 @xl/goal-list:pl-26">
          {!isSelected && (
            <Link to={goalDetailPath(goal.id)} className="inline-flex items-center px-1 text-port-accent hover:underline pointer-coarse:min-h-11">
              Update progress
            </Link>
          )}
        </GoalEvidence>
      </div>

      {hasChildren && expanded && goal.children.map(child => (
        <GoalRow
          key={child.id}
          goal={child}
          evidence={evidence}
          depth={depth + 1}
          expandedIds={expandedIds}
          onToggle={onToggle}
          onSelect={onSelect}
          selectedId={selectedId}
          onAddChild={onAddChild}
          draggedId={draggedId}
          allGoals={allGoals}
          onReparent={onReparent}
          registerControl={registerControl}
        />
      ))}
    </>
  );
}

function RootDropZone() {
  const { setNodeRef, isOver } = useDroppable({ id: 'drop-root', data: { root: true } });
  return (
    <div
      ref={setNodeRef}
      className={`px-4 py-2 text-xs text-center transition-colors ${
        isOver ? 'bg-port-accent/20 text-port-accent' : 'text-gray-600'
      }`}
    >
      {isOver ? 'Drop here to make root goal' : 'Drag goals to reparent them'}
    </div>
  );
}

export default function GoalsListView({ data, onRefresh, selectedGoalId }) {
  const [collapsedIds, setCollapsedIds] = useState(() => new Set());
  const [searchQuery, setSearchQuery] = useSearchQuery();
  const [searchParams] = useSearchParams();
  const [showNewGoal, setShowNewGoal] = useState(() => searchParams.get(NEW_GOAL_PARAM) === '1');
  const newGoalTriggerRef = useSwapFocus(showNewGoal);
  const listRef = useSwapFocus(data?.flat?.length);
  const [newGoal, setNewGoal] = useState({ ...DEFAULT_NEW_GOAL });
  const [quickAdd, setQuickAdd] = useState('');
  const { isCreating, createGoal, quickAddGoal } = useGoalCreate(onRefresh);
  // Opening and closing a goal keeps this view and its form.
  const newGoalDraft = useDraftExit(showNewGoal && !isCreating && Boolean(newGoal.title.trim()), { scopePath: GOALS_LIST_PATH });
  const { organizing, orgSuggestion, applyingOrg, requestOrganize, applySuggestion, dismiss, organizeButtonRef } = useGoalOrganize(onRefresh);
  const [draggedGoal, setDraggedGoal] = useState(null);
  const { announcement, registerControl, announceMove } = useReorderFeedback();
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  const navigate = useNavigate();

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: goalsKeyboardCoordinates }),
  );

  // Which goal is open comes from the route, so the panel is shareable/bookmarkable and
  // survives a reload. `goalsLoaded` keeps "the tree failed to load" distinct from "this
  // id isn't in the tree" — only the latter is a genuine not-found.
  const goalsLoaded = Array.isArray(data?.flat);
  const selectedGoal = selectedGoalId ? (data?.flat?.find(g => g.id === selectedGoalId) ?? null) : null;
  const goalNotFound = Boolean(selectedGoalId) && goalsLoaded && !selectedGoal;

  const closeDetail = useCallback(() => navigate(GOALS_LIST_PATH), [navigate]);

  const parentIds = useMemo(() => {
    const ids = new Set();
    const collect = (goals) => {
      for (const goal of goals) {
        if (goal.children?.length) {
          ids.add(goal.id);
          collect(goal.children);
        }
      }
    };
    collect(data?.roots ?? []);
    return ids;
  }, [data?.roots]);

  // Parents start expanded. Store only user collapses so new tree data cannot reset them.
  const expandedIds = new Set([...parentIds].filter(id => !collapsedIds.has(id)));
  const toggleExpand = (id) => {
    setCollapsedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const filteredRoots = useMemo(() => {
    if (!data?.roots) return [];
    if (!searchQuery) return data.roots;
    const query = searchQuery.toLowerCase();
    const matchesSearch = (goal) => {
      if (goal.title.toLowerCase().includes(query)) return true;
      if (goal.description?.toLowerCase().includes(query)) return true;
      if (goal.tags?.some(t => t.toLowerCase().includes(query))) return true;
      return goal.children?.some(matchesSearch) || false;
    };
    return data.roots.filter(matchesSearch);
  }, [data, searchQuery]);

  // Clicking the open goal closes the panel (unchanged toggle behavior) — expressed as a
  // navigation back to the list index rather than as a state reset.
  const handleSelect = (goal) => {
    navigate(goal.id === selectedGoalId ? GOALS_LIST_PATH : goalDetailPath(goal.id));
  };

  const handleAddChild = (parentId, trigger) => newGoalDraft.leave(() => {
    newGoalTriggerRef.current = trigger;
    setNewGoal({ ...DEFAULT_NEW_GOAL, parentId });
    setShowNewGoal(true);
  });

  const handleCreateGoal = async () => {
    if (await createGoal(newGoal)) {
      setNewGoal({ ...DEFAULT_NEW_GOAL });
      setShowNewGoal(false);
    }
  };

  const handleQuickAdd = async () => {
    if (await quickAddGoal(quickAdd, DEFAULT_NEW_GOAL)) setQuickAdd('');
  };

  const handleOrganize = () => requestOrganize(pickedSelection(selection));

  const handleDragStart = useCallback((event) => {
    setDraggedGoal(event.active.data.current?.goal || null);
  }, []);

  const reparentGoal = useCallback(async (goal, newParentId, targetTitle, { focus = false } = {}) => {
    const normalized = newParentId ?? null;
    if (normalized === goal.id) return;
    if ((goal.parentId ?? null) === normalized) return;

    const result = await updateGoal(goal.id, { parentId: normalized }, { silent: true }).catch(err => {
      toast.error(err?.message || 'Failed to move goal');
      return null;
    });
    if (!result) return;
    const message = `Moved "${goal.title}" ${normalized ? `under "${targetTitle}"` : 'to root'}`;
    toast.success(message);
    announceMove(`${message}.`, focus ? goal.id : null);
    onRefresh();
  }, [onRefresh, announceMove]);

  const handleReparentFromControl = useCallback((goal, newParentId, targetTitle) => {
    reparentGoal(goal, newParentId, targetTitle, { focus: true });
  }, [reparentGoal]);

  const handleDragEnd = useCallback(async (event) => {
    const { active, over } = event;
    setDraggedGoal(null);
    if (!over || !active) return;

    const dragGoal = active.data.current?.goal;
    if (!dragGoal) return;

    const isRoot = over.data.current?.root;
    const dropGoal = over.data.current?.goal;

    // Determine new parentId
    let newParentId = null;
    if (!isRoot && dropGoal) {
      if (dropGoal.id === dragGoal.id) return; // dropped on self
      if (dropGoal.id === dragGoal.parentId) return; // already a child of this parent
      newParentId = dropGoal.id;
    } else {
      if (!dragGoal.parentId) return; // already a root goal
    }

    await reparentGoal(dragGoal, newParentId, dropGoal?.title);
  }, [reparentGoal]);

  const handleDragCancel = useCallback(() => setDraggedGoal(null), []);

  // The default drag announcements read out `drag-<uuid>`. Name the goals the
  // user is reparenting instead, and say which target the drag is currently on.
  const accessibility = useMemo(() => {
    const goalTitle = (node) => node?.data?.current?.goal?.title || 'goal';
    const targetName = (over) => {
      if (!over) return null;
      if (over.data?.current?.root) return 'the top level';
      const title = over.data?.current?.goal?.title;
      return title ? `under "${title}"` : null;
    };
    return {
      announcements: {
        onDragStart: ({ active }) => `Picked up ${goalTitle(active)}. Use the arrow keys to choose a new parent, Space to move it there, or Escape to cancel.`,
        onDragOver: ({ active, over }) => {
          const target = targetName(over);
          return target
            ? `${goalTitle(active)} is over ${target}.`
            : `${goalTitle(active)} is not over a drop target.`;
        },
        onDragEnd: ({ active, over }) => {
          const target = targetName(over);
          return target
            ? `Moved ${goalTitle(active)} ${target}.`
            : `${goalTitle(active)} was dropped outside the tree and did not move.`;
        },
        onDragCancel: ({ active }) => `Cancelled moving ${goalTitle(active)}. It stayed where it was.`,
      },
      screenReaderInstructions: {
        draggable: 'To reparent this goal, press Space or Enter. While moving, use the arrow keys to choose a new parent goal or the top-level drop zone, then press Space to move it there, or Escape to cancel.',
      },
    };
  }, []);

  return (
    <div className="@container/goals h-full flex relative">
      <div className="@container/goal-list flex-1 flex flex-col overflow-hidden min-w-0">
        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 px-3 sm:px-4 py-2 sm:py-3 border-b border-port-border bg-port-card/50">
          <div className="flex-1 min-w-[140px] max-w-xs">
            <SearchField label="Search goals" value={searchQuery} onChange={setSearchQuery} placeholder="Search goals..." results={filteredRoots.length} />
          </div>
          <div className="relative flex-1 min-w-[140px] max-w-xs">
            <Plus className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
            <input
              type="text"
              value={quickAdd}
              onChange={e => setQuickAdd(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleQuickAdd()}
              disabled={isCreating}
              placeholder="Add goal..."
              aria-label="Quick-add a goal"
              className="w-full bg-port-bg border border-port-border rounded-lg pl-8 pr-3 py-1.5 text-sm text-white placeholder-gray-500"
            />
          </div>
          {(data?.flat?.length ?? 0) >= 2 && (
            <div className="flex flex-wrap items-center gap-2 w-full min-w-0 sm:w-auto">
              <DefaultModelRunsOn />
              <button
                ref={organizeButtonRef}
                onClick={handleOrganize}
                disabled={organizing}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg bg-amber-500/20 text-amber-400 hover:bg-amber-500/30 disabled:opacity-50 min-h-[40px] whitespace-nowrap"
                title="AI analyzes your goals, suggests an apex north-star goal, and organizes everything into a hierarchy"
              >
                <Wand2 className={`w-4 h-4 ${organizing ? 'animate-spin' : ''}`} />
                {organizing ? 'Analyzing...' : 'Organize'}
              </button>
            </div>
          )}
          <button
            onClick={() => setCollapsedIds(expandedIds.size > 0 ? parentIds : new Set())}
            className="px-3 py-1.5 text-sm rounded-lg bg-port-border text-gray-300 hover:bg-gray-600 whitespace-nowrap"
          >
            {expandedIds.size > 0 ? 'Collapse' : 'Expand'}
          </button>
        </div>

        {/* New goal form */}
        {showNewGoal && (
          <div className="bg-port-card border-b border-port-border px-3 sm:px-4 py-3 space-y-2">
            <div className="flex items-center gap-2 text-sm text-gray-400">
              <Plus className="w-4 h-4 shrink-0" />
              <span className="truncate">
                {newGoal.parentId
                  ? `New sub-goal under "${data?.flat?.find(g => g.id === newGoal.parentId)?.title}"`
                  : 'New root goal'}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={newGoal.title}
                onChange={e => setNewGoal({ ...newGoal, title: e.target.value })}
                placeholder="Goal title..."
                aria-label="New goal title"
                className="min-w-0 flex-1 basis-48 bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white"
                onKeyDown={e => e.key === 'Enter' && handleCreateGoal()}
                autoFocus
              />
              <div className="flex flex-wrap gap-2 min-w-0">
                <select
                  aria-label="Horizon"
                  value={newGoal.horizon}
                  onChange={e => setNewGoal({ ...newGoal, horizon: e.target.value })}
                  className="min-w-0 max-w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
                >
                  {HORIZON_OPTIONS.map(h => <option key={h.value} value={h.value}>{h.label}</option>)}
                </select>
                <select
                  aria-label="Category"
                  value={newGoal.category}
                  onChange={e => setNewGoal({ ...newGoal, category: e.target.value })}
                  className="min-w-0 max-w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
                >
                  {Object.entries(CATEGORY_CONFIG).map(([k, v]) => (
                    <option key={k} value={k}>{v.label}</option>
                  ))}
                </select>
                <button
                  onClick={handleCreateGoal}
                  disabled={!newGoal.title.trim() || isCreating}
                  className="port-btn port-btn-primary"
                >
                  Create
                </button>
                <button
                  onClick={() => setShowNewGoal(false)}
                  className="port-btn port-btn-secondary"
                >
                  Cancel
                </button>
              </div>
            </div>
            <UnsavedChangesConfirm guard={newGoalDraft.exit} question="Discard the new goal you started?" label="Discard the new goal" onDiscard={newGoalDraft.discard} variant="box" />
          </div>
        )}

        <OrganizePanel
          suggestion={orgSuggestion}
          goals={data?.flat}
          onApply={applySuggestion}
          onClose={dismiss}
          applying={applyingOrg}
        />

        {/* Tree list with drag-and-drop */}
        <DndContext
          sensors={sensors}
          accessibility={accessibility}
          collisionDetection={keyboardAwareCollisionDetection}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <div ref={listRef} role="group" aria-label="Goals" className="flex-1 overflow-y-auto">
            <RootDropZone />
            {filteredRoots.length === 0 ? (
              searchQuery ? (
                <div className="flex flex-col items-center justify-center gap-3 h-full text-gray-500 text-sm">
                  <span>No matching goals found.</span>
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="port-btn port-btn-tint px-3 py-1.5 min-h-[40px] rounded-lg"
                  >
                    Clear search
                  </button>
                </div>
              ) : (
                <EmptyState
                  icon={Crown}
                  title="No goals yet"
                  message="Add a root goal above to get started — or connect your calendar to unlock schedule-aware goals."
                  actionTo="/calendar/config"
                  actionLabel="Connect Calendar"
                />
              )
            ) : (
              filteredRoots.map(root => (
                <GoalRow
                  key={root.id}
                  goal={root}
                  evidence={data?.evidence}
                  depth={0}
                  expandedIds={expandedIds}
                  onToggle={toggleExpand}
                  onSelect={handleSelect}
                  selectedId={selectedGoalId}
                  onAddChild={handleAddChild}
                  draggedId={draggedGoal?.id}
                  allGoals={data?.flat}
                  onReparent={handleReparentFromControl}
                  registerControl={registerControl}
                />
              ))
            )}
          </div>
          <DragOverlay>
            {draggedGoal && <GoalRowContent goal={draggedGoal} isDragOverlay />}
          </DragOverlay>
          <ReorderLiveRegion announcement={announcement} />
        </DndContext>
      </div>

      {/* Detail panel — overlay until the workspace can fit both panes */}
      {(selectedGoal || goalNotFound) && (
        <div className="absolute inset-0 z-20 @min-[900px]/goals:relative @min-[900px]/goals:inset-auto @min-[900px]/goals:z-auto @min-[900px]/goals:w-80 shrink-0">
          {selectedGoal ? (
            <GoalDetailPanel
              key={selectedGoal.id}
              goal={selectedGoal}
              allGoals={data?.flat}
              evidence={data?.evidence?.[selectedGoal.id]}
              onClose={closeDetail}
              onRefresh={onRefresh}
            />
          ) : (
            <div className="w-full bg-port-card border-l border-port-border h-full overflow-y-auto p-4">
              <EmptyState
                icon={AlertTriangle}
                title="Goal not found"
                message="This goal no longer exists — it may have been deleted, or the link is out of date."
                actionTo={GOALS_LIST_PATH}
                actionLabel="Back to goals"
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
