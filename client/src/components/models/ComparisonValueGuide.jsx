import { useMemo, useRef, useState } from 'react';
import { formatCount, formatPercent, formatUsd } from '../../lib/formatters';
import { triggerCosOnDemandTask } from '../../services/apiAgents';
import MetricEvidence from './ComparisonMetricEvidence';

const number = value => formatCount(value, { maximumFractionDigits: 2 });
const cost = value => formatUsd(value, { maximumFractionDigits: 4 });
const label = row => `${row.model} (${row.effort})`;
const scoreGap = (gap) => {
  const size = number(Math.abs(gap));
  if (size === '0') return 'same score';
  return `${size} ${size === '1' ? 'point' : 'points'} ${gap > 0 ? 'higher' : 'lower'}`;
};
const savings = (before, after) => before === after ? 'Same cost' : before > 0 ? `${formatPercent((before - after) / before * 100, { decimals: 1 })} less` : 'Same cost';

/** Recommendations use one published workload, never a guessed effort multiplier. */
export default function ComparisonValueGuide({ rows, onConfigureResearch }) {
  const [tolerance, setTolerance] = useState(1);
  const [limit, setLimit] = useState(20);
  const [research, setResearch] = useState({});
  const pendingResearch = useRef(new Set());
  const eligible = useMemo(() => [...new Map(rows.filter(row => row.quality && row.costPerTask && !row.quality.estimated && !row.costPerTask.estimated)
    .map(row => [`${row.model}:${row.effort}:${row.quality.value}:${row.costPerTask.value}`, row])).values()], [rows]);
  const models = [...new Set(rows.map(row => row.model))].sort();
  const byCost = [...eligible].sort((a, b) => a.costPerTask.value - b.costPerTask.value || b.quality.value - a.quality.value || label(a).localeCompare(label(b)));
  const sameBenchmark = (a, b) => a.quality.benchmark === b.quality.benchmark;
  const alternative = row => byCost.find(other => sameBenchmark(other, row) && other.model !== row.model && other.costPerTask.value < row.costPerTask.value && other.quality.value >= row.quality.value - tolerance);
  const guide = models.map(model => {
    const modelPoints = byCost.filter(row => row.model === model);
    const newest = modelPoints.map(row => row.quality.benchmark || '').sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
    const points = modelPoints.filter(row => (row.quality.benchmark || '') === newest);
    const best = points.reduce((result, row) => !result || row.quality.value > result.quality.value ? row : result, null);
    const pick = best && points.find(row => row.quality.value >= best.quality.value - tolerance);
    const pricing = [...rows.filter(row => row.model === model && (row.inputPerMillion || row.outputPerMillion)).reduce((groups, row) => {
      const key = JSON.stringify([row.inputPerMillion, row.outputPerMillion]);
      if (!groups.has(key)) groups.set(key, { ...row, configurations: [] });
      groups.get(key).configurations.push(`${row.provider} (${row.effort})`);
      return groups;
    }, new Map()).values()];
    return { model, points, best, pick, pricing, peer: pick && alternative(pick) };
  });
  const researchModel = async model => {
    if (pendingResearch.current.has(model)) return;
    pendingResearch.current.add(model);
    setResearch(previous => ({ ...previous, [model]: { status: 'queuing' } }));
    const result = await triggerCosOnDemandTask('model-comparison-refresh', null, { targetModels: [model], silent: true })
      .catch(error => ({ error: error.message }));
    pendingResearch.current.delete(model);
    const error = result?.error || (!result?.success || !result.request?.id ? 'Chief of Staff did not confirm the research request. Please try again.' : '');
    setResearch(previous => ({ ...previous, [model]: error
      ? { status: 'error', error }
      : { status: 'queued' } }));
  };
  return <section className="min-w-0 rounded-xl border border-port-border bg-port-card p-4 space-y-3" aria-label="Effort value guide">
    <div className="flex flex-wrap items-end justify-between gap-3"><div><h3 className="font-semibold">Which efforts are worth the cost?</h3><p className="text-sm text-port-text-muted">Cheapest effort within your tolerance of each model’s best selected score.</p></div>
      <div><label className="block text-xs mb-1" htmlFor="comparison-tolerance">Acceptable intelligence difference</label><select id="comparison-tolerance" className="max-w-full rounded-lg border border-port-border bg-port-bg p-2 text-sm pointer-coarse:min-h-11" value={tolerance} onChange={event => setTolerance(Number(event.target.value))}>{[0, 0.5, 1, 2, 3, 5].map(value => <option key={value} value={value}>{number(value)} index {value === 1 ? 'point' : 'points'}</option>)}</select></div></div>
    <details className="text-sm text-port-text-muted">
      <summary className="cursor-pointer pointer-coarse:min-h-11 pointer-coarse:content-center">How picks are chosen</summary>
      <p className="mt-2 max-w-4xl">Picks use published task costs of the selected models and efforts, whatever the chart shows. They compare within one index version and leave out estimates. A near match is a score tradeoff, not proof of equal ability; latency, coding, tools, context and reliability can still favor another choice. These API reference costs may differ from your endpoint or subscription.</p>
    </details>
    {guide.some(item => !item.pick) && <p className="text-xs text-port-text-muted">Research uses the saved research provider or the Chief of Staff default and may use its quota. The agent investigates all efforts, updates this instance, and proposes public evidence as shipped data in a PortOS PR. <button type="button" className="inline-flex items-center rounded-lg border border-port-border bg-port-bg/50 px-2.5 py-1 pointer-coarse:min-h-11 text-xs text-port-text transition-colors hover:bg-port-border/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent" onClick={onConfigureResearch}>Research settings</button></p>}
    <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">{guide.slice(0, limit).map(({ model, points, best, pick, pricing, peer }) => <article key={model} className="min-w-0 rounded-lg border border-port-border p-3">
      <h4 className="font-medium break-all">{model}</h4>
      {!pick ? <>
        <p className="mt-2 text-sm text-port-text-muted">{pricing.length ? 'Partial comparison data: token pricing is available, but no selected effort has both a sourced intelligence score and benchmark task cost. Reloading preserves these gaps until supporting evidence is added.' : 'Research needed: no selected effort has both a sourced score and task cost.'}</p>
        {pricing.length > 0 && <div className="mt-2 space-y-3 text-sm" role="group" aria-label={`${model} token pricing`}>
          <p>API token prices · USD per 1M tokens. These rates do not establish benchmark task cost or subscription usage.</p>
          {pricing.map(row => <div key={row.id} className="space-y-1">
            {pricing.length > 1 && <p className="text-xs break-words">{row.configurations.join(', ')}</p>}
            {['inputPerMillion', 'outputPerMillion'].map(field => row[field] && <div key={field}>
              <p>{field === 'inputPerMillion' ? 'Input' : 'Output'}: {row[field].estimated ? '≈ ' : ''}{cost(row[field].value)} / 1M</p>
              <MetricEvidence metric={row[field]} />
            </div>)}
          </div>)}
        </div>}
        <button type="button" className="mt-2 rounded-lg border border-port-border bg-port-bg/50 px-3 py-2 pointer-coarse:min-h-11 text-sm transition-colors hover:bg-port-border/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent disabled:opacity-50" aria-label={`Research ${model}`} disabled={['queuing', 'queued'].includes(research[model]?.status)} onClick={() => researchModel(model)}>{research[model]?.status === 'queuing' ? 'Queuing…' : research[model]?.status === 'queued' ? 'Research requested' : 'Research this model'}</button>
        {research[model]?.status === 'queued' && <p role="status" className="mt-2 text-xs text-port-text-muted">Research request queued. Follow its progress in Chief of Staff → Schedule, then reload this page.</p>}
        {research[model]?.status === 'error' && <p role="alert" className="mt-2 text-sm text-port-error">{research[model].error}</p>}
      </> : <>
        <p className="mt-2 text-sm"><strong>{pick.effort}</strong> · {number(pick.quality.value)} points · {cost(pick.costPerTask.value)}/task</p>
        <p className="text-xs text-port-text-muted">{points.length === 1 ? 'Only one measured effort selected; no effort optimum established.' : pick === best ? 'Highest score of the selected efforts, and no cheaper one is within your tolerance.' : `${number(best.quality.value - pick.quality.value)} points below best selected (${best.effort}); ${savings(best.costPerTask.value, pick.costPerTask.value)} compared with that effort.`}</p>
        {peer ? <p className="mt-2 text-sm break-words">Cheaper peer: <strong>{label(peer)}</strong> · {cost(peer.costPerTask.value)}/task · {savings(pick.costPerTask.value, peer.costPerTask.value)} · {scoreGap(peer.quality.value - pick.quality.value)}.</p> : <p className="mt-2 text-xs text-port-text-muted">No cheaper measured peer within your tolerance among the selected configurations.</p>}
        <details className="mt-2"><summary className="cursor-pointer text-sm">Effort tradeoffs ({formatCount(points.length)})</summary><ul className="mt-2 space-y-2 text-xs">{points.map(row => {
          const cheaper = byCost.find(other => sameBenchmark(other, row) && other.id !== row.id && other.costPerTask.value <= row.costPerTask.value && other.quality.value >= row.quality.value && (other.costPerTask.value < row.costPerTask.value || other.quality.value > row.quality.value));
          const near = !cheaper && byCost.find(other => sameBenchmark(other, row) && other.costPerTask.value < row.costPerTask.value && other.quality.value >= row.quality.value - tolerance);
          return <li key={row.id} className="break-words"><strong>{row.effort}</strong>: {number(row.quality.value)} points, {cost(row.costPerTask.value)}/task. {cheaper ? `Better measured cost/performance: ${label(cheaper)} at ${cost(cheaper.costPerTask.value)}/task.` : near ? `Near match for less: ${label(near)} at ${cost(near.costPerTask.value)}/task (${number(row.quality.value - near.quality.value)} points lower).` : 'On the measured cost/performance frontier of this selection.'}</li>;
        })}</ul></details>
      </>}
    </article>)}</div>
    {guide.length > limit && <button type="button" className="rounded-lg border border-port-border bg-port-bg/50 px-3 py-2 pointer-coarse:min-h-11 text-xs transition-colors hover:bg-port-border/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent" onClick={() => setLimit(value => value + 20)}>Show 20 more models</button>}
  </section>;
}
