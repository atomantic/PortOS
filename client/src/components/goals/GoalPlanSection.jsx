import {
  ChevronDown, ChevronRight, Wand2, ArrowUp, ArrowDown, Trash2, Plus,
  CalendarPlus, CalendarX, RefreshCw, ListChecks
} from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { plural } from '../../lib/formatters';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { PRIORITY_BADGE } from './goalConstants';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';

// What accepting a proposal does to the goal's current milestones (the server
// keeps completed ones and replaces the rest). Empty when there are none.
function replacementNotice(milestones = []) {
  const done = milestones.filter(m => m.completedAt).length;
  const open = milestones.length - done;
  const stay = done === 1 ? 'stays' : 'stay';
  if (!open) return done ? `Your ${plural(done, 'completed milestone')} ${stay}.` : '';
  const replaces = `Replaces ${plural(open, 'open milestone')}.`;
  return done ? `${replaces} Your ${plural(done, 'completed one')} ${stay}.` : replaces;
}

export default function GoalPlanSection({
  goal, pendingActions, planOpen, setPlanOpen, generatingPhases, handleGeneratePhases,
  proposedPhases, setProposedPhases, handleAcceptPhases,
  decomposing, handleDecompose, proposedDecomposition, setProposedDecomposition,
  handleAcceptDecomposition,
  schedulingBusy, handleSchedule, handleReschedule, handleRemoveSchedule
}) {
  const planRef = useSwapFocus(Boolean(proposedPhases));
  const tasksRef = useSwapFocus(Boolean(proposedDecomposition));
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const notice = replacementNotice(goal.milestones);
  return (
    <div>
      <button
        type="button"
        aria-expanded={planOpen}
        onClick={() => setPlanOpen(!planOpen)}
        className="flex items-center gap-1 text-xs font-medium text-gray-400 hover:text-white w-full"
      >
        {planOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        <Wand2 className="w-3.5 h-3.5" />
        <span>Plan</span>
      </button>
      {planOpen && (
        <div className="mt-2 space-y-2">
          <button
            ref={planRef}
            onClick={proposedPhases?.length ? () => requestDelete('phases') : handleGeneratePhases}
            disabled={!goal.targetDate || generatingPhases}
            className="port-btn port-btn-tint w-full px-3 py-1.5 text-xs rounded disabled:opacity-50 flex items-center justify-center gap-1"
          >
            <Wand2 className="w-3 h-3" />
            {generatingPhases ? 'Generating...' : 'Generate Plan'}
          </button>
          {proposedPhases?.length > 0 && isConfirming('phases') && (
            <InlineConfirmRow
              stacked
              tone="warning"
              question="Replace the proposal below? It is not accepted yet, and your changes to it are lost."
              confirmText="Replace it"
              cancelText="Keep it"
              onConfirm={() => confirmDelete(() => handleGeneratePhases())}
              onCancel={cancelDelete}
            />
          )}
          <DefaultModelRunsOn />
          {!goal.targetDate && (
            <p className="text-[10px] text-gray-600">Set a target date first to generate phases</p>
          )}
          {proposedPhases && (
            <div className="space-y-1.5">
              <p className="text-[10px] text-gray-500">{proposedPhases.length} phases proposed</p>
              {notice && <p className="text-[10px] text-port-warning">{notice}</p>}
              {proposedPhases.map((phase, idx) => (
                <div key={phase._key ?? idx} className="p-2 rounded bg-port-bg border border-port-border space-y-1">
                  <div className="space-y-1">
                    <input
                      type="text"
                      value={phase.title}
                      onChange={e => {
                        const next = [...proposedPhases];
                        next[idx] = { ...next[idx], title: e.target.value };
                        setProposedPhases(next);
                      }}
                      aria-label={`Phase ${idx + 1} title`}
                      className="w-full bg-port-card border border-port-border rounded px-2 py-0.5 text-xs text-white"
                    />
                    <input
                      type="text"
                      value={phase.description || ''}
                      onChange={e => {
                        const next = [...proposedPhases];
                        next[idx] = { ...next[idx], description: e.target.value };
                        setProposedPhases(next);
                      }}
                      placeholder="Description..."
                      aria-label={`Phase ${idx + 1} description`}
                      className="w-full bg-port-card border border-port-border rounded px-2 py-0.5 text-xs text-gray-400"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-3.5">
                      <button
                        onClick={() => {
                          if (idx === 0) return;
                          const next = [...proposedPhases];
                          [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                          setProposedPhases(next.map((p, i) => ({ ...p, order: i })));
                        }}
                        disabled={idx === 0}
                        aria-label={`Move phase ${idx + 1} up`}
                        className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-600 hover:text-white disabled:opacity-30"
                      >
                        <ArrowUp className="w-2.5 h-2.5" />
                      </button>
                      <button
                        onClick={() => {
                          if (idx === proposedPhases.length - 1) return;
                          const next = [...proposedPhases];
                          [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                          setProposedPhases(next.map((p, i) => ({ ...p, order: i })));
                        }}
                        disabled={idx === proposedPhases.length - 1}
                        aria-label={`Move phase ${idx + 1} down`}
                        className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-600 hover:text-white disabled:opacity-30"
                      >
                        <ArrowDown className="w-2.5 h-2.5" />
                      </button>
                    </div>
                    <input
                      type="date"
                      value={phase.targetDate}
                      onChange={e => {
                        const next = [...proposedPhases];
                        next[idx] = { ...next[idx], targetDate: e.target.value };
                        setProposedPhases(next);
                      }}
                      aria-label={`Phase ${idx + 1} target date`}
                      className="min-w-0 max-w-full bg-port-card border border-port-border rounded px-1 py-0.5 text-[10px] text-white"
                    />
                    <button
                      onClick={() => setProposedPhases(proposedPhases.filter((_, i) => i !== idx).map((p, i) => ({ ...p, order: i })))}
                      aria-label={`Delete phase ${idx + 1}`}
                      className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-600 hover:text-red-400"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
              <button
                onClick={() => setProposedPhases([...proposedPhases, { _key: `phase-new-${Date.now()}-${proposedPhases.length}`, title: '', description: '', targetDate: goal.targetDate, order: proposedPhases.length }])}
                className="text-xs text-port-accent hover:text-port-accent/80 flex items-center gap-1"
              >
                <Plus className="w-3 h-3" /> Add phase
              </button>
              <div className="flex gap-2">
                <button
                  onClick={handleAcceptPhases}
                  disabled={pendingActions.has('accept-phases')}
                  className="port-studio-btn port-studio-btn-primary"
                >
                  Accept Plan
                </button>
                <button
                  onClick={() => setProposedPhases(null)}
                  className="px-3 py-1.5 text-xs rounded bg-port-border text-gray-300"
                >
                  Discard
                </button>
              </div>
            </div>
          )}

          {/* Decompose — milestones pre-populated with tasks */}
          <button
            ref={tasksRef}
            onClick={proposedDecomposition?.length ? () => requestDelete('decomposition') : handleDecompose}
            disabled={decomposing}
            className="w-full px-3 py-1.5 text-xs rounded bg-port-accent-2/20 text-port-accent-2 disabled:opacity-50 flex items-center justify-center gap-1"
          >
            <ListChecks className="w-3 h-3" />
            {decomposing ? 'Decomposing...' : 'Decompose into Tasks'}
          </button>
          {proposedDecomposition?.length > 0 && isConfirming('decomposition') && (
            <InlineConfirmRow
              stacked
              tone="warning"
              question="Replace the proposal below? It is not accepted yet, and your changes to it are lost."
              confirmText="Replace it"
              cancelText="Keep it"
              onConfirm={() => confirmDelete(() => handleDecompose())}
              onCancel={cancelDelete}
            />
          )}
          <DefaultModelRunsOn />
          {proposedDecomposition && (
            <div className="space-y-1.5">
              <p className="text-[10px] text-gray-500">{proposedDecomposition.length} milestones proposed</p>
              {notice && <p className="text-[10px] text-port-warning">{notice}</p>}
              {proposedDecomposition.map((ms, idx) => (
                <div key={ms._key ?? idx} className="p-2 rounded bg-port-bg border border-port-border space-y-1.5">
                  <div className="flex items-start gap-2">
                    <div className="flex flex-col gap-3.5 pt-0.5">
                      <button
                        onClick={() => {
                          if (idx === 0) return;
                          const next = [...proposedDecomposition];
                          [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                          setProposedDecomposition(next.map((m, i) => ({ ...m, order: i })));
                        }}
                        disabled={idx === 0}
                        aria-label={`Move milestone ${idx + 1} up`}
                        className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-600 hover:text-white disabled:opacity-30"
                      >
                        <ArrowUp className="w-2.5 h-2.5" />
                      </button>
                      <button
                        onClick={() => {
                          if (idx === proposedDecomposition.length - 1) return;
                          const next = [...proposedDecomposition];
                          [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                          setProposedDecomposition(next.map((m, i) => ({ ...m, order: i })));
                        }}
                        disabled={idx === proposedDecomposition.length - 1}
                        aria-label={`Move milestone ${idx + 1} down`}
                        className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-600 hover:text-white disabled:opacity-30"
                      >
                        <ArrowDown className="w-2.5 h-2.5" />
                      </button>
                    </div>
                    <div className="flex-1 min-w-0">
                      <input
                        type="text"
                        value={ms.title}
                        onChange={e => {
                          const next = [...proposedDecomposition];
                          next[idx] = { ...next[idx], title: e.target.value };
                          setProposedDecomposition(next);
                        }}
                        aria-label={`Milestone ${idx + 1} title`}
                        className="w-full bg-port-card border border-port-border rounded px-2 py-0.5 text-xs text-white"
                      />
                      <input
                        type="text"
                        value={ms.description || ''}
                        onChange={e => {
                          const next = [...proposedDecomposition];
                          next[idx] = { ...next[idx], description: e.target.value };
                          setProposedDecomposition(next);
                        }}
                        placeholder="Description..."
                        aria-label={`Milestone ${idx + 1} description`}
                        className="w-full bg-port-card border border-port-border rounded px-2 py-0.5 text-xs text-gray-400 mt-0.5"
                      />
                      <input
                        type="date"
                        value={ms.targetDate}
                        onChange={e => {
                          const next = [...proposedDecomposition];
                          next[idx] = { ...next[idx], targetDate: e.target.value };
                          setProposedDecomposition(next);
                        }}
                        aria-label={`Milestone ${idx + 1} target date`}
                        className="min-w-0 max-w-full bg-port-card border border-port-border rounded px-1 py-0.5 text-[10px] text-port-text mt-1"
                      />
                    </div>
                    <button
                      onClick={() => setProposedDecomposition(proposedDecomposition.filter((_, i) => i !== idx).map((m, i) => ({ ...m, order: i })))}
                      aria-label={`Delete milestone ${idx + 1}`}
                      className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-600 hover:text-red-400 pt-0.5"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                  {ms.tasks?.length > 0 && (
                    <div className="pl-5 space-y-0.5">
                      {ms.tasks.map((task, tIdx) => (
                        <div key={tIdx} className="flex items-center gap-1.5 text-[11px] text-gray-300">
                          <span className="flex-1 min-w-0 truncate">{task.title}</span>
                          {task.estimateMinutes != null && (
                            <span className="text-gray-600 shrink-0">{task.estimateMinutes}m</span>
                          )}
                          <span className={`shrink-0 px-1 rounded ${PRIORITY_BADGE[task.priority] || PRIORITY_BADGE.medium}`}>
                            {task.priority || 'medium'}
                          </span>
                          <button
                            onClick={() => {
                              const next = [...proposedDecomposition];
                              next[idx] = { ...next[idx], tasks: ms.tasks.filter((_, i) => i !== tIdx) };
                              setProposedDecomposition(next);
                            }}
                            aria-label={`Delete task ${tIdx + 1} in milestone ${idx + 1}: ${task.title}`}
                            className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-600 hover:text-red-400 shrink-0"
                          >
                            <Trash2 className="w-2.5 h-2.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              <div className="flex gap-2">
                <button
                  onClick={handleAcceptDecomposition}
                  disabled={pendingActions.has('accept-decomposition')}
                  className="port-studio-btn port-studio-btn-primary"
                >
                  Accept Tasks
                </button>
                <button
                  onClick={() => setProposedDecomposition(null)}
                  className="px-3 py-1.5 text-xs rounded bg-port-border text-gray-300"
                >
                  Discard
                </button>
              </div>
            </div>
          )}

          {/* Schedule Controls */}
          {(goal.scheduledEvents?.length > 0 || (goal.milestones?.length > 0 && goal.timeBlockConfig)) && (
            <div className="pt-2 border-t border-port-border space-y-2">
              <div className="text-[10px] text-gray-500">
                <CalendarPlus className="w-3 h-3 inline mr-1" />
                {goal.scheduledEvents?.length
                  ? `${plural(goal.scheduledEvents.length, 'event')} scheduled`
                  : 'No events scheduled'}
              </div>
              {!goal.scheduledEvents?.length ? (
                <button
                  onClick={handleSchedule}
                  disabled={schedulingBusy}
                  className="w-full px-3 py-1.5 text-xs rounded bg-port-success/20 text-port-success disabled:opacity-50 flex items-center justify-center gap-1"
                >
                  <CalendarPlus className="w-3 h-3" />
                  {schedulingBusy ? 'Scheduling...' : 'Schedule Time Blocks'}
                </button>
              ) : (
                <div className="flex gap-1">
                  {/* Reschedule takes the blocks out first, so without these two it would only remove them. */}
                  {goal.timeBlockConfig && goal.targetDate && (
                    <button
                      onClick={handleReschedule}
                      disabled={schedulingBusy}
                      className="port-studio-btn port-btn-tint flex-1 px-2 py-1 text-xs rounded disabled:opacity-50 flex items-center justify-center gap-1"
                    >
                      <RefreshCw className="w-3 h-3" />
                      Reschedule
                    </button>
                  )}
                  <button
                    onClick={() => requestDelete('schedule')}
                    disabled={schedulingBusy}
                    className="px-2 py-1 text-xs rounded bg-red-500/20 text-red-400 disabled:opacity-50 flex items-center justify-center gap-1"
                  >
                    <CalendarX className="w-3 h-3" />
                    Remove
                  </button>
                </div>
              )}
              {isConfirming('schedule') && (
                <InlineConfirmRow
                  question="Remove all scheduled time blocks for this goal?"
                  confirmText="Remove"
                  confirmTitle="Confirm remove schedule"
                  cancelTitle="Cancel remove schedule"
                  onConfirm={() => confirmDelete(() => handleRemoveSchedule())}
                  onCancel={cancelDelete}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
