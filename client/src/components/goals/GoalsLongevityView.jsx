import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from '../../lib/router/index.js';
import { Activity, Clock, Plus } from '../icons';
import ProgressBar from '../ui/ProgressBar.jsx';
import { StackedCardsSkeleton } from '../ui/TabSkeleton';
import LoadFailedState from '../ui/LoadFailedState';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import {
  getGoals,
  getLongevity,
  setBirthDate,
  deriveLongevity,
} from '../../services/apiGoals.js';
import { GOALS_LIST_PATH, GOALS_NEW_PATH } from './goalConstants';

const toReadError = (reason) => (
  reason instanceof Error ? reason : { message: typeof reason === 'string' ? reason : '' }
);

export default function GoalsLongevityView({ onRefresh }) {
  const [goalsData, setGoalsData] = useState(null);
  const [longevity, setLongevity] = useState(null);
  const [longevityError, setLongevityError] = useState(null);
  const [retryingLongevity, setRetryingLongevity] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showBirthDate, setShowBirthDate] = useState(false);
  const [birthDateInput, setBirthDateInput] = useState('');
  const [derivingLongevity, setDerivingLongevity] = useState(false);
  const [savingBirthDate, setSavingBirthDate] = useState(false);

  // The stored date last copied into the input, so a refresh keeps a typed draft.
  const storedBirthDate = useRef('');
  // A slower earlier read must not overwrite a newer one.
  const goalsLoadSeq = useRef(0);
  const longevityLoadSeq = useRef(0);

  const loadData = useCallback(async ({ background = false } = {}) => {
    const goalsOptions = background ? { silent: true } : undefined;
    const gSeq = ++goalsLoadSeq.current;
    const lSeq = ++longevityLoadSeq.current;
    const [goalsResult, longevityResult] = await Promise.allSettled([
      getGoals(goalsOptions),
      // Longevity read failures render inline via ListLoadError.
      getLongevity({ silent: true }),
    ]);
    if (gSeq === goalsLoadSeq.current) {
      // A failed background refresh keeps the view already on screen.
      if (!background) setLoadFailed(goalsResult.status === 'rejected');
      if (goalsResult.status === 'fulfilled') {
        setGoalsData(goalsResult.value);
        if (background) setLoadFailed(false);
        const stored = goalsResult.value?.birthDate || '';
        if (stored !== storedBirthDate.current) {
          storedBirthDate.current = stored;
          setBirthDateInput(stored);
        }
      }
      setLoading(false);
    }
    if (lSeq === longevityLoadSeq.current) {
      if (longevityResult.status === 'fulfilled') {
        setLongevity(longevityResult.value);
        setLongevityError(null);
      } else {
        setLongevityError(toReadError(longevityResult.reason));
      }
      setRetryingLongevity(false);
    }
  }, []);

  const retryLongevity = useCallback(async () => {
    const lSeq = ++longevityLoadSeq.current;
    setRetryingLongevity(true);
    try {
      const data = await getLongevity({ silent: true });
      if (lSeq !== longevityLoadSeq.current) return;
      setLongevity(data);
      setLongevityError(null);
    } catch (err) {
      if (lSeq !== longevityLoadSeq.current) return;
      setLongevityError(toReadError(err));
    } finally {
      if (lSeq === longevityLoadSeq.current) setRetryingLongevity(false);
    }
  }, []);

  useEffect(() => { loadData(); }, [loadData]);

  const refresh = useCallback(() => loadData({ background: true }), [loadData]);
  useSocketEvent('goals:changed', refresh, { reconcile: refresh });

  // request() already toasted a failure; each guarded mutation clears its busy
  // flag either way and only runs its success path (close form, clear draft) when
  // the call resolved, so a failed save keeps the user's input.
  const handleSetBirthDate = async () => {
    if (!birthDateInput || savingBirthDate) return;
    setSavingBirthDate(true);
    try {
      await setBirthDate(birthDateInput);
      toast.success('Birth date saved');
      setShowBirthDate(false);
      await loadData();
      onRefresh?.();
    } catch {
      // failure toast shown by the request helper
    } finally {
      setSavingBirthDate(false);
    }
  };

  const handleDeriveLongevity = async () => {
    setDerivingLongevity(true);
    try {
      await deriveLongevity();
      toast.success('Life expectancy updated');
      await loadData();
      onRefresh?.();
    } catch {
      // The request helper already shows the failure toast.
    } finally {
      setDerivingLongevity(false);
    }
  };

  const hasBirthDate = !!goalsData?.birthDate;
  const showBirthDateForm = !goalsData?.birthDateUnreadable && (showBirthDate || !hasBirthDate);
  const birthDateButtonRef = useSwapFocus(showBirthDateForm);

  if (loading) {
    return (
      <div className="h-full overflow-y-auto p-4">
        <div className="max-w-4xl mx-auto">
          <StackedCardsSkeleton label="Loading longevity" cards={2} />
        </div>
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="h-full overflow-y-auto p-4">
        <div className="max-w-4xl mx-auto">
          <LoadFailedState
            title="Could not load longevity data."
            hint="Your goals and longevity settings may still be available."
            onRetry={() => { setLoading(true); loadData(); }}
          />
        </div>
      </div>
    );
  }

  const hasLongevity = !!longevity?.derivedAt;
  const timeHorizons = longevity?.timeHorizons;

  return (
    <div className="h-full overflow-y-auto p-4">
      <div className="max-w-4xl mx-auto space-y-6">
        {/* Life Expectancy Card */}
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <Activity className="w-5 h-5 text-port-accent" />
              <h2 className="font-medium text-port-text">Life Expectancy</h2>
            </div>
            <div className="flex flex-wrap gap-2">
              {hasBirthDate && !longevityError && (
                <button
                  type="button"
                  onClick={handleDeriveLongevity}
                  disabled={derivingLongevity}
                  className="port-btn port-btn-tint text-xs px-3 py-1 min-h-[40px] pointer-coarse:min-h-11 rounded disabled:opacity-50"
                >
                  {derivingLongevity ? 'Deriving...' : 'Re-derive'}
                </button>
              )}
              {hasBirthDate && (
                <button
                  ref={birthDateButtonRef}
                  type="button"
                  onClick={() => setShowBirthDate(!showBirthDate)}
                  aria-expanded={showBirthDate}
                  aria-controls={showBirthDate ? 'goals-birth-date-form' : undefined}
                  className="port-btn port-btn-secondary text-xs px-3 py-1 min-h-[40px] pointer-coarse:min-h-11 rounded"
                >
                  Update Birth Date
                </button>
              )}
              <Link
                to={GOALS_NEW_PATH}
                className="port-btn port-btn-primary text-xs px-3 py-1 min-h-[40px] pointer-coarse:min-h-11 rounded inline-flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Goal
              </Link>
            </div>
          </div>

          {showBirthDateForm && (
            <div id="goals-birth-date-form" className="flex flex-wrap gap-2 mb-3">
              <input
                type="date"
                value={birthDateInput}
                onChange={e => setBirthDateInput(e.target.value)}
                aria-label="Birth date"
                className="bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-port-text"
              />
              <button
                type="button"
                onClick={handleSetBirthDate}
                disabled={savingBirthDate}
                className="port-btn port-btn-primary min-h-[40px] pointer-coarse:min-h-11"
              >
                Save
              </button>
            </div>
          )}

          {longevityError && hasLongevity && (
            <ListLoadError
              verb="refresh"
              what="life expectancy estimate; showing last loaded values"
              error={longevityError}
              onRetry={retryLongevity}
              retrying={retryingLongevity}
              className="mb-3"
            />
          )}

          {goalsData?.birthDateUnreadable ? (
            <div className="space-y-3">
              <p className="text-sm text-port-warning">
                MortalLoom sync is on but its store could not be read, so your birth date is unknown right now.
              </p>
              {longevityError && !hasLongevity && (
                <ListLoadError
                  verb="load"
                  what="life expectancy estimate"
                  error={longevityError}
                  onRetry={retryLongevity}
                  retrying={retryingLongevity}
                />
              )}
            </div>
          ) : !hasBirthDate ? (
            <div className="space-y-3">
              <p className="text-sm text-port-text-muted">
                Set your birth date to enable mortality-aware goal urgency scoring. Your genome longevity and cardiovascular markers will adjust your estimated life expectancy.
              </p>
              {longevityError && !hasLongevity && (
                <ListLoadError
                  verb="load"
                  what="life expectancy estimate"
                  error={longevityError}
                  onRetry={retryLongevity}
                  retrying={retryingLongevity}
                />
              )}
            </div>
          ) : hasLongevity ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="bg-port-bg rounded-lg p-3 text-center">
                <div className="text-2xl font-bold text-port-text">
                  {longevity.lifeExpectancy.adjusted}
                </div>
                <div className="text-xs text-port-text-muted">Adjusted Life Expectancy</div>
                <div className="text-xs text-port-text-muted mt-1">
                  Baseline: {longevity.lifeExpectancy.baseline}
                  {longevity.lifeExpectancy.longevityAdjustment !== 0 && (
                    <span className={longevity.lifeExpectancy.longevityAdjustment > 0 ? 'text-port-success' : 'text-port-error'}>
                      {' '}{longevity.lifeExpectancy.longevityAdjustment > 0 ? '+' : ''}{longevity.lifeExpectancy.longevityAdjustment} longevity
                    </span>
                  )}
                  {longevity.lifeExpectancy.cardiovascularAdjustment !== 0 && (
                    <span className={longevity.lifeExpectancy.cardiovascularAdjustment > 0 ? 'text-port-success' : 'text-port-error'}>
                      {' '}{longevity.lifeExpectancy.cardiovascularAdjustment > 0 ? '+' : ''}{longevity.lifeExpectancy.cardiovascularAdjustment} cardio
                    </span>
                  )}
                </div>
              </div>

              {timeHorizons && (
                <>
                  <div className="bg-port-bg rounded-lg p-3 text-center">
                    <div className="text-2xl font-bold text-port-text">{timeHorizons.ageYears}</div>
                    <div className="text-xs text-port-text-muted">Current Age</div>
                  </div>
                  <div className="bg-port-bg rounded-lg p-3 text-center">
                    <div className="text-2xl font-bold text-port-success">{timeHorizons.yearsRemaining}</div>
                    <div className="text-xs text-port-text-muted">Years Remaining</div>
                    <div className="text-xs text-port-text-muted mt-1">{timeHorizons.healthyYearsRemaining} healthy</div>
                  </div>
                  <div className="bg-port-bg rounded-lg p-3 text-center">
                    <div className="text-2xl font-bold text-port-warning">{timeHorizons.percentLifeComplete}%</div>
                    <div className="text-xs text-port-text-muted">Life Complete</div>
                    <ProgressBar
                      percent={timeHorizons.percentLifeComplete}
                      label="Life progress"
                      valueText={`${timeHorizons.percentLifeComplete}%`}
                      tone="warning"
                      track="border"
                      className="mt-2"
                    />
                  </div>
                </>
              )}
            </div>
          ) : longevityError ? (
            <ListLoadError
              verb="load"
              what="life expectancy estimate"
              error={longevityError}
              onRetry={retryLongevity}
              retrying={retryingLongevity}
            />
          ) : (
            <div className="flex items-center gap-2 text-sm text-port-text-muted">
              <Clock className="w-4 h-4" />
              Birth date set. Click "Re-derive" to calculate life expectancy from genome markers.
            </div>
          )}

          {hasLongevity && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-port-text-muted">
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                <span>
                  Longevity markers: {Object.keys(longevity.longevityMarkers || {}).length}/{5}
                </span>
                <span>
                  Cardiovascular markers: {Object.keys(longevity.cardiovascularMarkers || {}).length}/{6}
                </span>
                <span>
                  Confidence: {Math.round((longevity.confidence || 0) * 100)}%
                </span>
              </div>
              <Link to={GOALS_LIST_PATH} className="text-port-accent hover:underline">
                View all goals
              </Link>
            </div>
          )}
        </div>

        {/* Longevity Markers Detail (collapsed) */}
        {hasLongevity && (
          <details className="bg-port-card border border-port-border rounded-lg">
            <summary className="p-4 cursor-pointer text-sm font-medium text-port-text-muted hover:text-port-text">
              Genome Marker Details
            </summary>
            <div className="px-4 pb-4 space-y-3">
              {Object.keys(longevity.longevityMarkers || {}).length > 0 && (
                <div>
                  <h3 className="text-xs font-medium text-port-text-muted mb-2">Longevity Markers</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {Object.entries(longevity.longevityMarkers).map(([name, marker]) => (
                      <div key={name} className="flex items-center justify-between bg-port-bg rounded px-3 py-2 text-xs">
                        <div>
                          <span className="text-port-text font-medium">{marker.gene}</span>
                          <span className="text-port-text-muted ml-1">({marker.rsid})</span>
                        </div>
                        <span className={
                          marker.status === 'beneficial' ? 'text-port-success' :
                          marker.status === 'concern' ? 'text-port-error' : 'text-port-text-muted'
                        }>
                          {marker.genotype} — {marker.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {Object.keys(longevity.cardiovascularMarkers || {}).length > 0 && (
                <div>
                  <h3 className="text-xs font-medium text-port-text-muted mb-2">Cardiovascular Markers</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {Object.entries(longevity.cardiovascularMarkers).map(([name, marker]) => (
                      <div key={name} className="flex items-center justify-between bg-port-bg rounded px-3 py-2 text-xs">
                        <div>
                          <span className="text-port-text font-medium">{marker.gene}</span>
                          <span className="text-port-text-muted ml-1">({marker.rsid})</span>
                        </div>
                        <span className={
                          marker.status === 'beneficial' ? 'text-port-success' :
                          marker.status === 'concern' || marker.status === 'major_concern' ? 'text-port-error' : 'text-port-text-muted'
                        }>
                          {marker.genotype} — {marker.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
