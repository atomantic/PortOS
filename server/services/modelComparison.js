/**
 * Shipped public reference data and machine-local PortOS benchmark observations.
 *
 * Storage: `file-primary` (`data/model-comparison.json`) — machine-local, never
 * federated, because provider access and run interpretation are install-specific.
 * Inspectable/importable JSON with no app-record relations; schema v1 is seeded,
 * future/malformed versions are rejected and writes serialize while keeping the
 * last good catalog. The public view merges shipped evidence on read and persists
 * no derived store. Rsync backups include it.
 */
import { join } from 'node:path';
import { ServerError } from '../lib/errorHandler.js';
import { readFile } from 'node:fs/promises';
import { PATHS } from '../lib/paths.js';
import { atomicWrite } from '../lib/fileCore.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { buildModelComparisonComposite } from '../lib/modelComparisonComposite.js';
import { modelComparisonCatalogSchema, modelComparisonImportSchema } from '../lib/modelComparisonValidation.js';

const queueWrite = createFileWriteQueue();
const catalogPath = () => join(PATHS.data, 'model-comparison.json');
const shippedCatalogPath = () => join(PATHS.root, 'data.reference/model-comparison.json');
let publicCatalogCache;
const compositeCache = new WeakMap();
const isPortosBenchmarkObservation = row => row?.id?.startsWith('portos:')
  || /^PortOS Task Bench v\d+\b/.test(row?.benchmark || '');
const hasPortosRunSource = row => [
  row?.quality, row?.costPerTask, row?.inputPerMillion, row?.outputPerMillion,
  row?.reasoningPerMillion, row?.responseSeconds, row?.tokensPerSecond,
  row?.tokensPerRun, row?.inputTokens, row?.outputTokens, row?.apiEquivalentCost, row?.quota,
].some(metric => typeof metric?.source?.url === 'string'
  && /^portos:\/\/model-comparison\/[0-9a-f-]{36}$/i.test(metric.source.url));

// This shipped label was clarified without changing the benchmark's dataset or
// scoring. Normalize the exact legacy name at read/import boundaries so upgrades
// retain stable observation ids without relaxing semantic identity checks.
const normalizeCatalog = catalog => ({
  ...catalog,
  observations: catalog.observations.map(row => row.benchmark === 'LiveCodeBench (generation, pass@1, 2023-05-08 to 2025-04-07)'
    ? { ...row, benchmark: 'LiveCodeBench generation pass@1 (1,055 problems; 2023-05-08 to 2025-04-07)' }
    : row),
});

