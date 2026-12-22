/**
 *  PortOS comparison v1: one stable index, calibrated evidence, explicit estimates.
 *
 * `buildModelComparisonComposite(observations, inventory, anchor)` derives a versioned sourced index
 * with calibrated and effort estimates, matching task-workload costs, route-specific price references,
 * zero API charges for local-inference inventory, output speed (published for API routes,
 * measured on this install for local runtimes), measured prefill speed and time to first token for
 * local runtimes, and explicit research gaps.
 */
import { catalogSlugForProviderModel } from './comparisonModelScope.js';

export const COMPARISON_ANCHOR = 'Artificial Analysis Intelligence Index v4.3.2';
export const CURRENT_COMPARISON_ANCHOR = 'Artificial Analysis Intelligence Index v5.0.1';
export const LATEST_COMPARISON_ANCHOR = 'latest';
const AA_INTELLIGENCE_INDEX = /^Artificial Analysis Intelligence Index v\d+\.\d+(?:\.\d+)?$/;
const newestIndexFirst = (a, b) => b.localeCompare(a, 'en', { numeric: true });
export const COMPARISON_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const effortKey = effort => effort === 'non-reasoning' ? 'none' : effort;
const slug = model => catalogSlugForProviderModel(model.replace(/:(free|batch)$/, '')) || model.replace(/^opencode\//, '');
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
// A family baseline is a research placeholder, never evidence of a generational gain.
const familyKey = model => {
  const name = model.toLowerCase();
  for (const pattern of [/(?:gpt)[^/]*(luna|sol|terra|astra)/, /claude[^/]*(haiku|sonnet|opus|fable)/, /gemini[^/]*(flash|pro)/]) {
    const match = pattern.exec(name);
    if (match) return `${name.includes('claude') ? 'claude' : name.includes('gemini') ? 'gemini' : 'gpt'}:${match[1]}`;
  }
  const gpt = /(?:^|[/])gpt-(\d+(?:\.\d+)?)(?:-|$)/.exec(name);
  if (gpt) return `gpt:${gpt[1]}`;
  return /(?:^|[/:-])(qwen|grok|nemotron|llama|gemma|muse|deepseek|kimi|glm|mistral|codestral|devstral|minimax|mimo|ling|nova|granite|solar|phi|command|lfm|ernie|hy|hunyuan|seed|reka|jamba|mixtral|kat|nex)(?=[^a-z]|$)/.exec(name)?.[1] || null;
};
const latest = (rows, field) => rows.filter(row => row[field]).sort((a, b) =>
  Date.parse(b[field].source.retrievedAt) - Date.parse(a[field].source.retrievedAt) || a.id.localeCompare(b.id))[0];
const evidenceMetric = (row, field, method, estimated = false) => row?.[field] ? {
  value: row[field].value, estimated: estimated || /^(?:PortOS|Publisher) estimate:/i.test(row[field].source.methodology), method, sources: [row[field].source],
} : null;
const derived = (value, metrics, method) => ({ value, estimated: true, method,
  sources: [...new Map(metrics.flatMap(metric => metric.sources).map(source => [source.url + source.retrievedAt, source])).values()],
});

const isNewerQuality = (row, prior) => !prior || Date.parse(row.quality.source.retrievedAt) > Date.parse(prior.quality.source.retrievedAt);
const keepNewestQuality = (map, key, row) => {
  if (isNewerQuality(row, map.get(key))) map.set(key, row);
};
const isMeasured = row => !/estimate:/i.test(row.quality.source.methodology);
const pushTo = (map, key, value) => {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
};

/** Least-squares mapping of one benchmark onto the anchor scale; null when the shared evidence cannot support it. */
function calibrateBenchmark(benchmark, entries, anchors, anchor) {
  const pairs = [...entries].filter(([key, row]) => anchors.has(key) && isMeasured(row) && isMeasured(anchors.get(key)));
  if (pairs.length < 3) return null;
  const xs = pairs.map(([, row]) => row.quality.value);
  const ys = pairs.map(([key]) => anchors.get(key).quality.value);
  const mx = mean(xs), my = mean(ys);
  const variance = xs.reduce((sum, x) => sum + (x - mx) ** 2, 0);
  const slope = xs.reduce((sum, x, index) => sum + (x - mx) * (ys[index] - my), 0) / variance;
  // Reject inverted or degenerate evidence.
  if (!Number.isFinite(slope) || slope <= 0) return null;
  const residual = Math.sqrt(mean(xs.map((x, index) => (my + slope * (x - mx) - ys[index]) ** 2)));
  if (residual > 10) return null;
  const pairEvidence = pairs.flatMap(([pairKey, pair]) => [evidenceMetric(pair, 'quality', benchmark), evidenceMetric(anchors.get(pairKey), 'quality', anchor)]);
  const method = `Calibrated ${benchmark} onto ${anchor}; ${pairs.length} shared configurations; RMS error ${residual.toFixed(1)} points.`;
  const min = Math.min(...xs), max = Math.max(...xs);
  // When mapping v5 onto v4.3.2, 10% excludes Fable 5.2 max (~14% past the
  // shared v5 max) and flattens it onto xhigh. 15% includes it while still
  // refusing a point far outside the fit (#15573).
  const margin = (max - min) * 0.15;
  const lo = min - margin, hi = max + margin;
  return [...entries].filter(([, row]) => row.quality.value >= lo && row.quality.value <= hi).map(([key, row]) => {
    const outside = row.quality.value < min || row.quality.value > max;
    const pointMethod = outside
      ? `${method} Extrapolated beyond the shared score range, within 15% of the shared span.`
      : method;
    return [key, derived(Math.max(0, Math.min(100, my + slope * (row.quality.value - mx))), [evidenceMetric(row, 'quality', benchmark), ...pairEvidence], pointMethod)];
  });
}

/** Fills an effort with no direct score from the sourced efforts of this exact model, never from another model. */
function sameModelEffortQuality(effort, knownEfforts, qualityAt) {
  const rank = COMPARISON_EFFORTS.indexOf(effort);
  const neighbors = knownEfforts.map(level => ({ rank: COMPARISON_EFFORTS.indexOf(level), metric: qualityAt(level) }))
    .filter(point => point.rank >= 0 && point.metric).sort((a, b) => a.rank - b.rank);
  if (rank >= 0 && neighbors.length) {
    const lower = neighbors.filter(point => point.rank < rank).at(-1);
    const upper = neighbors.find(point => point.rank > rank);
    if (lower && upper) return derived(lower.metric.value + (upper.metric.value - lower.metric.value) * (rank - lower.rank) / (upper.rank - lower.rank),
      [lower.metric, upper.metric], 'Linear interpolation between sourced effort levels of this exact model; effort steps are ordinal, not measured compute.');
    // Boundary efforts use the nearest exact-model evidence, with no invented gain.
    const nearest = neighbors.reduce((a, b) => Math.abs(a.rank - rank) <= Math.abs(b.rank - rank) ? a : b);
    return derived(nearest.metric.value, [nearest.metric], 'Nearest effort of this exact model; unknown effort improvement, low confidence.');
  }
  const sameModelEvidence = knownEfforts.map(qualityAt).filter(Boolean);
  return sameModelEvidence.length ? derived(median(sameModelEvidence.map(metric => metric.value)), sameModelEvidence,
    'Same-model configuration baseline; the published evaluation does not establish this requested effort. Low confidence, research required.') : null;
}

const SPECIALIST_ENDPOINT = /(?:embed|nvclip|lyria|video-detector|deplot|riva-translate|hy-mt|safeguard|gpt-audio|gpt-.*image)/i;
const UNATTRIBUTABLE_ROUTE = /(?:^|\/)(?:auto(?:-beta)?|free|fusion|pareto-code|bodybuilder|big-pickle|space-bunny-free|dflash)$|^stealth\//i;
const incomparableReasonFor = model => {
  if (SPECIALIST_ENDPOINT.test(model)) return 'Specialist endpoint: general-intelligence/task-cost evidence is not comparable. Published token rates remain available.';
  if (UNATTRIBUTABLE_ROUTE.test(model)) return 'Routing or undisclosed model: no fixed public model identity to score. Research requires an attributable model snapshot.';
  return null;
};
const isLocalBuild = (provider, model) => provider.localInference || /gguf|mlx|:\d+b|quantized/i.test(model);

// Speed/latency axes. Only decode speed has a published figure for API routes; prefill speed and
// time to first token are measured for local runtimes only.
const MEASURED_FIELDS = ['tokensPerSecond', 'prefillTokensPerSecond', 'ttftMs'];
const METRIC_FIELDS = ['quality', 'inputPerMillion', 'outputPerMillion', 'blendedPerMillion', 'costPerTask', ...MEASURED_FIELDS];

/** Repeated family/effort estimates share evidence and explanations. */
function internEvidence(rows, compactMethods) {
  const sources = [];
  const sourceIds = new Map();
  const methods = [];
  const methodIds = new Map();
  for (const row of rows) for (const field of METRIC_FIELDS) {
    const metric = row[field];
    if (!metric) continue;
    metric.sourceIds = metric.sources.map(source => {
      const key = JSON.stringify(source);
      if (!sourceIds.has(key)) { sourceIds.set(key, sources.length); sources.push(source); }
      return sourceIds.get(key);
    });
    delete metric.sources;
    if (compactMethods) {
      if (!methodIds.has(metric.method)) {
        methodIds.set(metric.method, methods.length);
        methods.push(metric.method);
      }
      metric.methodId = methodIds.get(metric.method);
      delete metric.method;
    }
  }
  return compactMethods ? { sources, methods } : { sources };
}

/** Preserve the full API view without modifying the cached summary. */
export function expandModelComparisonMethods({ methods, rows, ...composite }) {
  return { ...composite, rows: rows.map(row => {
    const expanded = { ...row };
    for (const field of METRIC_FIELDS) {
      if (!row[field]) continue;
      const { methodId, ...metric } = row[field];
      expanded[field] = { ...metric, method: methods[methodId] };
    }
    return expanded;
  }) };
}


/**
 * Lean projection for the scatter chart. Drops evidence references, null/false defaults and fields
 * the client derives (`id`, `modelKey`, `blendedPerMillion`, `needsResearch`, repeated provider names).
 * Never mutates the cached composite.
 */
export function buildModelComparisonChart({ rows, sources, ...composite }) {
  return { ...composite, view: 'chart', rows: rows.map(row => {
    const lean = { providerId: row.providerId, model: row.model, effort: row.effort };
    if (row.comparisonModel !== row.model) lean.comparisonModel = row.comparisonModel;
    if (row.incomparableReason) lean.incomparableReason = row.incomparableReason;
    if (row.localInference) lean.localInference = true;
    if (row.runtime) lean.runtime = row.runtime;
    for (const field of METRIC_FIELDS) {
      if (!row[field] || field === 'blendedPerMillion') continue;
      const { sourceIds, estimated, ...metric } = row[field];
      lean[field] = estimated ? { ...metric, estimated } : metric;
    }
    return lean;
  }) };
}

/** Per-row evidence references for the lazily loaded evidence table, keyed by row id. */
export function buildModelComparisonEvidence({ anchor, sources, rows }) {
  const byRow = {};
  for (const row of rows) {
    const fields = {};
    for (const field of METRIC_FIELDS) if (row[field]?.sourceIds?.length) fields[field] = row[field].sourceIds;
    if (Object.keys(fields).length) byRow[row.id] = fields;
  }
  return { anchor, sources, rows: byRow };
}

/** This machine's measurement of one axis for a local runtime row, or null (never zero). */
function localMeasured(provider, entry, localPerformance, field) {
  const measured = provider.runtime ? localPerformance?.get(`${provider.runtime}:${entry.model}`)?.[field] : null;
  return measured ? { value: measured.value, estimated: measured.estimated === true, method: measured.method, sources: [measured.source], measurement: measured.measurement } : null;
}

/**
 * Output speed for one row. A local runtime's speed is this machine's own measurement and never a
 * published figure (public numbers describe other hardware); an API route uses the published speed
 * of this exact model, preferring the same effort. Absent stays null, never zero.
 */
function speedFor(provider, entry, effort, modelRows, localPerformance) {
  if (provider.localInference) return localMeasured(provider, entry, localPerformance, 'tokensPerSecond');
  const withSpeed = modelRows.filter(row => row.tokensPerSecond?.value > 0);
  const row = latest(withSpeed.filter(row => effortKey(row.effort) === effort), 'tokensPerSecond') || latest(withSpeed, 'tokensPerSecond');
  return evidenceMetric(row, 'tokensPerSecond', row ? `Published output speed from ${row.provider}${effortKey(row.effort) === effort ? '' : ` (${row.effort} effort)`}: ${row.tokensPerSecond.source.methodology}` : '', false);
}

/** Never average raw scores from unlike evaluations. Calibrate only with >=3 shared configurations. */
export function buildModelComparisonComposite(observations, inventory, anchor = COMPARISON_ANCHOR, { localPerformance = null, compactMethods = false } = {}) {
  const slugCache = new Map();
  const modelSlug = model => {
    if (!slugCache.has(model)) slugCache.set(model, slug(model));
    return slugCache.get(model);
  };
  const identity = row => `${modelSlug(row.model)}:${effortKey(row.effort)}`;
  const byModel = new Map();
  const researchByIdentity = new Map();
  for (const row of observations) {
    pushTo(byModel, modelSlug(row.model), row);
    if (anchor === COMPARISON_ANCHOR && row.quality && row.benchmark === 'PortOS Research Index v1 (AA v4.3.2 scale)') keepNewestQuality(researchByIdentity, identity(row), row);
  }
  const scored = observations.filter(row => row.quality && !row.id.startsWith('portos:'));
  const mixed = anchor === LATEST_COMPARISON_ANCHOR;
  const anchors = new Map();
  // A late import of an older index must not replace a newer measurement.
  const measuredRows = mixed ? scored.filter(row => AA_INTELLIGENCE_INDEX.test(row.benchmark))
    .sort((a, b) => newestIndexFirst(a.benchmark, b.benchmark)) : scored.filter(row => row.benchmark === anchor);
  for (const row of measuredRows) {
    const key = identity(row);
    if (!anchors.has(key) || anchors.get(key).benchmark === row.benchmark) keepNewestQuality(anchors, key, row);
  }
  const families = new Map();
  for (const row of mixed ? [] : scored) {
    if (!families.has(row.benchmark)) families.set(row.benchmark, new Map());
    keepNewestQuality(families.get(row.benchmark), identity(row), row);
  }
  const calibrated = new Map();
  for (const [benchmark, entries] of families) {
    if (benchmark === anchor) continue;
    for (const [key, metric] of calibrateBenchmark(benchmark, entries, anchors, anchor) || []) pushTo(calibrated, key, metric);
  }
  const qualityFor = (model, effort) => {
    const key = identity({ model, effort });
    const published = anchors.get(key);
    if (published) {
      const metric = evidenceMetric(published, 'quality', published.benchmark);
      return mixed ? { ...metric, benchmark: published.benchmark } : metric;
    }
    const research = researchByIdentity.get(key);
    if (research) return evidenceMetric(research, 'quality', research.quality.source.methodology, true);
    const metrics = calibrated.get(key) || [];
    return metrics.length ? derived(median(metrics.map(metric => metric.value)), metrics, 'Median of calibrated public evaluations. ' + metrics.map(metric => metric.method).join(' ')) : null;
  };
  const familyAnchors = new Map();
  for (const row of mixed ? [] : anchors.values()) {
    const family = familyKey(row.model);
    if (family) pushTo(familyAnchors, family, row);
  }
  const rows = [];
  for (const provider of inventory) for (const entry of provider.models) {
    const incomparableReason = incomparableReasonFor(entry.model);
    const modelRows = byModel.get(modelSlug(entry.model)) || [];
    const knownEfforts = [...new Set(modelRows.filter(row => row.quality && (!mixed || AA_INTELLIGENCE_INDEX.test(row.benchmark))).map(row => effortKey(row.effort)))];
    const benchmarkAt = effort => anchors.get(identity({ model: entry.model, effort }))?.benchmark;
    const fallbackBenchmark = mixed ? knownEfforts.map(benchmarkAt).filter(Boolean).sort(newestIndexFirst)[0] : null;
    const fallbackEfforts = mixed ? knownEfforts.filter(effort => benchmarkAt(effort) === fallbackBenchmark) : knownEfforts;
    const efforts = entry.efforts.length ? entry.efforts : knownEfforts.length ? knownEfforts : ['unspecified'];
    const family = familyKey(modelSlug(entry.model));
    const familyRows = familyAnchors.get(family) || [];
    const baseline = (field, candidates) => {
      const values = candidates.filter(row => row[field] && (field === 'quality' || row[field].value > 0));
      if (!values.length) return null;
      const metrics = values.map(row => evidenceMetric(row, field, anchor));
      return derived(median(metrics.map(metric => metric.value)), metrics,
        `Low-confidence family baseline, not a measurement of this model: median of ${values.length} ${family} reference configurations (${[...new Set(values.map(row => row.model))].slice(0, 3).join(', ') + (values.length > 3 ? ', …; full evidence below' : '')}). No generational improvement or endpoint price is known; research required. Reference range ${Math.min(...metrics.map(metric => metric.value)).toFixed(2)}–${Math.max(...metrics.map(metric => metric.value)).toFixed(2)}.`);
    };
    const localCost = () => ({ value: 0, estimated: false, sources: [],
      method: 'Local inference: $0 API charges. Hardware, electricity and runtime opportunity costs are excluded; throughput is not a dollar price.',
    });
    const price = field => {
      if (provider.localInference) return localCost();
      // Exact endpoint/tier first; otherwise show an explicitly labeled API reference.
      const route = row => /^OpenRouter routed model (.+); standard pricing tier$/.exec(row.configuration || '')?.[1];
      const standardTier = row => !/above \d|minimum \d|long.context|batch|:free/i.test(row.configuration || '');
      const exact = modelRows.filter(row => row[field] && (
        (row.model === entry.model && row.provider === provider.name && standardTier(row)) ||
        (provider.gateway === 'openrouter' && route(row) === entry.model) ||
        (entry.model.startsWith('opencode/') && /OpenCode Zen/i.test(row.provider) && standardTier(row) && row.model.replace(/^opencode\//, '') === entry.model.slice('opencode/'.length))
      ));
      const standard = modelRows.filter(row => row[field] && standardTier(row));
      const firstParty = standard.filter(row => row.billing !== 'free' && /^(?:Artificial Analysis|Official API)/.test(row.benchmark));
      const row = latest(exact, field) || latest(firstParty, field) || latest(standard.filter(row => row.billing !== 'free'), field);
      return evidenceMetric(row, field, row ? `API reference from ${row.provider}: ${row[field].source.methodology}` : '', false) || baseline(field, familyRows);
    };
    for (const effort of efforts) {
      let quality = qualityFor(entry.model, effort) || sameModelEffortQuality(effort, fallbackEfforts, level => qualityFor(entry.model, level));
      if (mixed && quality && !quality.benchmark) quality = { ...quality, benchmark: fallbackBenchmark };
      if (!quality && !mixed) {
        const sameEffort = familyRows.filter(row => effortKey(row.effort) === effort);
        quality = baseline('quality', sameEffort.length ? sameEffort : familyRows);
      }
      if (quality && isLocalBuild(provider, entry.model)) {
        quality = { ...quality, ...derived(quality.value, [quality], 'Public base-model reference for a local build; quantization and runtime differences have not been measured. ' + quality.method) };
      }
      if (incomparableReason) quality = null;
      const input = price('inputPerMillion'), output = price('outputPerMillion');
      const blended = input && output ? { ...derived((3 * input.value + output.value) / 4, [input, output], provider.localInference ? input.method : '3:1 uncached input/output token mix; USD per 1M total tokens. API reference, not subscription or local operating cost.'), estimated: input.estimated || output.estimated } : null;
      const published = mixed ? anchors.get(identity({ model: entry.model, effort })) : null;
      const taskBenchmark = mixed ? published?.benchmark : anchor;
      const taskRow = taskBenchmark && latest(modelRows.filter(row =>
        effortKey(row.effort) === effort && row.benchmark === taskBenchmark &&
        (!published || (row.provider === published.provider && row.configuration === published.configuration))), 'costPerTask');
      rows.push({ id: `${provider.id}:${entry.model}:${effort}`, providerId: provider.id, provider: provider.name,
        model: entry.model, comparisonModel: modelSlug(entry.model), modelKey: `${provider.id}:${entry.model}`, effort, quality, incomparableReason,
        inputPerMillion: input, outputPerMillion: output, blendedPerMillion: blended,
        costPerTask: incomparableReason ? null : provider.localInference ? localCost() : evidenceMetric(taskRow, 'costPerTask', `${taskBenchmark} task cost; API reference`, false),
        tokensPerSecond: speedFor(provider, entry, effort, modelRows, localPerformance),
        prefillTokensPerSecond: provider.localInference ? localMeasured(provider, entry, localPerformance, 'prefillTokensPerSecond') : null,
        ttftMs: provider.localInference ? localMeasured(provider, entry, localPerformance, 'ttftMs') : null,
        // Local rows can be measured here; an API row's missing speed is a research gap instead.
        localInference: provider.localInference === true,
        runtime: provider.localInference ? provider.runtime || null : null,
        needsResearch: !quality || quality.estimated || !input || !output || input.estimated || output.estimated,
      });
    }
  }
  return { version: 1, anchor, ...internEvidence(rows, compactMethods), rows };
}
