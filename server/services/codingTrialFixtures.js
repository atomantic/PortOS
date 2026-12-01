/** Versioned synthetic benchmarks, file allowlists and trusted patch staging for coding trials. */

import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServerError } from '../lib/errorHandler.js';

const root = fileURLToPath(new URL('../fixtures/model-tests/sandbox/', import.meta.url));
const verifier = 'codingTrialWorker.mjs';
const maxSourceBytes = 64 * 1024;
const checksum = (contents) => createHash('sha256').update(contents).digest('hex');

export const CODING_TRIALS_SUITE_VERSION = 1;
export const CODING_TRIALS_FIXTURES = [
  {
    id: 'cart-totals',
    label: 'Cart totals',
    test: 'cart-totals.test.mjs',
    inputs: {
      'cart-totals.test.mjs': '75147412706f79ce9c64130ec0d9918b0a5972f2de77b1e89e26f6064f66a841',
      'orders.json': '306743dd922162c375d0313eb5a4988d6e7224904e2844bc4f1b715bf7300bb4',
    },
    sources: { 'cart-totals.mjs': ['cartTotal', 'loadOrders'] },
    prompt: 'Repair cart-totals.mjs so that the provided cart-totals tests pass.',
  },
  {
    id: 'event-router',
    label: 'Event router',
    test: 'event-router.checks.mjs',
    inputs: { 'event-router.checks.mjs': '46b91c498255ebfaeb6fa8decd517b2f684b028ebb7b1a745b1219ff28d081ef' },
    sources: { 'route-key.mjs': ['routeKey'], 'event-router.mjs': ['dispatch'] },
    prompt: 'Repair route-key.mjs and event-router.mjs so that the provided event-router tests pass.',
  },
];

async function readTrialFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxSourceBytes) throw new Error('Invalid fixture file');
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw new Error('Fixture file changed during read');
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function inputsIntact(directory, fixture) {
  for (const [file, expected] of Object.entries(fixture.inputs)) {
    const contents = await readTrialFile(join(directory, file)).catch(() => null);
    if (!contents || checksum(contents) !== expected) return false;
  }
  return true;
}

export async function createTrialWorkspace(fixture, workspace) {
  const original = join(root, fixture.id);
  if (!await inputsIntact(original, fixture)) {
    throw new ServerError('The shipped coding trial fixture does not match its suite checksums.', { code: 'CODING_TRIAL_FIXTURE_INVALID' });
  }
  await cp(original, workspace, { recursive: true });
}

export function codingTrialPrompt(fixture) {
  return [
    fixture.prompt,
    'Read the tests and supporting files in the current directory. Edit only the named source files.',
    'Leave the supplied tests and data intact. The benchmark runs verification after you finish.',
  ].join(' ');
}

// A patch here is a bounded set of replacements/deletions for explicitly
// named files. No paths, commands, links or metadata from the agent are applied.
export async function stageTrialPatch(fixture, workspace, verification) {
  if (!await lstat(workspace).then((entry) => entry.isDirectory(), () => false) || !await inputsIntact(workspace, fixture)) {
    return 'tampered_tests';
  }
  const original = join(root, fixture.id);
  const patch = new Map();
  for (const name of Object.keys(fixture.sources)) {
    const before = await readTrialFile(join(original, name));
    let after;
    try {
      after = await readTrialFile(join(workspace, name));
    } catch {
      return 'wrong_patch';
    }
    if (!after?.equals(before)) patch.set(name, after);
  }
  if (!patch.size) return 'no_edit';

  await cp(original, verification, { recursive: true });
  const candidate = join(verification, 'candidate');
  await mkdir(candidate);
  await cp(join(root, verifier), join(verification, verifier));
  for (const name of Object.keys(fixture.inputs)) {
    if (name !== fixture.test) await cp(join(original, name), join(candidate, name));
  }
  for (const [file, exports] of Object.entries(fixture.sources)) {
    await cp(join(original, file), join(candidate, file));
    if (patch.has(file)) {
      const contents = patch.get(file);
      if (contents === null) await rm(join(candidate, file));
      else await writeFile(join(candidate, file), contents);
    }
    const adapter = [
      `import { invoke } from './${verifier}';`,
      ...exports.map((name) => `export const ${name} = (...args) => invoke(new URL('./candidate/${file}', import.meta.url).href, '${name}', args);`),
    ];
    await writeFile(join(verification, file), adapter.join('\n'));
  }
  return null;
}
