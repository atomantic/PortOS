import { useEffect, useState } from 'react';
import {
  DEFAULT_QUIET_START_MINUTES, QUIET_START_MINUTES_MAX, QUIET_START_MINUTES_MIN, QUIET_START_TASK_TYPES, quietStartMinutes
} from '../../../../../../server/lib/cos/quietStart.js';
import useFieldDraft, { refuseFailed } from '../../../../hooks/useFieldDraft';

// The editor's own name for On Demand with a quiet time; the server stores the minutes.
export const QUIET_START_CHOICE = 'when-agents-done';

// Edit state and write handlers for a task type's own schedule (pause, cadence,
// perpetual, recheck). Shared by the Schedule drawer and the Workflow timeline
// editor so both write the same fields with the same rules. `runUpdate(patch)`
// persists one patch and resolves `false` (or rejects) when the save failed.
export default function useTaskScheduleEdit({ taskType, config, runUpdate }) {
  const quietMinutes = quietStartMinutes(config);
  const savedType = quietMinutes !== null ? QUIET_START_CHOICE : config.type;
  const [selectedType, setSelectedType] = useState(savedType);
  const [cronEditing, setCronEditing] = useState(false);
  const [recheckEditing, setRecheckEditing] = useState(false);
  const [cronDirty, setCronDirty] = useState(false);
  const [recheckDirty, setRecheckDirty] = useState(false);

  useEffect(() => {
    setSelectedType(savedType);
  }, [savedType]);

  const quietDraft = useFieldDraft(quietMinutes, (text) => {
    const minutes = Math.round(Number(text));
    if (!text || !Number.isFinite(minutes)) return;
    return refuseFailed(runUpdate({ quietStartMinutes: Math.min(QUIET_START_MINUTES_MAX, Math.max(QUIET_START_MINUTES_MIN, minutes)) }));
  });

  const handleTypeChange = async (newType) => {
    if (newType === 'cron') {
      // Open the editor rather than saving: the cadence isn't chosen until an
      // expression is committed (handleCronSave writes both fields together).
      setCronEditing(true);
      setSelectedType('cron');
      return;
    }
    setCronEditing(false);
    setSelectedType(newType);
    const quietTime = newType === QUIET_START_CHOICE ? { quietStartMinutes: DEFAULT_QUIET_START_MINUTES }
      : quietMinutes !== null ? { quietStartMinutes: null } : {};
    const ok = await runUpdate({ type: 'on-demand', cronExpression: null, autoStart: false, ...quietTime }).catch(() => false);
    if (ok === false) setSelectedType(savedType);
  };

  // Perpetual is orthogonal to the cadence — toggling it never touches `type`,
  // so a Scheduled task keeps its expression and an On-Demand one stays manual.
  // No local optimistic state to roll back, so this awaits bare like
  // handleToggleEnabled rather than attaching its own rejection handler.
  const handlePerpetualToggle = () => runUpdate({
    perpetual: !config.perpetual,
    ...(config.type === 'on-demand' && !config.perpetual ? { autoStart: config.autoStart ?? false } : {}),
  });

  const handleAutoStartChange = (autoStart) => runUpdate({ autoStart }).catch(() => {});

  const handleCronSave = async (expr) => {
    const ok = await runUpdate({ type: 'cron', cronExpression: expr }).catch(() => false);
    if (ok !== false) setCronEditing(false);
  };

  const handleCronCancel = () => {
    setCronEditing(false);
    setSelectedType(savedType);
  };

  const handleRecheckCronSave = async (expr) => {
    const ok = await runUpdate({ recheckCron: expr }).catch(() => false);
    if (ok !== false) setRecheckEditing(false);
  };

  // recheckCron has no empty CronInput state, so "back to the default
  // interval-based recheck" is its own action (null clears the override).
  const handleRecheckReset = async () => {
    const ok = await runUpdate({ recheckCron: null }).catch(() => false);
    if (ok !== false) setRecheckEditing(false);
  };

  const isPaused = !config.enabled;
  const handleToggleEnabled = () => runUpdate({ enabled: isPaused });

  return {
    selectedType,
    offersQuietStart: QUIET_START_TASK_TYPES.has(taskType) || quietMinutes !== null,
    quietDraft,
    cronEditing,
    setCronEditing,
    setCronDirty,
    recheckEditing,
    setRecheckEditing,
    setRecheckDirty,
    isPaused,
    rechecksOnDemand: config.perpetual && selectedType === 'on-demand' && config.autoStart !== false,
    hasUnsavedSchedule: selectedType !== savedType || cronDirty || recheckDirty || quietDraft.isDirty,
    handleTypeChange,
    handlePerpetualToggle,
    handleAutoStartChange,
    handleCronSave,
    handleCronCancel,
    handleRecheckCronSave,
    handleRecheckReset,
    handleToggleEnabled,
  };
}
