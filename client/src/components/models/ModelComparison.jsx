import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { CartesianGrid, LabelList, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis } from '../ui/charts';
import { getModelComparison, getModelComparisonEvidence } from '../../services/apiProviders';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../lib/safeStorage';
import { formatCount, formatUsd, formatPercent, timeAgo } from '../../lib/formatters';
import { modelMaker } from './modelMakers';
import ListLoadError from '../ui/ListLoadError';
import DataTable, { DataTableHead, DataTableHeaderCell } from '../ui/DataTable';
import ComparisonResearch from './ComparisonResearch';
import MetricEvidence from './ComparisonMetricEvidence';
import ComparisonValueGuide from './ComparisonValueGuide';

const STORAGE = 'portos-composite-comparison-v1';
const UNLIT = 'rgb(var(--port-text-muted) / 0.45)';
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'unspecified', 'reasoning'];
// X-axis choices. `kind` sets the unit and copy; `better` is which direction is preferred, so the
// chart description and axis hint never call a lower latency worse. `localOnly` axes have no
// published figure: only this machine's Models › Performance assessments fill them.
const AXES = [
  { id: 'costPerTask', label: 'Cost per benchmark task (recommended)', axis: 'USD / Intelligence Index task', kind: 'money', better: 'lower' },
  { id: 'blendedPerMillion', label: 'Blended token price (3:1 input/output)', axis: 'USD / 1M total tokens', kind: 'money', better: 'lower' },
  { id: 'scoreOnly', label: 'All scored models (no cost or speed required)', axis: 'Model', kind: 'coverage', better: null },
  { id: 'inputPerMillion', label: 'Input token price', axis: 'USD / 1M input tokens', kind: 'money', better: 'lower' },
  { id: 'outputPerMillion', label: 'Output token price', axis: 'USD / 1M output tokens', kind: 'money', better: 'lower' },
  { id: 'tokensPerSecond', label: 'Output (decode) speed (tokens/s)', axis: 'Output tokens / second', kind: 'speed', better: 'higher' },
  { id: 'prefillTokensPerSecond', label: 'Prefill speed (tokens/s, measured locally)', axis: 'Prompt tokens / second', kind: 'speed', better: 'higher', localOnly: true },
  { id: 'ttftMs', label: 'Time to first token (ms, measured locally)', axis: 'Milliseconds to first token', kind: 'latency', better: 'lower', localOnly: true },
];
const AXIS_NOUN = { money: 'cost', speed: 'speed', latency: 'latency', coverage: 'model' };
const AXIS_TITLE = { money: 'Cost', speed: 'Speed', latency: 'Latency', coverage: 'Model' };
const buttonClass = 'rounded-lg border border-port-border bg-port-bg/50 px-3 py-1.5 pointer-coarse:min-h-11 text-xs text-port-text transition-colors hover:bg-port-border/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent disabled:opacity-50';
const activeButtonClass = 'rounded-lg border border-port-accent bg-port-accent/15 px-3 py-1.5 pointer-coarse:min-h-11 text-xs font-medium text-port-accent transition-colors hover:bg-port-accent/25 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent disabled:opacity-50';
const toggleButtonClass = active => (active ? activeButtonClass : buttonClass);
const formatAxisValue = (value, axis) => axis.kind === 'money' ? formatUsd(value, { maximumFractionDigits: 4 })
  : axis.kind === 'latency' ? `${formatCount(value, { maximumFractionDigits: 0 })} ms`
    : formatCount(value, { maximumFractionDigits: 1 });
const axisUnit = axis => axis?.kind === 'speed' ? ' tokens/s' : '';
// A local runtime's missing speed or latency is a measurement this machine has not taken; anything
// else missing is a research gap.
const isUnmeasuredLocal = (row, axis) => Boolean(row?.localInference && axis && axis.kind !== 'money' && !row[axis.id]);
const valueText = (metric, axis = null, row = null) => metric
  ? `${metric.estimated ? '≈ ' : ''}${axis ? formatAxisValue(metric.value, axis) : formatCount(metric.value, { maximumFractionDigits: 1 })}`
  : isUnmeasuredLocal(row, axis) ? 'Not measured' : axis?.localOnly ? 'Not published' : 'Needs research';
// The Performance page's Measure drawer, opened on this model (its URL contract is `measureBackend` + `measureModel`).
const measureLink = row => `/models/performance/results?${new URLSearchParams({ measureBackend: row.runtime, measureModel: row.endpointModel || row.model })}`;

