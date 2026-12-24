import ProgressBar from '../../ui/ProgressBar.jsx';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Target, Plus, Check, Clock, AlertTriangle, Activity, ChevronRight } from '../../icons';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import {
  getGoals,
  getLongevity,
  setBirthDate,
  deriveLongevity,
} from '../../../services/apiGoals.js';
import { formatDateNumeric } from '../../../lib/formatters';
import toast from '../../ui/Toast';
import LoadFailedState from '../../ui/LoadFailedState';
import { CATEGORY_CONFIG, HORIZON_OPTIONS, GOALS_LIST_PATH, GOALS_NEW_PATH, goalClosedOn, goalDetailPath } from '../../goals/goalConstants';
import { urgencyColor } from './urgencyColor';

function urgencyLabel(urgency) {
  if (urgency == null) return 'Unknown';
  if (urgency >= 0.7) return 'Urgent';
  if (urgency >= 0.4) return 'Moderate';
  return 'Low';
}

const horizonLabel = (horizon) => HORIZON_OPTIONS.find(h => h.value === horizon)?.label;
const categoryOf = (goal) => CATEGORY_CONFIG[goal.category] || CATEGORY_CONFIG.mastery;

// The twin tab owns the longevity view (birth date, derived life expectancy, genome
// markers). Goals themselves are created and edited only on the Goals page, so this
// tab lists them read-only and links each one there (#21588).
export default function GoalsTab({ onRefresh }) {
  const [goalsData, setGoalsData] = useState(null);
  const [longevity, setLongevity] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showBirthDate, setShowBirthDate] = useState(false);
  const [birthDateInput, setBirthDateInput] = useState('');
  const [derivingLongevity, setDerivingLongevity] = useState(false);
  const [savingBirthDate, setSavingBirthDate] = useState(false);

  // The stored date last copied into the input, so a refresh keeps a typed draft.
  const storedBirthDate = useRef('');
  // A slower earlier read must not overwrite a newer one.
  const loadSeq = useRef(0);

  const loadData = useCallback(async ({ background = false } = {}) => {
    const options = background ? { silent: true } : undefined;
    const seq = ++loadSeq.current;
    const [goalsResult, longevityResult] = await Promise.allSettled([
      getGoals(options), getLongevity(options)
    ]);
    if (seq !== loadSeq.current) return;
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
    if (longevityResult.status === 'fulfilled') setLongevity(longevityResult.value);
    setLoading(false);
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
    return <StackedCardsSkeleton label="Loading goals" cards={2} />;
  }

  if (loadFailed) {
    return <LoadFailedState title="Could not load goals." hint="Your existing goals may still be available." onRetry={() => { setLoading(true); loadData(); }} />;
  }

  const activeGoals = goalsData?.goals?.filter(g => g.status === 'active') || [];
  const completedGoals = goalsData?.goals?.filter(g => g.status === 'completed') || [];
  const hasLongevity = !!longevity?.derivedAt;
  const timeHorizons = longevity?.timeHorizons;

  return (
    <div className="space-y-6">
      {/* Life Expectancy Card */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Activity className="w-5 h-5 text-port-accent" />
            <h2 className="font-medium text-white">Life Expectancy</h2>
          </div>
          <div className="flex flex-wrap gap-2">
            {hasBirthDate && (
              <button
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
                className="text-xs px-3 py-1 min-h-[40px] pointer-coarse:min-h-11 rounded bg-port-border text-gray-300 hover:bg-gray-600"
              >
                Update Birth Date
              </button>
            )}
          </div>
        </div>

        {showBirthDateForm && (
          <div id="goals-birth-date-form" className="flex flex-wrap gap-2 mb-3">
            <input
              type="date"
              value={birthDateInput}
              onChange={e => setBirthDateInput(e.target.value)}
              aria-label="Birth date"
              className="bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white"
            />
            <button
              onClick={handleSetBirthDate}
              disabled={savingBirthDate}
              className="port-btn port-btn-primary min-h-[40px] pointer-coarse:min-h-11"
            >
              Save
            </button>
          </div>
        )}

        {goalsData?.birthDateUnreadable ? (
          <p className="text-sm text-port-warning">
            MortalLoom sync is on but its store could not be read, so your birth date is unknown right now.
          </p>
        ) : !hasBirthDate ? (
          <p className="text-sm text-gray-500">
            Set your birth date to enable mortality-aware goal urgency scoring. Your genome longevity and cardiovascular markers will adjust your estimated life expectancy.
          </p>
        ) : hasLongevity ? (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-port-bg rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-white">
                {longevity.lifeExpectancy.adjusted}
              </div>
              <div className="text-xs text-gray-500">Adjusted Life Expectancy</div>
              <div className="text-xs text-gray-600 mt-1">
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
                  <div className="text-2xl font-bold text-white">{timeHorizons.ageYears}</div>
                  <div className="text-xs text-gray-500">Current Age</div>
                </div>
                <div className="bg-port-bg rounded-lg p-3 text-center">
                  <div className="text-2xl font-bold text-port-success">{timeHorizons.yearsRemaining}</div>
                  <div className="text-xs text-gray-500">Years Remaining</div>
                  <div className="text-xs text-gray-600 mt-1">{timeHorizons.healthyYearsRemaining} healthy</div>
                </div>
                <div className="bg-port-bg rounded-lg p-3 text-center">
                  <div className="text-2xl font-bold text-amber-400">{timeHorizons.percentLifeComplete}%</div>
                  <div className="text-xs text-gray-500">Life Complete</div>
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
        ) : (
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Clock className="w-4 h-4" />
            Birth date set. Click "Re-derive" to calculate life expectancy from genome markers.
          </div>
        )}

        {hasLongevity && (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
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
        )}
      </div>

      {/* Goals Section: read-only, each row opens the goal on the Goals page */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex items-center gap-2">
            <Target className="w-5 h-5 text-port-accent" />
            <h2 className="font-medium text-white">
              Goals ({activeGoals.length} active)
            </h2>
          </div>
          <Link
            to={GOALS_NEW_PATH}
            className="port-btn port-btn-primary flex gap-1.5 min-h-[40px] pointer-coarse:min-h-11"
          >
            <Plus className="w-4 h-4" />
            Add Goal
          </Link>
        </div>

        {activeGoals.length === 0 && goalsData?.goals?.length > 0 ? (
          <p className="text-sm text-port-text-muted py-4 text-center">
            No goal is active right now. <Link to={GOALS_LIST_PATH} className="text-port-accent hover:underline">All goals</Link>
          </p>
        ) : activeGoals.length === 0 ? (
          <p className="text-sm text-gray-500 py-4 text-center">
            No goals yet. Add your first goal to start tracking with mortality-aware urgency scoring.
          </p>
        ) : (
          <ul className="space-y-2">
            {activeGoals.map(goal => {
              const cat = categoryOf(goal);
              const CatIcon = cat.icon;
              const completedMs = goal.milestones?.filter(m => m.completedAt).length || 0;
              const totalMs = goal.milestones?.length || 0;

              return (
                <li key={goal.id}>
                  <Link
                    to={goalDetailPath(goal.id)}
                    className="flex items-center gap-3 p-3 bg-port-bg border border-port-border rounded-lg hover:border-port-accent/50"
                  >
                    <div className={`p-1.5 rounded shrink-0 ${cat.bg}`}>
                      <CatIcon className={`w-4 h-4 ${cat.color}`} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-medium text-white truncate">{goal.title}</span>
                        <span className="text-xs text-gray-500 shrink-0">{horizonLabel(goal.horizon)}</span>
                      </div>
                      {totalMs > 0 && (
                        <div className="flex items-center gap-1 mt-0.5">
                          <ProgressBar
                            percent={(completedMs / totalMs) * 100}
                            label={`${goal.title} milestone progress`}
                            valueText={`${completedMs} of ${totalMs} milestones`}
                            track="border"
                            className="min-w-16 max-w-16"
                          />
                          <span className="text-xs text-gray-500">{completedMs}/{totalMs}</span>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {goal.urgency != null && (
                        <div className={`flex items-center gap-1 ${urgencyColor(goal.urgency)}`}>
                          {goal.urgency >= 0.7 && <AlertTriangle className="w-3.5 h-3.5" />}
                          <span className="text-xs font-medium">{urgencyLabel(goal.urgency)}</span>
                        </div>
                      )}
                      <ChevronRight className="w-4 h-4 text-gray-500" />
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Completed Goals */}
      {completedGoals.length > 0 && (
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <h2 className="font-medium text-gray-400 mb-3 flex items-center gap-2">
            <Check className="w-4 h-4 text-port-success" />
            Completed ({completedGoals.length})
          </h2>
          <ul className="space-y-1">
            {completedGoals.map(goal => {
              const cat = categoryOf(goal);
              const CatIcon = cat.icon;
              return (
                <li key={goal.id}>
                  <Link to={goalDetailPath(goal.id)} className="flex items-center gap-2 py-1.5 text-sm hover:text-gray-300">
                    <CatIcon className={`w-4 h-4 ${cat.color} opacity-50`} />
                    <span className="text-gray-500 line-through">{goal.title}</span>
                    <span className="text-xs text-port-text-muted ml-auto">{[formatDateNumeric(goalClosedOn(goal)), horizonLabel(goal.horizon)].filter(Boolean).join(' · ')}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Longevity Markers Detail (collapsed) */}
      {hasLongevity && (
        <details className="bg-port-card border border-port-border rounded-lg">
          <summary className="p-4 cursor-pointer text-sm font-medium text-gray-400 hover:text-white">
            Genome Marker Details
          </summary>
          <div className="px-4 pb-4 space-y-3">
            {Object.keys(longevity.longevityMarkers || {}).length > 0 && (
              <div>
                <h3 className="text-xs font-medium text-gray-500 mb-2">Longevity Markers</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {Object.entries(longevity.longevityMarkers).map(([name, marker]) => (
                    <div key={name} className="flex items-center justify-between bg-port-bg rounded px-3 py-2 text-xs">
                      <div>
                        <span className="text-white font-medium">{marker.gene}</span>
                        <span className="text-gray-500 ml-1">({marker.rsid})</span>
                      </div>
                      <span className={
                        marker.status === 'beneficial' ? 'text-port-success' :
                        marker.status === 'concern' ? 'text-port-error' : 'text-gray-400'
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
                <h3 className="text-xs font-medium text-gray-500 mb-2">Cardiovascular Markers</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {Object.entries(longevity.cardiovascularMarkers).map(([name, marker]) => (
                    <div key={name} className="flex items-center justify-between bg-port-bg rounded px-3 py-2 text-xs">
                      <div>
                        <span className="text-white font-medium">{marker.gene}</span>
                        <span className="text-gray-500 ml-1">({marker.rsid})</span>
                      </div>
                      <span className={
                        marker.status === 'beneficial' ? 'text-port-success' :
                        marker.status === 'concern' || marker.status === 'major_concern' ? 'text-port-error' : 'text-gray-400'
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
  );
}
