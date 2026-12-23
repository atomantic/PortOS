/**
 * Report unowned source files grouped by top-level directory against server/lib/featureAreas.js, or
 * (`--inventory`) list tracked files by the feature tier an audit prompt names.
 */
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { REPO_ROOT, trackedFiles } from '../lib/guardCorpus.js';
import { SHARED_CODE_DIRS, SHARED_CODE_FILES, areasForFile, getFeatureArea } from '../../server/lib/featureAreas.js';

const SOURCE_FILE = /\.(js|jsx|mjs)$/;
const TEST_OR_FIXTURE = /\.(test|spec|fixture|testFixtures)\.|\/(__tests__|__mocks__|fixtures|__fixtures__)\//;
const SAMPLE_LIMIT = 5;

function bucketFor(file) {
  const parts = file.split('/');
  if (parts.length <= 2) return parts[0];
  if (parts[0] === 'client' && parts[1] === 'src') return parts.slice(0, 3).join('/');
  return parts.slice(0, 2).join('/');
}

function isDeclaredShared(file) {
  if (Object.hasOwn(SHARED_CODE_FILES, file)) return true;
  return Object.keys(SHARED_CODE_DIRS).some((dir) => file.startsWith(`${dir}/`));
}

export function collectAreaDrift(root = REPO_ROOT) {
  const files = trackedFiles(root).filter((file) => SOURCE_FILE.test(file) && !TEST_OR_FIXTURE.test(file));
  const buckets = new Map();
  for (const file of files) {
    const directory = bucketFor(file);
    if (!buckets.has(directory)) buckets.set(directory, { directory, total: 0, shared: 0, unowned: [] });
    const entry = buckets.get(directory);
    entry.total += 1;
    if (areasForFile(file).length > 0) continue;
    if (isDeclaredShared(file)) {
      entry.shared += 1;
      continue;
    }
    entry.unowned.push(file);
  }

  const directories = [...buckets.values()]
    .map(({ directory, total, shared, unowned }) => ({
      directory,
      total,
      shared,
      unowned: unowned.length,
      examples: unowned.sort().slice(0, SAMPLE_LIMIT),
    }))
    .sort((a, b) => b.unowned - a.unowned || a.directory.localeCompare(b.directory));

  return { directories };
}

export function formatAreaDrift({ directories }) {
  return directories.map(({ directory, unowned, shared, examples }) => {
    const base = `${directory}: ${unowned} unowned`;
    const sharedSuffix = shared ? ` (${shared} declared shared)` : '';
    const sampleSuffix = examples.length ? ` — ${examples.map((file) => file.slice(directory.length + 1) || file).join(', ')}` : '';
    return `${base}${sharedSuffix}${sampleSuffix}`;
  }).join('\n');
}

/**
 * Tracked files grouped by tier. A file in no listed area is P1; P3 files are left out unless `keepP3`.
 * An unknown area id throws: a typo must not silently move files between tiers.
 */
export function collectTierInventory({ p0 = [], p2 = [], p3 = [], keepP3 = false, files = trackedFiles(REPO_ROOT) } = {}) {
  const tierByArea = new Map();
  for (const [tier, ids] of [['P0', p0], ['P2', p2], ['P3', p3]]) {
    for (const id of ids) {
      if (!getFeatureArea(id)) throw new Error(`Unknown feature area: ${id}`);
      if (tierByArea.has(id) && tierByArea.get(id) !== tier) throw new Error(`Feature area listed in two tiers: ${id}`);
      tierByArea.set(id, tier);
    }
  }
  const tiers = { P0: [], P1: [], P2: [], P3: [] };
  for (const file of files) {
    const owned = areasForFile(file).map(({ id }) => tierByArea.get(id));
    // Dormant wins: the prompt removes every P3 path from the inventory.
    const tier = ['P3', 'P0', 'P2'].find((candidate) => owned.includes(candidate)) ?? 'P1';
    tiers[tier].push(file);
  }
  if (!keepP3) tiers.P3 = [];
  return tiers;
}

export const formatTierInventory = (tiers) => Object.entries(tiers)
  .flatMap(([tier, files]) => files.map((file) => `${tier} ${file}`))
  .join('\n');

const USAGE = 'Feature area drift: --json\nAudit inventory by tier: --inventory [--p0=<ids>] [--p2=<ids>] [--p3=<ids>] [--keep-p3] [--json]';
// A repeated flag adds ids; an empty one is refused, or its files would pass silently as P1.
const idList = (values = [], tier) => values.flatMap((value) => {
  const ids = value.split(',').filter(Boolean);
  if (!ids.length) throw new Error(`--${tier} requires a feature area id`);
  return ids;
});

function runCli() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        inventory: { type: 'boolean' },
        p0: { type: 'string', multiple: true },
        p2: { type: 'string', multiple: true },
        p3: { type: 'string', multiple: true },
        'keep-p3': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    }));
  } catch (error) {
    console.error(`❌ audit:areas arguments: ${error.message}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.inventory) {
    let tiers;
    try {
      tiers = collectTierInventory({ p0: idList(values.p0, 'p0'), p2: idList(values.p2, 'p2'), p3: idList(values.p3, 'p3'), keepP3: values['keep-p3'] });
    } catch (error) {
      console.error(`❌ audit:areas inventory: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    console.log(values.json ? JSON.stringify(tiers, null, 2) : formatTierInventory(tiers));
    return;
  }
  if (values.p0 || values.p2 || values.p3 || values['keep-p3']) {
    console.error(`❌ audit:areas arguments: tier flags need --inventory\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  const report = collectAreaDrift();
  console.log(values.json ? JSON.stringify(report, null, 2) : formatAreaDrift(report));
}

if (isDirectlyInvoked(import.meta.url)) runCli();
