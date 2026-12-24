/**
 * Hook managing provider/model/effort pins for one CoS scheduled task with optimistic writes and
 * cascading clears when the provider or model changes.
 *
 * Provider/model/effort pins for one CoS scheduled task: optimistic write per change (`'' → null` clears; a provider pick clears model, effort and speed, a model pick clears the effort only when the model has no tiers at all), rollback when
 * `onUpdate` resolves falsy, a `saving` flag to gate "Run Now", plus the derived `availableModels`, `effectiveProviderId`, `defaultProviderLabel`, `defaultModelLabel` and `choiceMissing` a `ProviderModelSelector` needs. Use for any surface that retargets a scheduled task's model.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { isCompositeProviderId } from '../lib/providers/providerRef.js';
import { effortAwareModelOptions, effortSurvivingModel, mergeModelLists } from '../lib/providers/providerModels';
import { resolveEffectiveProvider } from '../lib/providers/providerAssignments';
import { needsOwnProvider, requiresModelChoice } from '../../../server/lib/taskTargetScope.js';

/**
 * Provider / model / effort pins for one CoS scheduled task, shared by the
 * schedule card's quick controls and the config drawer's global controls so a
 * change made in either place goes through the same optimistic-write path.
 *
 * Changes apply optimistically (`'' → null` clears the pin) and roll back to
 * the last persisted values when a write fails. Picking a provider also
 * clears model, effort and any saved speed in the same PUT — a model from the previous provider
 * would not resolve. Picking a model clears the effort in the same PUT only when
 * that model has no effort tiers at all (see `changeModel`).
 *
 * `saving` is the in-flight flag callers must use to gate any action that reads
 * these pins server-side (the "Run Now" button), per the repo's
 * "in-flight saves must gate dependent actions" convention — otherwise the user
 * picks a model and triggers a run before the server has it.
 * @param {object} params
 * @param {string} params.taskType - Task id (e.g. `code-review`).
 * @param {object} params.config - The live task config from the schedule payload.
 * @param {object[]} [params.providers] - Provider records, for resolving the model list.
 * @param {string} [params.activeProviderId] - The install's active provider, which
 *   an unpinned task runs on (see `resolveEffectiveProvider`).
 * @param {function} params.onUpdate - `(taskType, settings) => Promise<boolean>`;
 *   resolving falsy (or rejecting) rolls the local selection back.
 * @returns {{providerId: string, model: string, effort: string, provider: object|undefined,
 *   effectiveProviderId: string, defaultProviderLabel: string, defaultModelLabel: string,
 *   choiceMissing: boolean, availableModels: string[],
 *   saving: boolean, changeProvider: function, changeModel: function, changeEffort: function}}
 */
