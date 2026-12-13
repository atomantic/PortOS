import { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { Trash2 } from '../../icons';
import { getAvailableHealthMetrics, getAppleHealthCorrelation } from '../../../services/apiHealth.js';
import { getWorkouts, removeWorkout } from '../../../services/apiMeatspace.js';
import { METRIC_CATEGORIES } from '../healthMetrics';
import HealthCategorySection from '../HealthCategorySection';
import ActivityBloodCorrelation from '../ActivityBloodCorrelation';
import LoadFailureNotice from '../LoadFailureNotice';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import CollapsibleListItem from '../../ui/CollapsibleListItem';
import useConfirmDelete from '../../../hooks/useConfirmDelete';
import { localDateKey, shiftISODate } from '../../../lib/formatters';

const RANGES = [
  { id: '7d', label: '7d', days: 7 },
  { id: '30d', label: '30d', days: 30 },
  { id: '90d', label: '90d', days: 90 },
  { id: '1y', label: '1y', days: 365 }
];

const WORKOUT_PAGE = 8;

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
  const [correlationData, setCorrelationData] = useState(null);
  const [workouts, setWorkouts] = useState([]);
  const [visibleWorkouts, setVisibleWorkouts] = useState(WORKOUT_PAGE);
  const [workoutsFailed, setWorkoutsFailed] = useState(false);
  const [removingWorkoutId, setRemovingWorkoutId] = useState(null);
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

  useEffect(() => {
    let active = true;
    getAppleHealthCorrelation(from, to, { silent: true })
      .then(data => { if (active) setCorrelationData(data); })
      .catch(() => { if (active) setCorrelationData(null); });
    return () => { active = false; };
  }, [from, to]);

  const fetchWorkouts = useCallback(() => {
    getWorkouts({ silent: true })
      .then((data) => { setWorkoutsFailed(false); setWorkouts(data?.workouts || []); })
      .catch(() => setWorkoutsFailed(true));
  }, []);

  useEffect(() => { fetchWorkouts(); }, [fetchWorkouts]);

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
    return <div className="text-gray-600 text-sm py-12 text-center">Loading health data...</div>;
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
        <div className="px-4 py-3 border-b border-port-border bg-port-bg/40">
          <h2 className="text-sm font-medium text-white">
            {workoutsFailed ? 'Workouts' : `Workouts (${workouts.length})`}
          </h2>
        </div>
        {workoutsFailed ? (
          <div className="p-3">
            <LoadFailureNotice message="Could not load workouts. Retry." onRetry={fetchWorkouts} />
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
                    setWorkouts(prev => prev.filter(row => row.id !== workout.id));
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
      {correlationData && (
        <div className="space-y-6 pt-2">
          <ActivityBloodCorrelation data={correlationData} range={range} />
        </div>
      )}
    </div>
  );
}
