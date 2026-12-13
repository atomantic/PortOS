import ProgressBar from '../../ui/ProgressBar.jsx';
import ConfirmButtonPair from '../../../components/ui/ConfirmButtonPair';
import useConfirmDelete from '../../../hooks/useConfirmDelete';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Calendar, Pencil, Trash2 } from '../../icons';
import { Link } from '../../../lib/router/index.js';
import toast from '../../ui/Toast';
import {
  getLifeCalendar,
  addActivity,
  updateActivity,
  removeActivity,
  addLifeEvent,
  updateLifeEvent,
  removeLifeEvent,
} from '../../../services/apiMeatspace.js';
import BrailleSpinner from '../../BrailleSpinner';
import { IconForName } from './calendar/icons';
import { CADENCE_LABELS } from './calendar/lifeGridMath';
import LifeGrid from './calendar/LifeGrid';
import TimeStats from './calendar/TimeStats';
import AddActivityForm from './calendar/AddActivityForm';
import LifeEventsPanel from './calendar/LifeEventsPanel';
import { formatCount, formatPercent } from '../../../lib/formatters';
import { useSingleFlight } from '../../../hooks/useSingleFlight';

const isKey = (value) => typeof value === 'string' && value !== '';

// What the server matches a removal against: the stable id, or the name for a row
// stored before ids (the server still guards the index with it). Neither leaves
// the request index-only.
const activityTarget = (row) => {
  if (isKey(row?.id)) return { id: row.id };
  if (isKey(row?.name)) return { name: row.name };
  return {};
};

const activityKey = (row, index) => {
  const { id, name } = activityTarget(row);
  return id !== undefined ? `id:${id}` : name !== undefined ? `name:${name}` : `#${index}`;
};

const activityMatcher = ({ id, name }) => {
  if (id !== undefined) return (b) => b?.id === id;
  if (name !== undefined) return (b) => b?.name === name;
  return null;
};