export function useTaskModelPins({ taskType, config, providers, activeProviderId, onUpdate }) {
  const persisted = useMemo(() => ({
    providerId: config?.providerId || '',
    model: config?.model || '',
    effort: config?.effort || '',
    executionOptions: config?.executionOptions,
  }), [config?.providerId, config?.model, config?.effort, config?.executionOptions]);

  const activeTask = useRef({ type: taskType, synced: persisted, write: null });
  if (activeTask.current.type !== taskType) {
    activeTask.current = { type: taskType, synced: persisted, write: null };
  }
  const task = activeTask.current;
  const [draft, setDraft] = useState({ task, pins: persisted });
  const [busyTask, setBusyTask] = useState(null);
  const pins = draft.task === task ? draft.pins : persisted;
  const saving = busyTask === task;

  useEffect(() => {
    if (busyTask && !saving) {
      setBusyTask(null);
    }
    if (saving || task.synced === persisted) return;
    task.synced = persisted;
    setDraft({ task, pins: persisted });
  }, [busyTask, persisted, saving, task]);

  // The shared selector may emit model and effort together, or confirm a
  // composed provider before supplying the rest of its route. Merge callbacks
  // from the same turn and serialize any follow-up while Run stays disabled.
  const change = useCallback((patch) => {
    if (activeTask.current !== task) return undefined;
    setDraft(prev => ({
      task,
      pins: { ...(prev.task === task ? prev.pins : persisted), ...patch },
    }));
    const pending = task.write;
    if (pending) {
      Object.assign(pending.next, patch);
      return pending.done;
    }

    const write = { next: { ...patch }, done: null };
    task.write = write;
    setBusyTask(task);
    write.done = Promise.resolve().then(async () => {
      let saved = persisted;
      // Finish edits already accepted for this task, even if the view has
      // switched. Only the active task may publish draft or busy state.
      while (Object.keys(write.next).length) {
        const next = write.next;
        write.next = {};
        const settings = Object.fromEntries(
          Object.entries(next).map(([field, value]) => [field, value === '' ? null : value])
        );
        const ok = await onUpdate(taskType, settings).catch(() => false);
        if (!ok) break;
        saved = { ...saved, ...next };
      }
      task.write = null;
      if (activeTask.current !== task) return;
      setDraft({ task, pins: saved });
      setBusyTask(null);
    });
    return write.done;
  }, [onUpdate, taskType, persisted, task]);

  const choiceRequired = requiresModelChoice(taskType);
  const providerRequired = needsOwnProvider(taskType);
  const choiceMissing = choiceRequired && (!pins.providerId || !pins.model);
  const { provider, usingActive } = useMemo(
    () => resolveEffectiveProvider(providers, pins.providerId, providerRequired ? '' : activeProviderId),
    [providers, pins.providerId, activeProviderId, providerRequired]
  );

  // Provider is the only one that clears its siblings outright: a model (and the
  // effort ladder behind it) and any speed pin belong to the previous route.
  const changeProvider = useCallback((next) => change({
    providerId: next, model: '', effort: '',
    ...((next || '') !== pins.providerId && Object.keys(pins.executionOptions || {}).length ? { executionOptions: {} } : {}),
  }), [change, pins.providerId, pins.executionOptions]);
  // Model clears the effort CONDITIONALLY, in the same write: picking a model with
  // no effort tiers (Antigravity's ladder is per-model) hides the effort select,
  // and a stored level with no UI left to change it would keep being sent on every
  // run — an invocation agy rejects. A merely narrowed ladder is left alone, since
  // EffortSelect still renders the clamp as a visible option.
  const changeModel = useCallback((next) => {
    const surviving = provider ? effortSurvivingModel(provider, next, pins.effort) : pins.effort;
    return change(surviving === pins.effort ? { model: next } : { model: next, effort: surviving });
  }, [change, provider, pins.effort]);
  const changeEffort = useCallback((next) => change({ effort: next }), [change]);

  const changeExecutionOptions = useCallback((next) => change({ executionOptions: next }), [change]);

  // Both surfaces that use these pins persist a separate effort, so Antigravity
  // lists BASE models (`gemini-3.6-flash`) with the tier picked beside them —
  // `effortAwareModelOptions` also keeps a legacy suffixed pin selectable, since
  // the server splits it back into `--model` + `--effort` and it still runs.
  // An unresolved composite leaves the list empty so the shared selector
  // can derive its options from the catalog.
  const availableModels = useMemo(() => {
    if (!provider && isCompositeProviderId(pins.providerId)) return [];
    const selectable = effortAwareModelOptions(provider, pins.model);
    return pins.model ? mergeModelLists([pins.model], selectable) : selectable;
  }, [provider, pins.providerId, pins.model]);

  return {
    ...pins,
    provider,
    effectiveProviderId: provider?.id || pins.providerId,
    defaultProviderLabel: providerRequired ? 'Choose a provider'
      : usingActive ? `Default (active: ${provider.name})` : 'Default (active provider)',
    defaultModelLabel: choiceRequired ? 'Choose a model' : 'Default model',
    choiceMissing,
    availableModels,
    saving,
    changeProvider,
    changeModel,
    changeEffort,
    changeExecutionOptions,
  };
}

export default useTaskModelPins;
