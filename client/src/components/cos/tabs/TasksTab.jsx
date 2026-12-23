import ListLoadError from '../../ui/ListLoadError';
import { cardRecordLabels, taskCardLabel } from '../cardRecordLabels';
import { usePagedCollection } from '../../../hooks/usePagedCollection';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter';
import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { useLocation, useSearchParams } from '../../../lib/router/index.js';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import { ChevronDown, ChevronRight } from '../../icons';
import toast from '../../ui/Toast';
import {
  DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors,
  arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy,
} from '../../../lib/dnd/index.js';
import { getCosTasks, reorderCosTasks } from '../../../services/apiAgents.js';
import ReorderControls, { ReorderLiveRegion, useReorderFeedback } from '../../ui/ReorderControls.jsx';
import TaskItem, { taskRowId } from './TaskItem';
import SortableTaskItem from './SortableTaskItem';
import TaskAddForm from '../TaskAddForm';
import { MicroGlyph, SchematicLabel } from '../../micrographics';
import useAssignableInstances from '../../../hooks/useAssignableInstances';
import { formatCount } from '../../../lib/formatters';
import { createTaskQueueContext, groupBySection } from './taskQueueSection';
import BrailleSpinner from '../../BrailleSpinner';
import ImprovementQueuePauses from './ImprovementQueuePauses.jsx';

// Maps a task-section status → micrographic glyph spec. Animation only on
// states where motion communicates real work happening (running tasks).
const SECTION_GLYPH = {
  pending:    { variant: 'pulse-dot',   state: 'warn',    animated: false },
  active:     { variant: 'scan',        state: 'accent',  animated: true  },
  unconfirmed:{ variant: 'warning-tri', state: 'warn',    animated: false },
  challenged: { variant: 'warning-tri', state: 'warn',    animated: false },
  blocked:    { variant: 'warning-tri', state: 'error',   animated: false },
  completed:  { variant: 'check-tick',  state: 'success', animated: false },
};

function SectionGlyph({ status }) {
  const spec = SECTION_GLYPH[status];
  if (!spec) return null;
  return <MicroGlyph variant={spec.variant} state={spec.state} animated={spec.animated} size={13} />;
}

const SECTION_LABELS = { pending: 'Pending', active: 'Active', unconfirmed: 'Activity unconfirmed', challenged: 'Challenged', blocked: 'Blocked', completed: 'Completed' };
const SECTION_STYLES = {
  pending: { text: 'text-port-warning', background: 'bg-port-warning/10' },
  active: { text: 'text-port-accent', background: 'bg-port-accent/10' },
  unconfirmed: { text: 'text-port-warning', background: 'bg-port-warning/10' },
  challenged: { text: 'text-port-warning', background: 'bg-port-warning/10' },
  blocked: { text: 'text-port-error', background: 'bg-port-error/10' },
  completed: { text: 'text-port-success', background: 'bg-port-success/10' },
};

function QueueSectionHeader({ section, count, expanded, onToggle }) {
  const style = SECTION_STYLES[section];
  const label = <span className={`text-sm font-medium ${style.text} flex items-center gap-2`}>
    {section === 'completed' && (expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />)}
    <SectionGlyph status={section} />
    {SECTION_LABELS[section]} ({count})
  </span>;
  return <div className={`bg-port-card border border-port-border rounded-lg ${style.background}`}>
    {section === 'completed' ? <button type="button" onClick={onToggle} aria-expanded={expanded}
      className="w-full px-3 py-2 flex items-center justify-between">{label}</button>
      : <div className="px-3 py-2 flex items-center justify-between">{label}</div>}
  </div>;
}