/** When and where a local measurement was taken, plus why it may no longer describe this machine. */
function MeasurementNote({ metric }) {
  const m = metric?.measurement;
  if (!m) return null;
  return <p className="mt-1 text-xs text-port-text-muted">Measured {timeAgo(m.assessedAt, 'at an unknown time')} on {m.runtime}{m.tuningLabel ? ` (${m.tuningLabel})` : ''}{m.profile === 'benchmark' ? ' · side-by-side benchmark' : ''}{m.stale ? <span className="block text-port-warning">Stale: {m.staleReason || 'the machine changed since this reading'}</span> : null}</p>;
}

function ComparisonTooltip({ active, payload, axis }) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  const maker = modelMaker(row.model);
  return <div className="max-w-xs rounded-lg border border-port-border bg-port-card p-3 text-sm shadow-lg">
    <strong>{row.model} ({row.effort})</strong><p className="flex items-center gap-1.5"><span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: maker.color }} />{maker.name === 'Other' ? row.provider : `${maker.name} · ${row.provider}`}</p>{row.endpointModel !== row.model && <p className="text-xs break-all">{row.endpointModel}</p>}
    <p>{valueText(row.quality)} · {row.quality?.benchmark || 'Intelligence index'}</p>{axis.id !== 'scoreOnly' && <p>{valueText(row[axis.id], axis, row)}{axisUnit(axis)}</p>}
    <MeasurementNote metric={row[axis.id]} />
    <p className="mt-1 text-xs text-port-text-muted">{row.quality?.method}</p>
    <p className="mt-1 text-xs text-port-text-muted">{row[axis.id]?.method}</p>
  </div>;
}

/** Evidence cell for the X-axis metric: a local measurement names its date, runtime and staleness. */
function AxisEvidence({ row, axis }) {
  const metric = row[axis.id];
  if (isUnmeasuredLocal(row, axis)) {
    return <span>Not measured{row.runtime && <> · <Link className="text-port-accent underline" to={measureLink(row)}>Run an assessment</Link></>}</span>;
  }
  if (metric?.measurement) return <details><summary className="cursor-pointer">{metric.estimated ? 'Estimated' : 'Measured'} on this machine</summary><MeasurementNote metric={metric} /><p className="my-2 max-w-xl whitespace-normal text-port-text-muted">{metric.method}</p></details>;
  if (!metric && axis.localOnly) return <span>Not published for API routes</span>;
  return <MetricEvidence metric={metric} />;
}

// Mirrors the server's blended-price explanation for API rows (server/lib/modelComparisonComposite.js).
const BLENDED_METHOD = '3:1 uncached input/output token mix; USD per 1M total tokens. API reference, not subscription or local operating cost.';

function GenerationDelta({ rows, axis }) {
  const headingId = useId();
  const priceId = axis.id;
  const models = [...new Set(rows.map(row => row.model))].sort();
  if (models.length !== 2) return null;
  const efforts = [...new Set(rows.map(row => row.effort))].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  const metricFor = (model, effort, field) => {
    const metrics = rows.filter(row => row.model === model && row.effort === effort).map(row => row[field]).filter(Boolean);
    return metrics.length && new Set(metrics.map(metric => metric.value)).size === 1 ? metrics[0] : null;
  };
  return <section className="rounded-xl border border-port-border bg-port-card p-4" aria-label="Pair comparison">
    <h3 id={headingId} className="font-semibold break-words">{models[1]} compared with {models[0]}</h3>
    <p className="text-xs text-port-text-muted">Matched effort levels. Differences with estimates carry ≈. Index and task-cost differences require the same benchmark version. Multiple provider prices require a narrower provider selection.</p>
    <div className="overflow-x-auto"><DataTable ariaLabelledBy={headingId} className="mt-2 w-full text-left text-sm"><DataTableHead><tr><DataTableHeaderCell className="p-2">Effort</DataTableHeaderCell><DataTableHeaderCell className="p-2">Intelligence change</DataTableHeaderCell><DataTableHeaderCell className="p-2">{AXIS_TITLE[axis.kind]} change</DataTableHeaderCell></tr></DataTableHead><tbody>{efforts.map(effort => {
      const before = metricFor(models[0], effort, 'quality'), after = metricFor(models[1], effort, 'quality');
      const oldCost = metricFor(models[0], effort, priceId), newCost = metricFor(models[1], effort, priceId);
      const sameBenchmark = before?.benchmark === after?.benchmark;
      const delta = before && after && sameBenchmark ? after.value - before.value : null;
      const costChange = oldCost && newCost && oldCost.value > 0 && (priceId !== 'costPerTask' || sameBenchmark) ? (newCost.value - oldCost.value) / oldCost.value * 100 : null;
      return <tr key={effort} className="border-t border-port-border"><td className="p-2">{effort}</td><td className="p-2">{delta === null ? 'Not comparable' : `${before.estimated || after.estimated ? '≈ ' : ''}${delta > 0 ? '+' : ''}${formatCount(delta, { maximumFractionDigits: 2 })} points`}</td><td className="p-2">{costChange === null ? 'Not comparable' : `${oldCost.estimated || newCost.estimated ? '≈ ' : ''}${costChange > 0 ? '+' : ''}${formatPercent(costChange, { decimals: 1 })}`}</td></tr>;
    })}</tbody></DataTable></div>
  </section>;
}

