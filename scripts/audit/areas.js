/** Report unowned source files grouped by top-level directory against server/lib/featureAreas.js. */
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { REPO_ROOT, trackedFiles } from '../lib/guardCorpus.js';
import { SHARED_CODE_DIRS, SHARED_CODE_FILES, areasForFile } from '../../server/lib/featureAreas.js';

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

function runCli() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    }));
  } catch {
    console.error('Expected --json or --help.');
    process.exitCode = 1;
    return;
  }
  if (values.help) {
    console.log('Feature area drift: --json');
    return;
  }
  const report = collectAreaDrift();
  console.log(values.json ? JSON.stringify(report, null, 2) : formatAreaDrift(report));
}

if (isDirectlyInvoked(import.meta.url)) runCli();
