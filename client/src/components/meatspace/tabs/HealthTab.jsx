import { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { Trash2, Plus, X, Check } from '../../icons';
import { getAvailableHealthMetrics, getAppleHealthCorrelation } from '../../../services/apiHealth.js';
import { getWorkouts, addWorkout, removeWorkout } from '../../../services/apiMeatspace.js';
import { METRIC_CATEGORIES } from '../healthMetrics';
import HealthCategorySection from '../HealthCategorySection';
import ActivityBloodCorrelation from '../ActivityBloodCorrelation';
import LoadFailureNotice, { RefreshFailureNotice } from '../LoadFailureNotice';
import { SkeletonLines, SkeletonRegion } from '../../ui/Skeleton';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { useMeatspaceResource } from '../useMeatspaceResource';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import CollapsibleListItem from '../../ui/CollapsibleListItem';
import { FormField } from '../../ui/FormField';
import useConfirmDelete from '../../../hooks/useConfirmDelete';
import { localDateKey, shiftISODate } from '../../../lib/formatters';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const RANGES = [
  { id: '7d', label: '7d', days: 7 },
  { id: '30d', label: '30d', days: 30 },
  { id: '90d', label: '90d', days: 90 },
  { id: '1y', label: '1y', days: 365 }
];

const WORKOUT_PAGE = 8;
const HEALTH_RESOURCES = ['healthBody', 'body'];
const fetchWorkouts = () => getWorkouts({ silent: true });

const EMPTY_WORKOUT_FORM = {
  date: '',
  type: '',
  durationMinutes: '',
  intensity: '',
  notes: ''
};

const WORKOUT_FIELDS = new Set(Object.keys(EMPTY_WORKOUT_FORM));

function mapWorkoutErrors(err) {
  const fieldErrors = {};
  const details = err?.context?.details;
  let formError = null;
  if (Array.isArray(details) && details.length > 0) {
    for (const detail of details) {
      const key = detail?.path;
      const msg = detail?.message;
      if (!msg) continue;
      if (key && WORKOUT_FIELDS.has(key)) {
        if (!fieldErrors[key]) fieldErrors[key] = msg;
      } else if (!formError) {
        formError = msg;
      }
    }
  } else {
    formError = err?.message || 'Failed to save workout';
  }
  return { fieldErrors, formError };
}

function getFromDate(days) {
  // Calendar-key shift, not toISOString: day files are named from the export's
  // local timestamp prefix, and a UTC day drops or adds a file near midnight.
  return shiftISODate(localDateKey(), -days);
}

export default function HealthTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const range = searchParams.get('range') || '7d';
  const sectionParam = searchParams.get('section');

  const [availableMetrics, setAvailableMetrics] = useState(new Set());
  // Kept apart from an empty catalog: a failed read must not render as "no metrics".
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [expandedSections, setExpandedSections] = useState(new Set());
  const [visibleWorkouts, setVisibleWorkouts] = useState(WORKOUT_PAGE);
  const [removingWorkoutId, setRemovingWorkoutId] = useState(null);
  const [showWorkoutForm, setShowWorkoutForm] = useState(false);
  const workoutRef = useSwapFocus(showWorkoutForm);
  const [workoutForm, setWorkoutForm] = useState(EMPTY_WORKOUT_FORM);
  const [savingWorkout, setSavingWorkout] = useState(false);
  const [workoutFieldErrors, setWorkoutFieldErrors] = useState({});
  const [workoutFormError, setWorkoutFormError] = useState(null);
  const [initialized, setInitialized] = useState(false);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const sectionRefs = useRef({});

  // Fetch which metrics have data (on mount, and again from the failure notice's Retry)
  const catalogRequestRef = useRef(0);
  const fetchCatalog = useCallback(() => {
    // Overlapping Retry clicks: only the latest request may update state.
    const requestId = ++catalogRequestRef.current;
    getAvailableHealthMetrics({ silent: true })
      .then(metrics => {
        if (requestId !== catalogRequestRef.current) return;
        setCatalogFailed(false);
        setAvailableMetrics(new Set(metrics.map(m => m.name)));
        // Set initial expanded sections after we know what's available
        const initial = new Set();
        for (const cat of METRIC_CATEGORIES) {
          if (cat.defaultExpanded) initial.add(cat.id);
        }
        setExpandedSections(initial);
        setInitialized(true);
      })
      .catch(() => {
        if (requestId !== catalogRequestRef.current) return;
        setCatalogFailed(true);
        setInitialized(true);
      });
  }, []);

  useEffect(() => { fetchCatalog(); }, [fetchCatalog]);

  // Expand and scroll to section when URL param changes. Waits for a successful catalog:
  // while it failed no category is mounted, and the success path resets expandedSections.
  useEffect(() => {
    if (!sectionParam || !initialized || catalogFailed) return;
    setExpandedSections(prev => {
      if (prev.has(sectionParam)) return prev;
      const next = new Set(prev);
      next.add(sectionParam);
      return next;
    });
    const el = sectionRefs.current[sectionParam];
    if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
  }, [sectionParam, initialized, catalogFailed]);

  // Fetch correlation data
  const days = RANGES.find(r => r.id === range)?.days ?? 7;
  const from = getFromDate(days);
  const to = localDateKey();

  // Reloads when Apple Health or manual body data changes; a failed refresh keeps the last data.
  const { data: correlationData, refreshFailed: correlationRefreshFailed, refetch: refetchCorrelation } = useMeatspaceResource(
    HEALTH_RESOURCES,
    () => getAppleHealthCorrelation(from, to, { silent: true }),
    { resourceKey: `${from}:${to}` }
  );

  // Reloads when a workout is logged elsewhere (voice, API, another tab).
  const {
    data: workoutData, loading: workoutsLoading, failed: workoutsFailed, refreshFailed: workoutsRefreshFailed,
    refetch: refetchWorkouts, updateData: updateWorkoutData
  } = useMeatspaceResource('workouts', fetchWorkouts);
  // Newest first, so a workout that just arrived is on the first page.
  const workouts = [...(workoutData?.workouts || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  // With nothing loaded yet, a one-row list would read as the whole history.
  const applyWorkouts = (update) => {
    if (!workoutData) return refetchWorkouts();
    updateWorkoutData(prev => ({ ...prev, workouts: update(prev?.workouts || []) }));
  };

  const openWorkoutForm = () => {
    setWorkoutForm({ ...EMPTY_WORKOUT_FORM, date: localDateKey() });
    setWorkoutFieldErrors({});
    setWorkoutFormError(null);
    setShowWorkoutForm(true);
  };

  const closeWorkoutForm = () => {
    setShowWorkoutForm(false);
    setWorkoutForm(EMPTY_WORKOUT_FORM);
    setWorkoutFieldErrors({});
    setWorkoutFormError(null);
  };

  const handleSaveWorkout = async (e) => {
    e.preventDefault();
    if (savingWorkout) return;
    setWorkoutFieldErrors({});
    setWorkoutFormError(null);
    const payload = { type: workoutForm.type };
    if (workoutForm.date) payload.date = workoutForm.date;
    if (workoutForm.durationMinutes !== '') {
      const n = Number(workoutForm.durationMinutes);
      payload.durationMinutes = Number.isFinite(n) ? n : workoutForm.durationMinutes;
    }
    if (workoutForm.intensity !== '') payload.intensity = workoutForm.intensity;
    if (workoutForm.notes !== '') payload.notes = workoutForm.notes;
    setSavingWorkout(true);
    try {
      const created = await addWorkout(payload, { silent: true });
      if (created) {
        // The invalidation may already have loaded this row.
        applyWorkouts(rows => [...rows.filter(row => row.id !== created.id), created]);
        closeWorkoutForm();
      }
    } catch (err) {
      const mapped = mapWorkoutErrors(err);
      setWorkoutFieldErrors(mapped.fieldErrors);
      setWorkoutFormError(mapped.formError);
    } finally {
      setSavingWorkout(false);
    }
  };

  const setRange = useCallback((newRange) => {
    const params = new URLSearchParams(searchParams);
    params.set('range', newRange);
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  const toggleSection = useCallback((sectionId) => {
    setExpandedSections(prev => {
      const next = new Set(prev);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  }, []);

  if (!initialized) {
    return <StackedCardsSkeleton label="Loading health data" cards={3} />;
  }

  return (
    <div className="space-y-4">
      {/* Range selector */}
      <div className="flex items-center gap-1" role="group" aria-label="Health date range">
        {RANGES.map(r => (
          <button
            key={r.id}
            type="button"
            aria-pressed={range === r.id}
            onClick={() => setRange(r.id)}
            className={`px-3 py-1.5 text-sm rounded-lg transition-colors font-medium pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${
              range === r.id
                ? 'bg-port-accent/10 text-port-accent'
                : 'text-gray-400 hover:text-white hover:bg-port-border/50'
            }`}
          >
            {r.label}
          </button>
        ))}
      </div>

      <section className="border border-port-border rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-port-border bg-port-bg/40 flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-white">
            {workoutData ? `Workouts (${workouts.length})` : 'Workouts'}
          </h2>
          {!showWorkoutForm && (
            <button
              ref={workoutRef}
              type="button"
              onClick={openWorkoutForm}
              className="flex items-center gap-1 px-2.5 py-1 border border-port-accent/40 rounded-lg text-xs text-port-accent hover:bg-port-accent/10 transition-colors pointer-coarse:min-h-11"
            >
              <Plus size={14} /> Add Workout
            </button>
          )}
        </div>
        {showWorkoutForm && (
          <form onSubmit={handleSaveWorkout} noValidate className="bg-port-bg border-b border-port-border p-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
              <FormField label="Date" labelClassName="text-xs text-gray-500" error={workoutFieldErrors.date} errorClassName="text-xs text-port-error mt-1">
                <input
                  ref={workoutRef}
                  id="workout-date"
                  type="date"
                  value={workoutForm.date}
                  onChange={e => setWorkoutForm(f => ({ ...f, date: e.target.value }))}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
                />
              </FormField>
              <FormField label="Type" labelClassName="text-xs text-gray-500" error={workoutFieldErrors.type} errorClassName="text-xs text-port-error mt-1">
                <input
                  id="workout-type"
                  type="text"
                  placeholder="Running"
                  value={workoutForm.type}
                  onChange={e => setWorkoutForm(f => ({ ...f, type: e.target.value }))}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200"
                />
              </FormField>
              <FormField label="Duration (min)" labelClassName="text-xs text-gray-500" error={workoutFieldErrors.durationMinutes} errorClassName="text-xs text-port-error mt-1">
                <input
                  id="workout-duration"
                  type="number"
                  inputMode="numeric"
                  step="any"
                  placeholder="30"
                  value={workoutForm.durationMinutes}
                  onChange={e => setWorkoutForm(f => ({ ...f, durationMinutes: e.target.value }))}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200 font-mono"
                />
              </FormField>
              <FormField label="Intensity" labelClassName="text-xs text-gray-500" error={workoutFieldErrors.intensity} errorClassName="text-xs text-port-error mt-1">
                <input
                  id="workout-intensity"
                  type="text"
                  placeholder="moderate"
                  value={workoutForm.intensity}
                  onChange={e => setWorkoutForm(f => ({ ...f, intensity: e.target.value }))}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200"
                />
              </FormField>
              <FormField label="Notes" className="sm:col-span-2" labelClassName="text-xs text-gray-500" error={workoutFieldErrors.notes} errorClassName="text-xs text-port-error mt-1">
                <input
                  id="workout-notes"
                  type="text"
                  placeholder="Optional notes"
                  value={workoutForm.notes}
                  onChange={e => setWorkoutForm(f => ({ ...f, notes: e.target.value }))}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-gray-200"
                />
              </FormField>
            </div>
            {workoutFormError && <p role="alert" className="text-xs text-port-error mb-3">{workoutFormError}</p>}
            <div className="flex flex-wrap gap-2">
              <button
                type="submit"
                disabled={savingWorkout}
                className="port-studio-btn port-btn-tint flex items-center gap-1 px-3 py-1 rounded text-sm disabled:opacity-40 pointer-coarse:min-h-11"
              >
                <Check size={14} /> {savingWorkout ? 'Saving…' : 'Save Workout'}
              </button>
              <button
                type="button"
                onClick={closeWorkoutForm}
                className="flex items-center gap-1 px-3 py-1 text-gray-400 hover:text-gray-200 text-sm pointer-coarse:min-h-11"
              >
                <X size={14} /> Cancel
              </button>
            </div>
          </form>
        )}
        {workoutsRefreshFailed && (
          <div className="px-3 pt-3">
            <RefreshFailureNotice what="workouts" show onRetry={refetchWorkouts} />
          </div>
        )}
        {workoutsLoading ? (
          <SkeletonRegion label="Loading workouts" className="px-4 py-3">
            <SkeletonLines tone="border" widths={['w-1/2', 'w-2/3']} heightClass="h-3.5" />
          </SkeletonRegion>
        ) : workoutsFailed ? (
          <div className="p-3">
            <LoadFailureNotice message="Could not load workouts. Retry." onRetry={refetchWorkouts} />
          </div>
        ) : workouts.length === 0 ? (
          <p className="px-4 py-3 text-sm text-gray-500">No workouts logged yet.</p>
        ) : (
          <div>
            {workouts.slice(0, visibleWorkouts).map((workout, index) => {
              const id = workout.id || `${workout.date}-${index}`;
              return (
                <CollapsibleListItem
                  key={id}
                  spacing="0"
                  removing={removingWorkoutId === id}
                  onExited={() => {
                    applyWorkouts(rows => rows.filter(row => row.id !== workout.id));
                    setRemovingWorkoutId(null);
                  }}
                >
                  <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-port-border/70">
                    <div className="min-w-0">
                      <p className="text-sm text-white truncate">{workout.type}</p>
                      {workout.notes && <p className="text-xs text-gray-500 truncate">{workout.notes}</p>}
                    </div>
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                      <div className="text-right text-xs text-gray-400">
                        <div>{workout.date}</div>
                        <div>
                          {workout.durationMinutes != null ? `${workout.durationMinutes} min` : 'Duration n/a'}
                          {workout.intensity ? ` · ${workout.intensity}` : ''}
                        </div>
                      </div>
                      {workout.id && (isConfirming(workout.id) ? (
                        <ConfirmButtonPair
                          prompt="Delete?"
                          confirmIcon={Trash2}
                          ariaLabel={`Confirm delete workout ${workout.date}`}
                          onConfirm={() => confirmDelete(async () => {
                            const removed = await removeWorkout(workout.id).catch(() => null);
                            if (removed) setRemovingWorkoutId(workout.id);
                          })}
                          onCancel={cancelDelete}
                        />
                      ) : (
                        <button
                          type="button"
                          onClick={() => requestDelete(workout.id)}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-600 hover:text-port-error transition-colors"
                          aria-label={`Delete workout ${workout.date}`}
                        >
                          <Trash2 size={14} />
                        </button>
                      ))}
                    </div>
                  </div>
                </CollapsibleListItem>
              );
            })}
            {workouts.length > visibleWorkouts && (
              <div className="px-4 py-3">
                <button
                  type="button"
                  onClick={() => setVisibleWorkouts(count => count + WORKOUT_PAGE)}
                  className="border border-port-border rounded-lg px-3 py-1.5 text-sm text-port-accent hover:bg-port-border/30 pointer-coarse:min-h-11"
                >
                  Show more
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Category sections */}
      {catalogFailed ? (
        <LoadFailureNotice message="Could not load the health metric list. Retry." onRetry={fetchCatalog} />
      ) : METRIC_CATEGORIES.map(category => (
        <div key={category.id} ref={el => sectionRefs.current[category.id] = el}>
          <HealthCategorySection
            category={category}
            from={from}
            to={to}
            expanded={expandedSections.has(category.id)}
            onToggle={() => toggleSection(category.id)}
            availableMetrics={availableMetrics}
          />
        </div>
      ))}

      {/* Correlation charts */}
      <RefreshFailureNotice what="the correlation charts" show={correlationRefreshFailed} onRetry={refetchCorrelation} />
      {correlationData && (
        <div className="space-y-6 pt-2">
          <ActivityBloodCorrelation data={correlationData} range={range} />
        </div>
      )}
    </div>
  );
}