const readLocalCatalog = (path = catalogPath()) => readFile(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

function parseCatalog(raw) {
  // A malformed or future-version catalog must surface an error, never be
  // replaced with an empty store by the next import.
  return normalizeCatalog(modelComparisonCatalogSchema.parse(JSON.parse(raw.toString('utf8'))));
}

export async function getModelComparison() {
  return parseCatalog(await readLocalCatalog() ?? await readFile(shippedCatalogPath()));
}

/** Public comparison data always comes from the shipped catalog, never local files. */
function publicShippedCatalog(catalog) {
  return {
    ...catalog,
    observations: catalog.observations.filter(row =>
      !isPortosBenchmarkObservation(row) && !hasPortosRunSource(row)),
  };
}

/** Local task-benchmark history is exposed only to Models → Performance. */
export async function getPortosModelBenchmarkObservations() {
  const catalog = await getModelComparison();
  return {
    schemaVersion: catalog.schemaVersion,
    observations: catalog.observations.filter(isPortosBenchmarkObservation),
  };
}

async function mergeModelComparison(incoming) {
  const [current, publicCatalog] = await Promise.all([getModelComparison(), getPublicModelComparison()]);
  const rows = new Map([...current.observations, ...publicCatalog.observations].map(row => [row.id, row]));
  for (const row of incoming.observations) {
    const prior = rows.get(row.id);
    if (prior) {
      // Stable ids cannot silently change the meaning of existing evidence.
      for (const key of ['provider', 'model', 'effort', 'configuration', 'billing', 'benchmark']) {
        if (row[key] !== prior[key]) throw new ServerError(`Observation identity changed: ${row.id}`, { status: 409 });
      }
      for (const key of ['quality', 'costPerTask', 'apiEquivalentCost', 'inputPerMillion', 'outputPerMillion', 'reasoningPerMillion', 'responseSeconds', 'tokensPerSecond', 'tokensPerRun', 'inputTokens', 'outputTokens', 'quota']) {
        const before = prior[key];
        if (before && (!row[key] || Date.parse(row[key].source.retrievedAt) < Date.parse(before.source.retrievedAt))) row[key] = before;
      }
    }
    rows.set(row.id, row);
  }
  const result = modelComparisonCatalogSchema.parse({ schemaVersion: 1, observations: [...rows.values()] });
  await atomicWrite(catalogPath(), result);
  return result;
}

export function importModelComparison(input) {
  const incoming = normalizeCatalog(modelComparisonImportSchema.parse(input));
  if (incoming.observations.some(row => isPortosBenchmarkObservation(row) || hasPortosRunSource(row))) {
    throw new ServerError('PortOS benchmark observations can only be created by the explicit benchmark run.', { status: 400 });
  }
  return queueWrite(async () => {
    const result = await mergeModelComparison(incoming);
    publicCatalogCache = undefined;
    return result;
  });
}

export function recordPortosModelBenchmark(observation) {
  const incoming = modelComparisonImportSchema.parse({ schemaVersion: 1, observations: [observation] });
  if (!isPortosBenchmarkObservation(observation) || !hasPortosRunSource(observation)) {
    throw new ServerError('Invalid PortOS benchmark observation.', { status: 400 });
  }
  return queueWrite(() => mergeModelComparison(incoming));
}

/** Merge release evidence with researched local evidence without exposing run history. */
export async function getPublicModelComparison() {
  const localPath = catalogPath();
  const [shipped, local] = await Promise.all([readFile(shippedCatalogPath()), readLocalCatalog(localPath)]);
  // Object identity is the revision. Compare exact bytes to detect seed updates
  // and local file replacements while avoiding repeat JSON parsing and merging.
  if (publicCatalogCache?.localPath === localPath && publicCatalogCache.shipped.equals(shipped)
    && (local ? publicCatalogCache.local?.equals(local) : publicCatalogCache.local === null)) {
    return publicCatalogCache.catalog;
  }
  const publicShipped = publicShippedCatalog(parseCatalog(shipped));
  const catalog = local ? mergePublicCatalog(publicShipped, parseCatalog(local)) : publicShipped;
  publicCatalogCache = { localPath, shipped, local, catalog };
  return catalog;
}

function mergePublicCatalog(shipped, local) {
  const rows = new Map(shipped.observations.map(row => [row.id, row]));
  for (const row of local.observations) {
    if (isPortosBenchmarkObservation(row) || hasPortosRunSource(row)) continue;
    const prior = rows.get(row.id);
    if (!prior) { rows.set(row.id, row); continue; }
    for (const key of ['provider', 'model', 'effort', 'configuration', 'billing', 'benchmark']) {
      if (row[key] !== prior[key]) throw new ServerError(`Observation identity changed: ${row.id}`, { status: 409 });
    }
    const merged = { ...prior };
    for (const key of Object.keys(row)) {
      if (row[key]?.source && (!prior[key]?.source || Date.parse(row[key].source.retrievedAt) >= Date.parse(prior[key].source.retrievedAt))) merged[key] = row[key];
    }
    if (Object.keys(row).some(key => merged[key] === row[key] && row[key]?.source && merged[key] !== prior[key])) merged.notes = row.notes;
    rows.set(row.id, merged);
  }
  return { schemaVersion: 1, observations: [...rows.values()] };
}

export function getModelComparisonComposites(catalog, inventory, localPerformance, anchors) {
  const inputs = JSON.stringify([inventory, [...localPerformance]]);
  let entry = compositeCache.get(catalog);
  if (entry?.inputs !== inputs) {
    entry = { inputs, composites: new Map() };
    compositeCache.set(catalog, entry);
  }
  return anchors.map(anchor => {
    if (!entry.composites.has(anchor)) {
      entry.composites.set(anchor, buildModelComparisonComposite(catalog.observations, inventory, anchor, {
        localPerformance,
        compactMethods: true,
      }));
    }
    return entry.composites.get(anchor);
  });
}