function ModelPicker({ models, selectedModels, onSelect, onToggleModel }) {
  const [query, setQuery] = useState('');
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const terms = query.toLowerCase().split(',').map(term => term.trim());
  const matches = query ? models.filter(model => terms.some(term => model.toLowerCase().includes(term))) : models;

  return <>
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor="comparison-search" className="sr-only">Filter models</label>
      <input id="comparison-search" className="min-w-0 w-72 max-w-full rounded-lg border border-port-border bg-port-bg px-2.5 py-1.5 text-sm pointer-coarse:min-h-11"
        placeholder="Find models, e.g. luna or comma-separated names" value={query} onChange={event => {
          const next = event.target.value;
          setQuery(next);
          if (next.trim()) setModelPickerOpen(true);
        }} />
      <button type="button" className={buttonClass} onClick={() => onSelect(matches)}>Compare matching</button>
      <button type="button" className={toggleButtonClass(selectedModels === null)} onClick={() => onSelect(null)}>All models</button>
      <button type="button" className={toggleButtonClass(selectedModels?.length === 0)} onClick={() => onSelect([])}>Clear models</button>
    </div>
    {/* Keep the model toggle wall collapsed by default so the scatter chart stays above the fold. */}
    <details open={modelPickerOpen} onToggle={event => setModelPickerOpen(event.currentTarget.open)} className="rounded-lg border border-port-border/70 bg-port-bg/30 px-3 py-1.5">
      <summary className="cursor-pointer select-none text-xs font-medium text-port-text-muted pointer-coarse:min-h-11 flex items-center">
        Select individual models ({formatCount((selectedModels ?? models).length)} / {formatCount(models.length)} selected{query.trim() ? ` · ${formatCount(matches.length)} matching` : ''})
      </summary>
      {modelPickerOpen && <div className="mt-2 flex max-h-48 flex-wrap gap-1.5 overflow-y-auto pb-1" role="group" aria-label="Model toggles">{matches.map(model => {
        const isSelected = selectedModels === null || selectedModels.includes(model);
        return <button key={model} type="button" className={`${toggleButtonClass(isSelected)} max-w-full break-all text-left inline-flex items-center gap-1.5`} aria-pressed={isSelected} onClick={() => onToggleModel(model)}><span className="inline-block h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: modelMaker(model).color }} /><span>{isSelected ? '✓ ' : ''}{model}</span></button>;
      })}</div>}
    </details>
  </>;
}

/**
 * The scatter plot and its legend of companies. Every company has its color until the reader picks
 * some in the legend or points at one there; then the others fade.
 */