export default function CalendarTab() {
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // Bumped by each read and each optimistic removal; a read applies only if no
  // newer read or removal started after it, so a snapshot taken before a delete
  // cannot resurrect the removed row.
  const generationRef = useRef(0);
  const readsInFlightRef = useRef(0);
  // Identity keys (see activityKey) of rows with a delete in flight. Keyed by
  // identity, not index, because an earlier removal shifts later rows. The ref is
  // the synchronous guard a second click reads before React has re-rendered.
  const [removingKeys, setRemovingKeys] = useState([]);
  const removingRef = useRef(new Set());
  // Identity key (see activityKey) of the activity whose edit form is open.
  const [editingKey, setEditingKey] = useState(null);

  const fetchData = useCallback(async () => {
    const generation = ++generationRef.current;
    readsInFlightRef.current++;
    const result = await getLifeCalendar({ silent: true }).catch(err => {
      if (generation === generationRef.current) setError(err.message);
      return null;
    });
    readsInFlightRef.current--;
    if (generation === generationRef.current && result) {
      setData(result);
      setError(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);

  const handleAddActivity = useSingleFlight(async (activity) => {
    const result = await addActivity(activity).catch(() => null);
    if (result) {
      toast.success(`Added ${activity.name}`);
      fetchData();
    }
  }, (activity) => activity.name);

  const handleRemoveActivity = async (index) => {
    const row = data?.budgets?.[index];
    const label = row?.name || 'Activity';
    const target = activityTarget(row);
    const key = activityKey(row, index);
    if (removingRef.current.has(key)) return;
    removingRef.current.add(key);
    setRemovingKeys([...removingRef.current]);
    const result = await removeActivity(index, target, { silent: true }).catch(err => {
      if (err?.code === 'ACTIVITY_MOVED') {
        toast.error(`${label} moved; the list was refreshed`);
        fetchData();
      } else {
        toast.error(`Failed to remove ${label}`);
      }
      return null;
    });
    removingRef.current.delete(key);
    setRemovingKeys([...removingRef.current]);
    if (result) {
      toast.success(`Removed ${label}`);
      // A read started before this delete may still show the row, so it is dropped;
      // if one was pending, refetch so the list is not left without a fresh read.
      const readPending = readsInFlightRef.current > 0;
      generationRef.current++;
      const matches = activityMatcher(target);
      if (!matches) {
        // A row with neither id nor name cannot be matched to a slot, so take the server's list.
        fetchData();
      } else {
        // Budgets are independent per activity, so dropping this entry matches the
        // server without a refetch. Match the slot by identity: an earlier removal
        // may have shifted it, and a newer read may already have dropped it.
        setData(prev => {
          if (!prev?.budgets) return prev;
          const at = matches(prev.budgets[index]) ? index : prev.budgets.findIndex(matches);
          if (at === -1) return prev;
          return { ...prev, budgets: prev.budgets.filter((_, i) => i !== at) };
        });
        if (readPending) fetchData();
      }
    }
  };

  // Resolves false on a refused save so the edit form keeps the typed values.
  const handleEditActivity = async (index, fields) => {
    const row = data?.budgets?.[index];
    const label = row?.name || 'Activity';
    const result = await updateActivity(index, activityTarget(row), fields, { silent: true }).catch(err => {
      if (err?.code === 'ACTIVITY_MOVED') {
        toast.error(`${label} moved; the list was refreshed`);
        setEditingKey(null);
        fetchData();
      } else {
        toast.error(err?.message || `Failed to save ${label}`);
      }
      return null;
    });
    if (!result) return false;
    toast.success(`Saved ${fields.name}`);
    setEditingKey(null);
    fetchData();
    return true;
  };

  const handleAddEvent = useSingleFlight(async (event) => {
    const result = await addLifeEvent(event).catch(() => null);
    if (result) {
      toast.success(`Added ${event.name}`);
      fetchData();
    }
  }, (event) => event.name);

  const handleToggleEvent = async (id, enabled) => {
    const result = await updateLifeEvent(id, { enabled }).catch(() => null);
    if (result) fetchData();
  };

  const handleRemoveEvent = async (id) => {
    const event = data?.events?.find(e => e.id === id);
    const result = await removeLifeEvent(id).catch(() => null);
    if (result) {
      toast.success(`Removed ${event?.name || 'event'}`);
      fetchData();
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading life calendar" />
      </div>
    );
  }

  if (error || data?.error) {
    const isBirthDateMissing = (error || data?.error || '').includes('Birth date not set');
    return (
      <div className="text-center py-12 max-w-md mx-auto">
        <Calendar size={48} className="text-gray-600 mx-auto mb-4" />
        <p className="text-gray-400 mb-2">Life calendar unavailable</p>
        <p className="text-sm text-gray-500 mb-4">{error || data.error}</p>
        {isBirthDateMissing && (
          <div className="space-y-3">
            <Link
              to="/meatspace/age"
              className="inline-block px-4 py-2 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-sm"
            >
              Set Birth Date
            </Link>
            <p className="text-xs text-gray-600">
              Your birth date is required to calculate your life timeline.
              Set it in <Link to="/meatspace/age" className="text-port-accent hover:underline">MeatSpace &gt; Age</Link>.
            </p>
          </div>
        )}
      </div>
    );
  }

  const { stats, grid, budgets, birthDate, deathDate, events: lifeEvents } = data;

  const pctSpent = stats.age.weeks / stats.total.weeks * 100;
  const pctColor = pctSpent < 50 ? 'text-port-accent' : pctSpent < 75 ? 'text-port-warning' : 'text-port-error';

  return (
    <div className="space-y-4">
      {/* Top summary row: age + progress + key stats */}
      <div className="bg-port-card border border-port-border rounded-lg p-3">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-3">
            <div className="text-3xl font-bold text-white">{Math.floor(stats.age.years)}</div>
            <div className="text-xs text-gray-500 leading-tight">years<br/>old</div>
          </div>
          <div className="flex-1 min-w-[140px] max-w-[300px]">
            <div className="flex justify-between text-xs text-gray-500 mb-1">
              <span>Life Progress</span>
              <span className={pctColor}>{formatPercent(pctSpent)}</span>
            </div>
            <ProgressBar
              percent={pctSpent}
              label="Life progress"
              valueText={formatPercent(pctSpent)}
              tone={pctSpent < 50 ? 'accent' : pctSpent < 75 ? 'warning' : 'error'}
              size="md"
            />
          </div>
          <div className="flex gap-6 text-sm ml-auto">
            <div className="text-center">
              <div className="font-bold text-port-success">{Math.floor(stats.remaining.years)}</div>
              <div className="text-[10px] text-gray-500">years left</div>
            </div>
            <div className="text-center">
              <div className="font-bold text-port-success">{formatCount(stats.remaining.months)}</div>
              <div className="text-[10px] text-gray-500">months</div>
            </div>
            <div className="text-center">
              <div className="font-bold text-port-success">{formatCount(stats.remaining.weeks)}</div>
              <div className="text-[10px] text-gray-500">weeks</div>
            </div>
            <div className="text-center">
              <div className="font-bold text-port-success">{formatCount(stats.remaining.days)}</div>
              <div className="text-[10px] text-gray-500">days</div>
            </div>
          </div>
        </div>
      </div>

      {/* Setup tips for improving accuracy */}
      <details className="text-xs text-gray-600">
        <summary className="cursor-pointer text-gray-500 hover:text-gray-400">
          Improve your timeline accuracy
        </summary>
        <div className="mt-2 p-3 bg-port-card border border-port-border rounded-lg space-y-1.5">
          {[
            { to: '/meatspace/age', label: 'Birth date', desc: 'required for all calculations' },
            { to: '/meatspace/genome', label: 'Genome', desc: 'upload 23andMe data for genetic longevity markers' },
            { to: '/digital-twin/identity', label: 'Longevity profile', desc: 'derives life expectancy from genome + cardiovascular markers' },
            { to: '/meatspace/lifestyle', label: 'Lifestyle questionnaire', desc: 'smoking, exercise, diet, sleep adjustments' },
            { to: '/meatspace/health', label: 'Health tracking', desc: 'ongoing health data for refined estimates' },
          ].map(tip => (
            <div key={tip.to} className="flex items-center gap-2">
              <span className="w-1.5 h-1.5 rounded-full bg-port-accent shrink-0" />
              <span><Link to={tip.to} className="text-port-accent hover:underline">{tip.label}</Link> — {tip.desc}</span>
            </div>
          ))}
        </div>
      </details>

      {/* Dashboard grid: Life Grid (main) + Time Stats (sidebar) */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_280px] gap-4">
        <LifeGrid grid={grid} stats={stats} birthDate={birthDate} deathDate={deathDate} lifeEvents={lifeEvents} />
        <TimeStats stats={stats} />
      </div>

      {/* Activity budgets */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Activity Budget</h2>
          <AddActivityForm onAdd={handleAddActivity} />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
          {budgets.map((b, i) => {
            // Legacy rows only retain confirmation while the same row object is present.
            const confirmationTarget = isKey(b.id) ? b.id : b;
            const key = activityKey(b, i);
            if (editingKey === key) {
              return (
                <div key={isKey(b.id) ? `id:${b.id}` : i} className="col-span-full">
                  <AddActivityForm
                    initial={b}
                    submitLabel="Save"
                    onAdd={(fields) => handleEditActivity(i, fields)}
                    onCancel={() => setEditingKey(null)}
                  />
                </div>
              );
            }
            return (
              <div key={isKey(b.id) ? `id:${b.id}` : i} className="bg-port-bg border border-port-border rounded-lg p-2.5 flex flex-wrap items-center gap-2.5 group">
                <IconForName name={b.icon} size={16} className="text-port-accent shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-white truncate">{b.name}</div>
                  <div className="text-[10px] text-gray-500">{b.frequency}{CADENCE_LABELS[b.cadence]}</div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-base font-bold text-white">{formatCount(b.remaining)}</div>
                </div>
                {isConfirming(confirmationTarget) ? (
                  <ConfirmButtonPair
                    prompt="Remove activity?"
                    confirmText="Remove"
                    onConfirm={() => confirmDelete(() => handleRemoveActivity(i))}
                    onCancel={cancelDelete}
                    busy={removingKeys.includes(activityKey(b, i))}
                    className="basis-full flex-wrap"
                  />
                ) : (
                  <>
                  <button
                    type="button"
                    onClick={() => { cancelDelete(); setEditingKey(key); }}
                    disabled={removingKeys.includes(key)}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center opacity-40 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-gray-600 hover:text-white p-0.5 disabled:opacity-30 disabled:cursor-progress"
                    title={`Edit ${b.name}`} aria-label={`Edit ${b.name}`}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    onClick={() => requestDelete(confirmationTarget)}
                    disabled={removingKeys.includes(activityKey(b, i))}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center opacity-40 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-gray-600 hover:text-port-error p-0.5 disabled:opacity-30 disabled:cursor-progress"
                    title="Remove activity" aria-label="Remove activity"
                  >
                    <Trash2 size={12} />
                  </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Life Events */}
      <LifeEventsPanel
        events={lifeEvents || []}
        onAdd={handleAddEvent}
        onToggle={handleToggleEvent}
        onRemove={handleRemoveEvent}
      />
    </div>
  );
}
