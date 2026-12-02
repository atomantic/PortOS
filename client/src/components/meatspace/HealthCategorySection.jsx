import { useState, useEffect, useRef, useMemo, useId } from 'react';
import { ChevronDown, ChevronRight } from '../icons';
import { getAppleHealthMetrics, getLatestHealthMetrics } from '../../services/apiHealth.js';
import MetricCard from './MetricCard';
import SleepCard from './SleepCard';
import ListLoadError from '../ui/ListLoadError';

export default function HealthCategorySection({ category, from, to, expanded, onToggle, availableMetrics }) {
  const panelId = useId();
  const [metricData, setMetricData] = useState({});
  const [latestValues, setLatestValues] = useState({});
  const [loading, setLoading] = useState(false);
  const [failedKeys, setFailedKeys] = useState([]);
  const [attempt, setAttempt] = useState(0);
  const lastRangeRef = useRef(null);

  // Filter to only metrics that have data — stabilize the key list for deps
  const activeMetricKeys = useMemo(
    () => category.metrics.filter(m => availableMetrics.has(m.key)).map(m => m.key).join(','),
    [category.metrics, availableMetrics]
  );
  const activeMetrics = useMemo(
    () => category.metrics.filter(m => availableMetrics.has(m.key)),
    [category.metrics, availableMetrics]
  );
  const rangeKey = `${from}|${to}`;

  const cacheKey = `${rangeKey}|${activeMetricKeys}`;

  useEffect(() => {
    if (!expanded || !from || !to || !activeMetricKeys) return;
    if (lastRangeRef.current === cacheKey) return;

    const keys = activeMetricKeys.split(',');
    let cancelled = false;
    setLoading(true);

    Promise.all(
      keys.map(key =>
        getAppleHealthMetrics(key, from, to, { silent: true })
          .then(data => ({ key, data: Array.isArray(data) ? data : [] }))
          .catch(error => ({ key, data: [], error }))
      )
    ).then(results => {
      if (cancelled) return;
      const dataMap = {};
      const emptyMetrics = [];
      const failed = [];
      for (const r of results) {
        dataMap[r.key] = r.data;
        if (r.error) failed.push(r.key);
        else if (r.data.length === 0) emptyMetrics.push(r.key);
      }
      setMetricData(dataMap);
      setFailedKeys(failed);
      // A range with a failed read is not cached, so Retry (and re-expanding) refetch it.
      lastRangeRef.current = failed.length > 0 ? null : cacheKey;
      setLoading(false);

      // Fetch latest values for metrics with no data in this range
      if (emptyMetrics.length > 0) {
        getLatestHealthMetrics(emptyMetrics, { silent: true })
          .then(latest => { if (!cancelled) setLatestValues(prev => ({ ...prev, ...latest })); })
          .catch(err => console.warn('fetch latest health metrics:', err?.message ?? String(err)));
      }
    });

    return () => { cancelled = true; };
  }, [activeMetricKeys, cacheKey, expanded, from, to, attempt]);

  if (activeMetrics.length === 0) return null;

  // A metric whose read failed is not drawn, so its card never claims "no data".
  const failedMetrics = activeMetrics.filter(m => failedKeys.includes(m.key));
  const shownMetrics = activeMetrics.filter(m => !failedKeys.includes(m.key));

  return (
    <div className="border border-port-border rounded-xl overflow-hidden">
      <h2>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={onToggle}
          className="w-full flex items-center gap-3 px-6 py-4 bg-port-card hover:bg-port-border/30 transition-colors"
        >
          {expanded ? <ChevronDown size={16} className="text-gray-400" /> : <ChevronRight size={16} className="text-gray-400" />}
          <span className="text-sm font-semibold text-white uppercase tracking-wider">{category.label}</span>
          <span className="text-xs text-gray-500">{activeMetrics.length} metrics</span>
        </button>
      </h2>

      <div id={panelId} hidden={!expanded}>
        {expanded && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 p-6 bg-port-bg">
            {failedKeys.length > 0 && (
              <ListLoadError
                className="lg:col-span-2"
                what={failedMetrics.map(m => m.label).join(', ')}
                onRetry={() => setAttempt(n => n + 1)}
              />
            )}
            {shownMetrics.map(metric =>
              metric.key === 'sleep_analysis' ? (
                <SleepCard key={metric.key} data={metricData[metric.key] ?? []} loading={loading} />
              ) : (
                <MetricCard
                  key={metric.key}
                  data={metricData[metric.key] ?? []}
                  loading={loading}
                  config={metric}
                  latestValue={latestValues[metric.key] ?? null}
                />
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}