function ComparisonPlot({ plotted, groups, axis, scoredModels, log, zoom, height, chosen, onToggleMaker }) {
  const [pointed, setPointed] = useState(null);
  const scoreOnly = axis.id === 'scoreOnly';
  const money = axis.kind === 'money';
  const axisNoun = AXIS_NOUN[axis.kind];
  const makers = useMemo(() => {
    const byName = new Map();
    for (const { model } of plotted) {
      const maker = modelMaker(model);
      if (!byName.has(maker.name)) byName.set(maker.name, { ...maker, models: new Set() });
      byName.get(maker.name).models.add(model);
    }
    return [...byName.values()].sort((a, b) => (a.name === 'Other') - (b.name === 'Other') || b.models.size - a.models.size);
  }, [plotted]);
  const plottedChoice = makers.map(({ name }) => name).filter(name => chosen.includes(name));
  // Chosen companies are drawn last, on top.
  const drawn = groups.map(group => ({ ...group, maker: modelMaker(group.points[0].model) }))
    .sort((a, b) => plottedChoice.includes(a.maker.name) - plottedChoice.includes(b.maker.name));
  const lit = pointed ? [...plottedChoice, pointed] : plottedChoice;
  // Points that all have one x value stand in the middle instead of on the y axis.
  const onlyX = plotted.every(point => point.x === plotted[0].x) ? plotted[0].x : null;
  let xDomain = log || zoom ? ['dataMin', 'dataMax'] : [0, 'auto'];
  if (scoreOnly) xDomain = [-0.5, scoredModels.length - 0.5];
  else if (onlyX > 0) xDomain = [log ? onlyX / 2 : 0, onlyX * 2];
  const fillOf = ({ name, color }) => (!lit.length || lit.includes(name) ? color : UNLIT);
  return <>
    <div className="my-2 flex flex-wrap items-center gap-1.5" role="group" aria-label="Chart legend">
      {makers.map(({ name, color, models }) => {
        const isChosen = chosen.includes(name);
        return <button key={name} type="button" aria-pressed={isChosen} className={`${toggleButtonClass(isChosen)} inline-flex items-center gap-1.5`}
          onClick={() => { setPointed(null); onToggleMaker(name); }} onPointerEnter={() => setPointed(name)} onPointerLeave={() => setPointed(null)}
          onFocus={() => setPointed(name)} onBlur={() => setPointed(null)}>
          <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />{name} ({formatCount(models.size)})
        </button>;
      })}
    </div>
    {makers.length > 1 && !plottedChoice.length && <p className="text-xs text-port-text-muted">Select a company to fade the others.</p>}
    <div className={scoreOnly ? 'w-full min-w-0 overflow-x-auto' : 'w-full min-w-0'}>
      <div style={{ height, minWidth: scoreOnly ? scoredModels.length * 30 + 104 : undefined }}>
      <ResponsiveContainer width="100%" height="100%"><ScatterChart title={`Intelligence index versus ${axisNoun}`} desc={scoreOnly ? 'Intelligence scores grouped by model. Exact values and versions are in the table below.' : `Scatter plot of Artificial Analysis intelligence scores against ${axisNoun}; ${axis.better} ${axisNoun} and higher intelligence are preferred. Exact values are in the table below.`} margin={{ top: 35, right: 30, bottom: scoreOnly ? 150 : 35, left: 20 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="rgb(var(--port-border))" />
        <XAxis tick={{ fill: 'rgb(var(--port-text-muted))' }} type="number" dataKey="x" tickAngle={scoreOnly ? -90 : undefined} ticks={scoreOnly ? scoredModels.map((_, i) => i) : undefined} scale={log ? 'log' : 'auto'} domain={xDomain} tickFormatter={value => scoreOnly ? (scoredModels[value].length > 23 ? scoredModels[value].slice(0, 22) + '…' : scoredModels[value]) : money ? formatUsd(value, { maximumFractionDigits: 4 }) : formatCount(value, { maximumFractionDigits: 0 })} label={scoreOnly ? undefined : { value: `${axis.axis} (${axis.better} is better)`, fill: 'rgb(var(--port-text-muted))', position: 'insideBottom', offset: -20 }} />
        <YAxis tick={{ fill: 'rgb(var(--port-text-muted))' }} type="number" dataKey="y" domain={zoom ? [dataMin => Number.isFinite(dataMin) ? Math.max(0, Math.floor(dataMin - 2)) : 0, dataMax => Number.isFinite(dataMax) ? Math.ceil(dataMax + 2) : 'auto'] : [0, 'auto']} tickFormatter={value => formatCount(value, { maximumFractionDigits: 1 })} label={{ value: 'Artificial Analysis intelligence index', fill: 'rgb(var(--port-text-muted))', angle: -90, position: 'insideLeft' }} />
        <Tooltip content={<ComparisonTooltip axis={axis} />} />
        {drawn.map(({ key, points, maker }) => (
          <Scatter key={key} name={key} data={points} fill={fillOf(maker)} line={points.length > 1 && points.every(point => point.quality.benchmark === points[0].quality.benchmark) ? { strokeDasharray: '4 4', strokeWidth: 2 } : false}>{!scoreOnly && plotted.length <= 30 && <LabelList className="hidden @xl:block" dataKey="label" position="top" fontSize={11} fill="rgb(var(--port-text))" />}</Scatter>
        ))}
      </ScatterChart></ResponsiveContainer>
      </div>
    </div>
  </>;
}

function SelectedEvidence({ selected, axis, onOpen }) {
  const summaryId = useId();
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [evidenceLimit, setEvidenceLimit] = useState(100);
  const axisTitle = AXIS_TITLE[axis.kind];

  return <details open={evidenceOpen} onToggle={event => { setEvidenceOpen(event.currentTarget.open); if (event.currentTarget.open) onOpen(); }} className="rounded-xl border border-port-border bg-port-card p-4">
    <summary id={summaryId} className="cursor-pointer font-medium">Selected configurations and evidence ({formatCount(selected.length)})</summary>
    {evidenceOpen && <>
      <div className="mt-3 overflow-x-auto">
        <DataTable ariaLabelledBy={summaryId} className="w-full min-w-[800px] text-left text-sm">
          <DataTableHead><tr>
            <DataTableHeaderCell className="p-2">Model / provider</DataTableHeaderCell>
            <DataTableHeaderCell className="p-2">Effort</DataTableHeaderCell>
            <DataTableHeaderCell className="p-2">Intelligence</DataTableHeaderCell>
            <DataTableHeaderCell className="p-2">{axisTitle}</DataTableHeaderCell>
            <DataTableHeaderCell className="p-2">Performance evidence</DataTableHeaderCell>
            <DataTableHeaderCell className="p-2">{axisTitle} evidence</DataTableHeaderCell>
          </tr></DataTableHead>
          <tbody>{selected.slice(0, evidenceLimit).map(row => <tr key={row.id} className="border-t border-port-border">
            <td className="p-2">{row.model}<span className="block text-xs text-port-text-muted">{row.provider}{row.endpointModel !== row.model ? ` · ${row.endpointModel}` : ''}</span></td>
            <td className="p-2">{row.effort}</td>
            <td className="p-2">{valueText(row.quality)}{row.quality?.benchmark && <span className="block text-xs text-port-text-muted">{row.quality.benchmark}</span>}</td>
            <td className="p-2">{valueText(row[axis.id], axis, row)}</td>
            <td className="p-2">{row.incomparableReason ? <p className="max-w-sm whitespace-normal">{row.incomparableReason}</p> : <MetricEvidence metric={row.quality} />}</td>
            <td className="p-2"><AxisEvidence row={row} axis={axis} /></td>
          </tr>)}</tbody>
        </DataTable>
      </div>
      {selected.length > evidenceLimit && <button type="button" className={buttonClass} onClick={() => setEvidenceLimit(value => value + 100)}>Show 100 more configurations</button>}
    </>}
  </details>;
}

export default function ModelComparison() {
  const [catalog, setCatalog] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [settings, setSettings] = useState(() => {
    const saved = safeReadJsonStorage(STORAGE, {});
    return {
      models: Array.isArray(saved?.models) ? saved.models : null,
      efforts: Array.isArray(saved?.efforts) ? saved.efforts : null,
      provider: typeof saved?.provider === 'string' ? saved.provider : '',
      // Upgrade the old token-rate default once, retaining model/effort filters.
      axisVersion: 2,
      priceId: saved?.axisVersion !== 2 && saved?.priceId === 'blendedPerMillion'
        ? 'costPerTask'
        : AXES.some(({ id }) => id === saved?.priceId) ? saved.priceId : 'costPerTask',
      height: [420, 600, 720].includes(saved?.height) ? saved.height : 600,
      log: saved?.log === true,
      makers: Array.isArray(saved?.makers) ? saved.makers : [],
    };
  });
  const [zoom, setZoom] = useState(true);
  const [researchOpen, setResearchOpen] = useState(false);
  const [researchScope, setResearchScope] = useState('all');
  const researchPanelRef = useRef(null);
  const [showEstimates, setShowEstimates] = useState(true);
  const update = patch => setSettings(previous => ({ ...previous, ...patch }));
  const reload = () => setAttempt(previous => previous + 1);
  useEffect(() => { safeWriteJsonStorage(STORAGE, settings); }, [settings]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    getModelComparison('latest', { silent: true }).then(data => { if (active) setCatalog(data); })
      .catch(err => { if (active) setError(err); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);
  const composite = catalog?.composite;
  // The lean chart view omits evidence references; they load once, when the evidence table first opens.
  const [evidenceResult, setEvidenceResult] = useState(null);
  const evidence = evidenceResult?.composite === composite ? evidenceResult?.data : null;
  const [evidenceRequested, setEvidenceRequested] = useState(false);
  const lean = composite?.view === 'chart';
  const evidenceAnchor = composite?.anchor;
  useEffect(() => {
    if (!lean || !evidenceRequested) return undefined;
    let active = true;
    getModelComparisonEvidence(evidenceAnchor, { silent: true }).then(data => { if (active) setEvidenceResult({ composite, data }); }).catch(() => {});
    return () => { active = false; };
  }, [composite, lean, evidenceRequested, evidenceAnchor]);
  const rows = useMemo(() => (composite?.rows || []).map(row => {
    const id = row.id ?? `${row.providerId}:${row.model}:${row.effort}`;
    const result = { ...row, id, modelKey: row.modelKey ?? `${row.providerId}:${row.model}`,
      provider: row.provider ?? catalog.providers?.[row.providerId] ?? row.providerId,
      endpointModel: row.model, model: row.comparisonModel || row.model };
    const sourcesFor = (metric, field) => {
      if (metric.sources) return metric.sources;
      const table = evidence?.sources || composite.sources || [];
      return (metric.sourceIds || evidence?.rows?.[id]?.[field] || []).map(sourceId => table[sourceId]).filter(Boolean);
    };
    const hydrate = (metric, field) => ({ ...metric, method: composite.methods?.[metric.methodId] ?? metric.method, sources: sourcesFor(metric, field) });
    for (const field of ['quality', 'inputPerMillion', 'outputPerMillion', 'costPerTask', 'tokensPerSecond', 'prefillTokensPerSecond', 'ttftMs']) {
      if (row[field]) result[field] = hydrate(row[field], field);
    }
    // Lean rows omit the blended price; it is the 3:1 input/output mix, or the input method for local rows.
    const { inputPerMillion: input, outputPerMillion: output } = result;
    if (row.blendedPerMillion) result.blendedPerMillion = hydrate(row.blendedPerMillion, 'blendedPerMillion');
    else if (input && output) result.blendedPerMillion = {
      value: (3 * input.value + output.value) / 4, estimated: Boolean(input.estimated || output.estimated),
      method: row.localInference ? input.method : BLENDED_METHOD,
      sources: [...new Map([...input.sources, ...output.sources].map(source => [source.url + source.retrievedAt, source])).values()],
    };
    result.needsResearch = row.needsResearch ?? (!result.quality || Boolean(result.quality.estimated) || !input || !output || Boolean(input.estimated || output.estimated));
    return result;
  }), [composite, catalog, evidence]);
  const providers = useMemo(() => [...new Map(rows.map(row => [row.providerId, row.provider])).entries()], [rows]);
  const scoped = useMemo(() => rows.filter(row => !settings.provider || row.providerId === settings.provider), [rows, settings.provider]);
  const models = useMemo(() => [...new Set(scoped.map(row => row.model))].sort(), [scoped]);
  const efforts = useMemo(() => [...new Set(scoped.map(row => row.effort))].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b)), [scoped]);
  const selected = useMemo(() => scoped.filter(row => (settings.models === null || settings.models.includes(row.model)) && (settings.efforts === null || settings.efforts.includes(row.effort))), [scoped, settings.models, settings.efforts]);
  const axis = AXES.find(({ id }) => id === settings.priceId) || AXES[0];
  const scoreOnly = axis.id === 'scoreOnly';
  const log = !scoreOnly && settings.log;
  const scoredModels = useMemo(() => scoreOnly ? [...new Set(selected.filter(row => row.quality &&
    (showEstimates || !row.quality.estimated)).map(row => row.model))].sort() : [], [selected, scoreOnly, showEstimates]);
  const modelPositions = useMemo(() => new Map(scoredModels.map((model, i) => [model, i])), [scoredModels]);
  const money = axis.kind === 'money';
  const axisNoun = AXIS_NOUN[axis.kind];
  const axisTitle = AXIS_TITLE[axis.kind];
  const unmeasuredLocalCount = !scoreOnly && selected.filter(row => isUnmeasuredLocal(row, axis)).length;
  const plotCandidates = useMemo(() => selected.flatMap(row => {
    const x = scoreOnly ? modelPositions.get(row.model) : row[axis.id]?.value;
    const estimated = row.quality?.estimated || row[axis.id]?.estimated;
    if (!row.quality || x == null || (!showEstimates && estimated) || (log && x <= 0)) return [];
    return [{ ...row, x, y: row.quality.value, label: `${row.model} (${row.effort})${estimated ? ' ≈' : ''}` }];
  }), [selected, axis, showEstimates, scoreOnly, modelPositions, log]);
  // Identical points of one model combine across providers AND efforts: a single
  // published score with no effort split is carried to every effort as an
  // estimate, and N stacked dots read like N measurements that agree.
  const plotted = useMemo(() => [...plotCandidates.reduce((unique, row) => {
    const key = `${row.model}:${row.quality.benchmark}:${row.x}:${row.y}:${row.quality.estimated}:${row[axis.id]?.estimated}`;
    const prior = unique.get(key);
    if (prior) {
      if (!prior.providers.includes(row.provider)) prior.providers.push(row.provider);
      prior.provider = prior.providers.join(', ');
      if (!prior.efforts.includes(row.effort)) prior.efforts.push(row.effort);
    } else unique.set(key, { ...row, providers: [row.provider], efforts: [row.effort] });
    return unique;
  }, new Map()).values()].map(point => {
    if (point.efforts.length < 2) return point;
    const efforts = point.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
    // A range only when no effort between them scored differently; otherwise list them.
    const contiguous = efforts.every((e, i) => !i || EFFORTS.indexOf(e) - EFFORTS.indexOf(efforts[i - 1]) === 1);
    const effort = contiguous ? `${efforts[0]}–${efforts.at(-1)}` : efforts.join(', ');
    return { ...point, effort, label: `${point.model} (${effort}, same score)${point.quality.estimated || point[axis.id]?.estimated ? ' ≈' : ''}` };
  }), [plotCandidates, axis]);
  const excludedCount = selected.length - plotCandidates.length;
  const groups = useMemo(() => {
    const result = new Map();
    for (const row of plotted) {
      if (!result.has(row.modelKey)) result.set(row.modelKey, []);
      result.get(row.modelKey).push(row);
    }
    return [...result].map(([key, points]) => ({ key, points: points.sort((a, b) => EFFORTS.indexOf(a.efforts?.[0] ?? a.effort) - EFFORTS.indexOf(b.efforts?.[0] ?? b.effort)) }));
  }, [plotted]);
  const toggle = (key, value, all) => update({ [key]: (settings[key] ?? all).includes(value) ? (settings[key] ?? all).filter(item => item !== value) : [...(settings[key] ?? all), value] });
  const selectedModels = settings.models === null ? models : settings.models;
  const researchCount = rows.filter(row => row.needsResearch).length;
  const filters = [
    `${formatCount(models.filter(model => selectedModels.includes(model)).length)} of ${formatCount(models.length)} models`,
    settings.efforts !== null && `${formatCount(efforts.filter(effort => settings.efforts.includes(effort)).length)} of ${formatCount(efforts.length)} efforts`,
    !showEstimates && 'no estimates',
    log && 'log scale',
  ].filter(Boolean).join(', ');

  return <div className="@container mx-auto w-full min-w-0 space-y-3 p-3 md:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="text-lg font-semibold">{axisTitle} vs. intelligence</h2><p className="text-sm text-port-text-muted">Compare generations, peers and reasoning efforts across your selectable models.</p></div>
      <div className="flex flex-wrap gap-2">
        {catalog && <button type="button" className={buttonClass} onClick={reload} disabled={loading}>{loading ? 'Loading…' : 'Reload data'}</button>}
        {catalog && <button type="button" className={toggleButtonClass(researchOpen)} aria-expanded={researchOpen} onClick={() => setResearchOpen(open => !open)}>
          Research gaps ({formatCount(researchCount)})
        </button>}
      </div>
    </div>
    {error && <ListLoadError what="the model comparison" error={error} onRetry={reload} retrying={loading} />}
    {researchOpen && <div ref={researchPanelRef}>
      <ComparisonResearch
        scope={researchScope}
        selectedModels={selectedModels}
        onScopeChange={setResearchScope}
      />
    </div>}
    {(catalog || !error) && <>
    <section className="min-w-0 rounded-xl border border-port-border bg-port-card p-3 space-y-2.5" aria-label="Comparison controls">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0"><label htmlFor="comparison-price" className="block text-xs mb-1">X axis</label><select className="max-w-full rounded-lg border border-port-border bg-port-bg p-2 text-sm pointer-coarse:min-h-11" id="comparison-price" value={axis.id} onChange={event => update({ priceId: event.target.value })}>{AXES.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</select></div>
        <div className="min-w-0 w-48 max-w-full"><label htmlFor="comparison-provider" className="block text-xs mb-1">Provider filter</label><select className="w-full rounded-lg border border-port-border bg-port-bg p-2 text-sm pointer-coarse:min-h-11" id="comparison-provider" value={settings.provider} onChange={event => update({ provider: event.target.value })}><option value="">All providers</option>{providers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></div>
      </div>
      {rows.length > 0 && <details className="text-sm">
        <summary className="cursor-pointer text-port-text-muted pointer-coarse:min-h-11 pointer-coarse:content-center">Models, efforts and chart options ({filters})</summary>
        <div className="mt-3 space-y-3">
          <ModelPicker models={models} selectedModels={settings.models}
            onSelect={models => update({ models })} onToggleModel={model => toggle('models', model, models)} />
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Effort toggles"><span className="text-xs font-medium text-port-text-muted mr-1">Effort</span><button type="button" className={toggleButtonClass(settings.efforts === null)} aria-pressed={settings.efforts === null} onClick={() => update({ efforts: null })}>All efforts</button>{efforts.map(effort => {
            const isPressed = settings.efforts === null || settings.efforts.includes(effort);
            return <button key={effort} type="button" className={toggleButtonClass(isPressed)} aria-pressed={isPressed} onClick={() => toggle('efforts', effort, efforts)}>{isPressed ? '✓ ' : ''}{effort}</button>;
          })}</div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <label className="flex items-center gap-2 pointer-coarse:min-h-11"><input type="checkbox" checked={showEstimates} onChange={event => setShowEstimates(event.target.checked)} />Include estimates</label>
            <label className="flex items-center gap-2 pointer-coarse:min-h-11"><input type="checkbox" checked={zoom} onChange={event => setZoom(event.target.checked)} />Fit axes to the points</label>
            {!scoreOnly && <label className="flex items-center gap-2 pointer-coarse:min-h-11"><input type="checkbox" checked={settings.log} onChange={event => update({ log: event.target.checked })} />Log {axisNoun} scale</label>}
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Chart height"><span className="text-xs font-medium text-port-text-muted mr-1">Chart height</span>{[420, 600, 720].map(height => <button key={height} type="button" className={toggleButtonClass(settings.height === height)} aria-pressed={settings.height === height} onClick={() => update({ height })}>{height}px</button>)}</div>
          </div>
        </div>
      </details>}
    </section>
    <section className="min-w-0 rounded-xl border border-port-border bg-port-card p-3" aria-label={`${axisTitle} versus intelligence chart`}>
      <h3 className="font-semibold">Artificial Analysis intelligence index {scoreOnly ? 'by model' : `vs. ${axis.label.replace(/ \(.*\)$/, '').toLowerCase()}`}</h3>
      {plotted.length ? <ComparisonPlot plotted={plotted} groups={groups} axis={axis} scoredModels={scoredModels} log={log} zoom={zoom} height={settings.height}
        chosen={settings.makers} onToggleMaker={name => toggle('makers', name)} /> : loading ? <p style={{ height: settings.height }} className="pt-10 text-center text-sm text-port-text-muted">Loading comparison…</p>
        : !rows.length ? <p className="p-10 text-center text-sm text-port-text-muted">No enabled provider lists a model to compare. <Link className="text-port-accent underline" to="/ai">Open Providers</Link></p>
        : <p className="p-10 text-center text-sm text-port-text-muted">{scoreOnly ? 'No intelligence scores match these filters.' : money ? 'No points match these choices. Plotting requires both an intelligence score and the selected cost metric. Available token prices appear in the effort value guide below even when benchmark results are missing.' : `No points match these choices. Plotting requires both an intelligence score and a measured ${axis.label.toLowerCase()}. Measure a local model in Models › Performance to plot it here.`}</p>}
      {rows.length > 0 && <p className="text-xs text-port-text-muted">{[
        `${formatCount(plotted.length)} points for ${formatCount(selected.length)} selected configurations`,
        plotCandidates.length > plotted.length && `${formatCount(plotCandidates.length - plotted.length)} identical points combined`,
        excludedCount > 0 && `${formatCount(excludedCount)} without this metric or excluded`,
        log && money && 'zero prices are hidden on a log scale',
      ].filter(Boolean).join(' · ')}. ≈ marks an estimate.</p>}
      {!money && unmeasuredLocalCount > 0 && <p className="mt-3 text-xs text-port-text-muted">{formatCount(unmeasuredLocalCount)} selected local configuration{unmeasuredLocalCount === 1 ? ' is' : 's are'} not measured on this axis and stay unplotted. <Link className="text-port-accent underline" to="/models/performance/tuning">Benchmark local models side by side</Link> to fill it.</p>}
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer text-port-text-muted pointer-coarse:min-h-11 pointer-coarse:content-center">How to read these numbers</summary>
        <div className="mt-2 max-w-4xl space-y-2 text-port-text-muted">
          <p>{scoreOnly ? 'Every selected model with a score can plot here, even without published task costs or measured speed.' : axis.localOnly
            ? `${axis.label.replace(/ \(.*\)$/, '')} is measured only on this machine, by Models › Performance assessments (the backend-defaults reading of the current machine state wins). API routes publish no comparable figure, so only local runtimes plot here.`
            : !money
            ? 'API speeds are published output tokens per second for that provider route. Local speeds are measured on this machine (mean across the runs of its latest Models › Performance assessment) and stay unplotted until a model is assessed; public figures for other hardware are never used for a local build.'
            : axis.id === 'costPerTask'
            ? 'Task cost includes the token usage of each model and effort on the benchmark version used for that point. It is an API reference cost, not a quote for your workload or subscription. Missing task costs stay unplotted until researched; token rates are never substituted.'
            : 'Token price is the rate per token, not cost per task. Higher effort can use more reasoning tokens at the same rate, so vertical effort curves do not mean equal task cost. Choose Cost per benchmark task to compare reasoning expense.'}</p>
          {money && <p>Local inference shows $0 API charges; hardware and electricity are excluded.</p>}
          <p>Each point uses the newest index version published for that exact model and effort, and the versions use different workloads, so compare across versions with care. An effort without a score is estimated from the model’s other efforts within one version. Local builds use estimates from the public base model. Point at the chart, or open the evidence table, for the version and source of a score.</p>
        </div>
      </details>
    </section>
    {rows.length > 0 && <>
    <ComparisonValueGuide rows={selected} onConfigureResearch={() => {
      setResearchScope('all'); setResearchOpen(true);
      requestAnimationFrame(() => researchPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }} />
    {!scoreOnly && <GenerationDelta rows={selected} axis={axis} />}
    <SelectedEvidence selected={selected} axis={scoreOnly ? AXES[0] : axis} onOpen={() => setEvidenceRequested(true)} />
    </>}
    </>}
  </div>;
}
