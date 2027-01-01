import { useEffect, useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine } from '../ui/charts';
import { RefreshCw, Table2 } from '../icons';
import { getAppQualityHistory } from '../../services/apiApps';
import { QUALITY_HEALTHY_THRESHOLD, QUALITY_TARGET_MAX } from '../../../../server/lib/auditDomains.js';
import InfoTooltip from '../ui/InfoTooltip';
import useChartColors from '../../hooks/useChartColors.js';
import QualityPeerWarning from './QualityPeerWarning';

export default function AppQualityHistory({ appId, categories = [] }) {
  const [params, setParams] = useSearchParams();
  const days = ['30', '90', '365'].includes(params.get('qualityDays')) ? params.get('qualityDays') : '90';
  const [state, setState] = useState({ appId, loading: true, data: undefined, error: false });
  const [refresh, setRefresh] = useState(0);
  const [showValues, setShowValues] = useState(false);
  const chartColors = useChartColors();
  const retiredCategories = (state.data?.additionalCategories || []).filter(c => !categories.some(known => known.id === c.id));
  const allCategories = [...categories, ...retiredCategories];
  const category = allCategories.some(c => c.id === params.get('qualityCategory')) ? params.get('qualityCategory') : 'overall';
  useEffect(() => {
    let active = true;
    // Retain prior chart data across refreshes/period changes for the same app;
    // reset only when switching to a different appId.
    setState(previous => ({
      appId,
      loading: true,
      data: previous.appId === appId ? previous.data : undefined,
      error: false,
    }));
    getAppQualityHistory(appId, days).then(data => {
      if (active) setState({ appId, loading: false, data, error: false });
    }).catch(() => {
      if (active) setState(previous => ({
        appId,
        loading: false,
        data: previous.appId === appId ? previous.data : undefined,
        error: true,
      }));
    });
    return () => { active = false; };
  }, [appId, days, refresh]);
  const change = (key, value) => setParams(previous => {
    const next = new URLSearchParams(previous);
    next.set(key, value);
    return next;
  });
  const points = (state.data?.points || []).map(point => ({ ...point,
    value: category === 'overall' ? point.score : point.categories[category]?.score ?? null,
    evidence: category === 'overall' ? `${point.ratedCategories}/${state.data.totalCategories} categories` :
      `${point.categories[category]?.coverage ?? 'unavailable'} · ${point.categories[category]?.confidence ?? 'unknown'} confidence`,
  }));
  const measured = points.filter(p => p.value !== null);
  return (
    // Embedded in the quality card: the category select doubles as the chart title.
    <section aria-label="Quality over time" className="space-y-2 min-w-0">
      <div className="flex flex-wrap items-center gap-1.5">
        <label htmlFor="quality-history-category" className="sr-only">Category</label>
        <select id="quality-history-category" className="min-w-[10rem] flex-1 truncate pointer-coarse:min-h-11 bg-port-bg border border-port-border rounded px-1.5 py-1 text-sm font-medium" value={category} onChange={e => change('qualityCategory', e.target.value)}>
          <option value="overall">Overall</option>{categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
          {retiredCategories.length > 0 && <optgroup label="Retired categories">
            {retiredCategories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
          </optgroup>}
        </select>
        <label htmlFor="quality-period" className="sr-only">Period</label>
        <select id="quality-period" className="shrink-0 pointer-coarse:min-h-11 bg-port-bg border border-port-border rounded px-1 py-1 text-xs" value={days} onChange={e => change('qualityDays', e.target.value)}>
          <option value="30">30d</option><option value="90">90d</option><option value="365">1y</option>
        </select>
        <InfoTooltip label="About quality history" placement="below" align="end" width={288}>
          Daily snapshots (UTC), higher is healthier. Each category value is its newest qualifying run as of that day. Runs carry forward for up to 30 days, and gaps mean no fresh evidence. The target is {QUALITY_HEALTHY_THRESHOLD}–{QUALITY_TARGET_MAX}. Coverage changes can move the overall mean. Category views include provisional assessments.
          {state.data?.federation && ` Includes ${state.data.federation.available ?? 0} available sync peers; peer availability can change historical coverage.`}
        </InfoTooltip>
        <button type="button" aria-label="Show chart values" title="Chart values and coverage" aria-pressed={showValues} onClick={() => setShowValues(value => !value)}
          className={`port-hit-target-24 shrink-0 p-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center hover:text-port-accent ${showValues ? 'text-port-accent' : 'text-gray-400'}`}>
          <Table2 size={14} aria-hidden="true" />
        </button>
        <button type="button" aria-label="Refresh history" title="Refresh history" className="port-hit-target-24 shrink-0 p-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center text-gray-400 hover:text-port-accent" onClick={() => setRefresh(n => n + 1)}>
          <RefreshCw size={14} aria-hidden="true" className={state.loading ? 'animate-spin' : ''} />
        </button>
      </div>
      <QualityPeerWarning federation={state.data?.federation} subject="history" />
      {state.error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-error/40 bg-port-error/10 px-2.5 py-1.5 text-xs text-port-error">
          <span>Quality history could not be loaded.</span>
          <button
            type="button"
            onClick={() => setRefresh(n => n + 1)}
            className="px-2 py-1 pointer-coarse:min-h-11 rounded border border-port-error/40 bg-port-bg/60 text-xs font-medium text-white hover:border-port-accent"
          >
            Retry
          </button>
        </div>
      )}
      {state.loading && !state.data ? <p role="status" className="text-xs text-gray-400">Loading quality history…</p> : state.data && (!measured.length ? <p className="text-sm text-gray-400">No scored assessments in this period. Run an audit to start the history.</p> : <>
        <div className="h-36 sm:h-40 lg:h-48 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart title="Daily quality score" desc={`Daily quality scores from 0 to 100. Target range ${QUALITY_HEALTHY_THRESHOLD}–${QUALITY_TARGET_MAX}. Values and evidence are in the history table below.`} data={points} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} />
              <XAxis dataKey="date" tick={{ fill: chartColors.axis, fontSize: 10 }} tickFormatter={date => date.slice(5)} minTickGap={32} />
              <YAxis domain={[0, 100]} ticks={[0, 50, QUALITY_HEALTHY_THRESHOLD, QUALITY_TARGET_MAX]} tick={{ fill: chartColors.axis, fontSize: 10 }} width={28} />
              <ReferenceLine y={QUALITY_HEALTHY_THRESHOLD} stroke={chartColors.success} strokeDasharray="4 4" strokeOpacity={0.5} />
              <ReferenceLine y={QUALITY_TARGET_MAX} stroke={chartColors.success} strokeDasharray="4 4" strokeOpacity={0.3} />
              <Tooltip contentStyle={{ backgroundColor: chartColors.tooltipBg, borderColor: chartColors.tooltipBorder }} formatter={(value, _name, item) => [`${value}/100 · ${item.payload.evidence}`, 'Quality']} />
              <Line type="stepAfter" dataKey="value" name="Quality" stroke={chartColors.accent} strokeWidth={2} connectNulls={false} dot={measured.length === 1} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        {/* Always readable by screen readers as the chart's data; shown on request so the categories stay above the fold. */}
        <div className={showValues ? 'max-h-64 overflow-auto [--port-sticky-top-offset:2rem]' : 'sr-only'}><table className="w-full text-left text-xs">
          <caption className="sr-only">Daily quality score history</caption>
          <thead className="sticky top-0 bg-port-card"><tr><th scope="col" className="pr-3">Date (UTC)</th><th scope="col" className="pr-3">Score</th><th scope="col">Evidence</th></tr></thead>
          <tbody>{[...points].reverse().map(point => <tr key={point.date}><th scope="row" className="py-1 pr-3 font-normal tabular-nums">{point.date}</th><td className="pr-3 tabular-nums">{point.value == null ? '—' : `${point.value}/100`}</td><td>{point.evidence}</td></tr>)}</tbody>
        </table></div>
      </>)}
    </section>
  );
}