export default function TasksTab({ completedRevision = 0, tasks, tasksError, onRetryTasks, agents = [], agentsLoaded = true, agentsError = null, liveOutputs = {}, onRefresh, onTaskAdded, onTaskUnblocked, onTaskDeleted, providers, providersLoaded, apps, durations }) {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const focusTaskDescription = searchParams.get('new') === 'task' ? location.key : null;
  const [userTasksLocal, setUserTasksLocal] = useState([]);
  const latestUserTasks = useRef([]);
  const reorderInFlight = useRef(false);
  const { announcement, registerControl, announceMove } = useReorderFeedback();
  const [showCompletedUserTasks, setShowCompletedUserTasks] = useState(false);
  const [showCompletedSystemTasks, setShowCompletedSystemTasks] = useState(false);
  // Task ids whose inline editor holds unsaved edits. Any one of them guards
  // route navigation, so leaving the CoS tab cannot silently drop a draft.
  const [dirtyEditorIds, setDirtyEditorIds] = useState(() => new Set());
  const handleEditorDirtyChange = useCallback((taskId, dirty) => {
    setDirtyEditorIds(prev => {
      if (prev.has(taskId) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(taskId); else next.delete(taskId);
      return next;
    });
  }, []);
  const routeGuard = useUnsavedChangesGuard(dirtyEditorIds.size > 0);
  const fetchUserHistory = useCallback(({ cursor, signal }) => getCosTasks({ view: 'completed', source: 'user', limit: 25, cursor, signal, silent: true }), []);
  const fetchSystemHistory = useCallback(({ cursor, signal }) => getCosTasks({ view: 'completed', source: 'internal', limit: 25, cursor, signal, silent: true }), []);
  const userHistory = usePagedCollection(fetchUserHistory, { enabled: showCompletedUserTasks && tasks.user?.completedCount != null });
  const systemHistory = usePagedCollection(fetchSystemHistory, { enabled: showCompletedSystemTasks && tasks.cos?.completedCount != null });
  const refreshHistory = () => { userHistory.reload(); systemHistory.reload(); onRefresh(); };

  const handleTaskDeleted = useCallback((taskId, taskSource) => {
    if (taskSource !== 'internal' && taskSource !== 'cos') {
      latestUserTasks.current = latestUserTasks.current.filter(t => t.id !== taskId);
      setUserTasksLocal(prev => prev.filter(t => t.id !== taskId));
      userHistory.setItems(prev => prev.filter(t => t.id !== taskId));
    }
    if (taskSource !== 'user') {
      systemHistory.setItems(prev => prev.filter(t => t.id !== taskId));
    }
    onTaskDeleted?.(taskId, taskSource);
  }, [onTaskDeleted, userHistory.setItems, systemHistory.setItems]);
  const historyVersion = useRef({ user: tasks.user?.completedCount, internal: tasks.cos?.completedCount, revision: completedRevision });
  useEffect(() => {
    const previous = historyVersion.current;
    const revisionChanged = previous.revision !== completedRevision;
    if (revisionChanged || previous.user !== tasks.user?.completedCount) userHistory.reload();
    if (revisionChanged || previous.internal !== tasks.cos?.completedCount) systemHistory.reload();
    historyVersion.current = { user: tasks.user?.completedCount, internal: tasks.cos?.completedCount, revision: completedRevision };
  }, [completedRevision, tasks.user?.completedCount, tasks.cos?.completedCount, userHistory.reload, systemHistory.reload]);

  // Fetched once for the whole list (#4520) — every row renders its instance pin
  // from this, so a long backlog never issues one request per task.
  const { instances: assignableInstances, loading: instancesLoading, error: instancesError, refresh: refreshInstances } = useAssignableInstances();

  // Memoize task arrays to prevent unnecessary re-renders
  const userTasks = useMemo(() => [...new Map([...userHistory.items, ...(tasks.user?.tasks || [])].map(task => [task.id, task])).values()], [tasks.user?.tasks, userHistory.items]);
  const cosTasks = useMemo(() => [...new Map([...systemHistory.items, ...(tasks.cos?.tasks || [])].map(task => [task.id, task])).values()], [tasks.cos?.tasks, systemHistory.items]);
  const selectedTaskId = searchParams.get('task');
  const requestedSource = searchParams.get('source');
  const selectedTaskSource = useMemo(() => {
    if (!selectedTaskId) return null;
    if (requestedSource === 'user' || requestedSource === 'internal') return requestedSource;
    if (userTasks.some((task) => task.id === selectedTaskId)) return 'user';
    if (cosTasks.some((task) => task.id === selectedTaskId)) return 'internal';
    return null;
  }, [cosTasks, requestedSource, selectedTaskId, userTasks]);
  const isTaskSelected = (task, source) => (
    task.id === selectedTaskId && source === selectedTaskSource
  );

  // The live agent working each task, keyed by task id — mid-spawn tasks are
  // active, not queued (lib/cos/cosSpawnWindow.js). Settled client-side here rather
  // than trusting the route's `spawning` stamp because this tab also has the
  // socket agent feed, which lands ~400ms ahead of the next task refetch; the
  // map is what lets an Active row offer relaunch without its own agent fetch.
  const selfInstanceId = assignableInstances?.find(instance => instance.isSelf)?.instanceId;
  const queueCtx = useMemo(() => createTaskQueueContext({
    agents, agentsLoaded, agentsError, identity: { selfInstanceId, assignableInstances, instancesError },
  }), [agents, agentsLoaded, agentsError, selfInstanceId, assignableInstances, instancesError]);
  const { runningAgentByTaskId, isSpawning, taskAgent, unconfirmedReason } = queueCtx;

  // One function sorts every task into exactly one section (taskQueueSection.js), so a
  // status can never fall between sections and the header count agrees with this tab.
  const systemSections = useMemo(() => groupBySection(cosTasks, queueCtx), [cosTasks, queueCtx]);
  const userSections = useMemo(() => groupBySection(userTasksLocal, queueCtx), [userTasksLocal, queueCtx]);
  const pendingSystemTasks = systemSections.pending;
  const activeSystemTasks = systemSections.active;
  const unconfirmedSystemTasks = systemSections.unconfirmed;
  const challengedSystemTasks = systemSections.challenged;
  const blockedSystemTasks = systemSections.blocked;
  const completedSystemTasks = systemSections.completed;
  const pendingUserTasksLocal = userSections.pending;
  const activeUserTasksLocal = userSections.active;
  const unconfirmedUserTasksLocal = userSections.unconfirmed;
  const challengedUserTasksLocal = userSections.challenged;
  const blockedUserTasksLocal = userSections.blocked;
  const completedUserTasksLocal = userSections.completed;
  // Memoize sortable item IDs for DndContext (only pending tasks)
  const sortableIds = useMemo(() =>
    pendingUserTasksLocal.filter(t => t.status === 'pending').map(t => t.id),
    [pendingUserTasksLocal]
  );

  // Incoming snapshots replace the optimistic order and stay available for rollback.
  useEffect(() => {
    latestUserTasks.current = userTasks;
    setUserTasksLocal(userTasks);
  }, [userTasks]);

  const focusedSelection = useRef(false);
  useEffect(() => {
    focusedSelection.current = false;
  }, [selectedTaskId, selectedTaskSource]);

  // Queue summary links identify one concrete task. Completed sections are
  // collapsed by default, so open the relevant one before attempting to focus
  // and center the row.
  useEffect(() => {
    if (!selectedTaskId || !selectedTaskSource || focusedSelection.current) return;
    const selected = (selectedTaskSource === 'user' ? userTasks : cosTasks)
      .find((task) => task.id === selectedTaskId);
    if (selected?.status !== 'completed') return;
    if (selectedTaskSource === 'user') setShowCompletedUserTasks(true);
    else setShowCompletedSystemTasks(true);
  }, [cosTasks, selectedTaskId, selectedTaskSource, userTasks]);

  useEffect(() => {
    if (!selectedTaskId || !selectedTaskSource || focusedSelection.current) return;
    const row = document.getElementById(taskRowId(selectedTaskId, selectedTaskSource));
    if (!row) return;
    row.scrollIntoView?.({ block: 'center' });
    row.focus({ preventScroll: true });
    focusedSelection.current = true;
  }, [
    cosTasks,
    selectedTaskId,
    selectedTaskSource,
    showCompletedSystemTasks,
    showCompletedUserTasks,
    userTasksLocal,
  ]);

  // Drag and drop sensors
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  const reorderUserTasks = async (activeId, overId, { announceLabel = null, targetPosition = null, totalCount = null, focusId = null } = {}) => {
    if (reorderInFlight.current || !overId || activeId === overId) return;

    const oldIndex = userTasksLocal.findIndex(t => t.id === activeId);
    const newIndex = userTasksLocal.findIndex(t => t.id === overId);
    if (oldIndex === -1 || newIndex === -1) return;

    reorderInFlight.current = true;
    const previousOrder = latestUserTasks.current;
    const newOrder = arrayMove(userTasksLocal, oldIndex, newIndex);
    setUserTasksLocal(newOrder);
    if (announceLabel && targetPosition != null && totalCount != null) {
      announceMove(`Moved ${announceLabel} to position ${targetPosition} of ${totalCount}.`, focusId);
    }

    try {
      const result = await reorderCosTasks(newOrder.map(t => t.id), { silent: true }).catch(err => {
        toast.error(err.message);
        return null;
      });
      if (result?.success) {
        if (latestUserTasks.current === previousOrder) latestUserTasks.current = newOrder;
        toast.success('Tasks reordered');
        onRefresh();
      } else {
        setUserTasksLocal(latestUserTasks.current);
      }
    } finally {
      reorderInFlight.current = false;
    }
  };

  const handleDragEnd = async (event) => {
    const { active, over } = event;
    if (!over) return;
    await reorderUserTasks(active.id, over.id);
  };

  const handleTaskAdded = useCallback((task, options) => {
    onTaskAdded?.(task, options);
    // Keep the established authoritative refresh for agent/status data. The
    // parent has already inserted the task above, so this can never make a
    // successful submission appear to disappear while the refresh is pending.
    onRefresh();
  }, [onRefresh, onTaskAdded]);

  const taskLabels = cardRecordLabels([...userTasksLocal, ...cosTasks].map(task => [task.id, taskCardLabel(task)]));

  const isUserLoading = tasks?.user == null;
  const isCosLoading = tasks?.cos == null;
  const isQueueLoading = isUserLoading || isCosLoading;
  const showQueueStatus = !isQueueLoading || !tasksError;

  // Keep every row under one keyed parent while its section changes. A
  // cleanup heartbeat can otherwise unmount the editor and discard a draft.
  const renderQueueRows = (isSystem) => {
    const source = isSystem ? 'internal' : 'user';
    const completedCount = isSystem ? tasks.cos?.completedCount : tasks.user?.completedCount;
    const completed = isSystem ? completedSystemTasks : completedUserTasksLocal;
    const expanded = isSystem ? showCompletedSystemTasks : showCompletedUserTasks;
    const history = isSystem ? systemHistory : userHistory;
    const toggleCompleted = isSystem ? () => setShowCompletedSystemTasks(!expanded) : () => setShowCompletedUserTasks(!expanded);
    const sections = [
      ['pending', isSystem ? pendingSystemTasks : pendingUserTasksLocal],
      ['active', isSystem ? activeSystemTasks : activeUserTasksLocal],
      ['unconfirmed', isSystem ? unconfirmedSystemTasks : unconfirmedUserTasksLocal],
      ['challenged', isSystem ? challengedSystemTasks : challengedUserTasksLocal],
      ['blocked', isSystem ? blockedSystemTasks : blockedUserTasksLocal],
      ['completed', completed],
    ];
    const entries = sections.flatMap(([section, rows]) => {
      const count = section === 'completed' ? completedCount ?? rows.length : rows.length;
      if (!count) return [];
      return [{ kind: 'header', section, count }, ...rows.map(task => ({ kind: 'task', section, task })),
        ...(section === 'completed' && expanded && completedCount != null ? [{ kind: 'footer', section }] : [])];
    });
    return <div className="space-y-1.5">{entries.map(entry => {
      if (entry.kind === 'header') return <QueueSectionHeader key={`section:${entry.section}`} section={entry.section}
        count={entry.count} expanded={expanded} onToggle={toggleCompleted} />;
      if (entry.kind === 'footer') return <InfiniteScrollFooter key="history-footer" hasMore={history.hasMore} loading={history.loading}
        error={history.error} onLoadMore={history.loadMore} />;
      const { task, section } = entry;
      const spawning = agentsLoaded && !agentsError && isSpawning(task);
      const agent = section !== 'unconfirmed' && (task.status === 'in_progress' || spawning) ? taskAgent(task) : null;
      const props = { task, recordLabel: taskLabels.get(task.id), agent, spawning, liveOutput: liveOutputs[runningAgentByTaskId.get(task.id)?.id],
        waiting: section === 'pending' && task.status === 'in_progress',
        unconfirmed: section === 'unconfirmed' ? unconfirmedReason(task) : null,
        retryIdentity: section === 'unconfirmed' && agentsLoaded && !agentsError && !selfInstanceId
          && (assignableInstances !== null || instancesError) && task.metadata?.claimedBy && !task.metadata?.preflight?.requestId ? refreshInstances : null,
        retryIdentityLoading: instancesLoading,
        selected: isTaskSelected(task, source), onRefresh: section === 'completed' ? refreshHistory : onRefresh,
        onTaskUnblocked, onTaskDeleted: handleTaskDeleted, onDirtyChange: handleEditorDirtyChange, providers, providersLoaded, durations, apps, instances: assignableInstances };
      const hidden = section === 'completed' && !expanded;
      const isSortablePending = !isSystem && section === 'pending' && task.status === 'pending';
      const sortableIdx = isSortablePending ? sortableIds.indexOf(task.id) : -1;
      const reorderControls = isSortablePending && sortableIds.length > 1 && sortableIdx !== -1 ? (
        <ReorderControls
          key={`reorder:${task.id}`}
          variant="buttons"
          itemLabel={props.recordLabel || task.id}
          canMoveUp={sortableIdx > 0}
          canMoveDown={sortableIdx < sortableIds.length - 1}
          onMoveUp={() => reorderUserTasks(task.id, sortableIds[sortableIdx - 1], {
            announceLabel: props.recordLabel || task.id,
            targetPosition: sortableIdx,
            totalCount: sortableIds.length,
            focusId: task.id,
          })}
          onMoveDown={() => reorderUserTasks(task.id, sortableIds[sortableIdx + 1], {
            announceLabel: props.recordLabel || task.id,
            targetPosition: sortableIdx + 2,
            totalCount: sortableIds.length,
            focusId: task.id,
          })}
          controlRef={registerControl(task.id)}
        />
      ) : null;
      return isSystem
        ? <div key={`task:${task.id}`} data-task-group={section} hidden={hidden}><TaskItem {...props} isSystem /></div>
        : <SortableTaskItem key={`task:${task.id}`} {...props} group={section} hidden={hidden}
          sortable={isSortablePending} reorderControls={reorderControls} />;
    })}</div>;
  };


  return (
    <div className="space-y-6">
      <UnsavedChangesConfirm
        guard={routeGuard}
        question="Discard your unsaved task edits?"
        label="Discard unsaved task edits"
        onDiscard={routeGuard.proceed}
      />
      {/* User Tasks */}
      <div>
        <div className="mb-3">
          <h2 className="text-lg font-semibold text-white">Task queue</h2>
        </div>

        {tasksError && <ListLoadError what="the task queue" error={tasksError} onRetry={onRetryTasks} className="mb-3" />}
        {showQueueStatus && <p className="mb-3 text-sm text-gray-400" aria-label="Queue status">
          {isQueueLoading ? (
            <BrailleSpinner text="Loading task queue…" />
          ) : (
            <>
              {formatCount(pendingUserTasksLocal.length + pendingSystemTasks.length)} pending
              {' · '}{formatCount(activeUserTasksLocal.length + activeSystemTasks.length)} active
              {(unconfirmedUserTasksLocal.length + unconfirmedSystemTasks.length) > 0 && <> · {formatCount(unconfirmedUserTasksLocal.length + unconfirmedSystemTasks.length)} activity unconfirmed</>}
              {(challengedUserTasksLocal.length + challengedSystemTasks.length) > 0 && <> · {formatCount(challengedUserTasksLocal.length + challengedSystemTasks.length)} challenged</>}
              {' · '}{formatCount(blockedUserTasksLocal.length + blockedSystemTasks.length)} blocked
            </>
          )}
        </p>}
        <ImprovementQueuePauses tasks={blockedSystemTasks} apps={apps} onRefresh={onRefresh}
          onTaskUnblocked={onTaskUnblocked} onTaskDeleted={handleTaskDeleted} />
        {/* Compact capture keeps the queue above detailed configuration. */}
        <TaskAddForm queueFirst focusRequest={focusTaskDescription} providers={providers} providersLoaded={providersLoaded} apps={apps} onTaskAdded={handleTaskAdded} />

        {/* User Tasks Sections */}
        {isUserLoading ? !tasksError && (
          <div className="relative bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-400">
            <BrailleSpinner text="Loading task queue…" />
          </div>
        ) : pendingUserTasksLocal.length === 0 && activeUserTasksLocal.length === 0 && unconfirmedUserTasksLocal.length === 0 && challengedUserTasksLocal.length === 0 && blockedUserTasksLocal.length === 0 && (tasks.user?.completedCount ?? completedUserTasksLocal.length) === 0 ? (
          <div className="relative bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-500">
            <SchematicLabel module="USER" status="EMPTY" glyph="bracket-pair" state="idle" variant="tab" />
            No user tasks. Add one above.
          </div>
        ) : (
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
              {renderQueueRows(false)}
            </SortableContext>
            <ReorderLiveRegion announcement={announcement} />
          </DndContext>
        )}
      </div>

      {/* System Tasks */}
      <div>
        <h3 className="text-lg font-semibold text-white mb-3">System Tasks</h3>

        {/* System Tasks Sections */}
        {isCosLoading ? !tasksError && (
          <div className="relative bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-400">
            <BrailleSpinner text="Loading system tasks…" />
          </div>
        ) : pendingSystemTasks.length === 0 && activeSystemTasks.length === 0 && unconfirmedSystemTasks.length === 0 && challengedSystemTasks.length === 0 && blockedSystemTasks.length === 0 && (tasks.cos?.completedCount ?? completedSystemTasks.length) === 0 ? (
          <div className="relative bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-500">
            <SchematicLabel module="COS" status="EMPTY" glyph="bracket-pair" state="idle" variant="tab" />
            No system tasks.
          </div>
        ) : renderQueueRows(true)}
      </div>

    </div>
  );
}
