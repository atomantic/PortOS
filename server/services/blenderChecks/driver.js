/**
 * Run the PortOS native check driver (py/portos_check_driver.py) on one staged asset inside the enforced OS sandbox.
 *
 * The staged files are the driver, the shared review light, the job and the
 * asset's own bytes. The worker has no network, cannot start a process and can
 * read nothing outside its workspace, so a path written inside the asset (an
 * FBX texture) reaches nothing. There is no run outside the sandbox.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { blenderCheckExpression } from '../../lib/blenderCheckRecipes.js';
import { codeAnimationWorkerFailure } from '../../lib/codeAnimation/containment.js';
import { runBlenderDriverScript } from '../blenderWorkspace/worker.js';
import { runContainedWorker } from '../codeAnimation/containedWorker.js';

const DRIVER = 'portos_check_driver.py';
const PREFIX = 'PORTOS_CHECK ';
const GIB = 1024 ** 3;
export const BLENDER_CHECK_LIMITS = Object.freeze({ wallSeconds: 600, memoryBytes: 8 * GIB, diskBytes: GIB, maxFiles: 2000, openFiles: 1024 });
export const BLENDER_CHECK_SAMPLES = 16;

// Literal URLs, not a directory walk: the test memo (scripts/lib/testMemo.js) can only key a read it can see.
const STAGED_DRIVER_FILES = Object.freeze([
  [DRIVER, new URL('./py/portos_check_driver.py', import.meta.url)],
  ['portos_review_light.py', new URL('../blenderModels/py/portos_review_light.py', import.meta.url)],
]);
export const BLENDER_CHECK_STAGED_PATHS = STAGED_DRIVER_FILES.map(([path]) => path);

/** The driver files as staged, with one hash over all of them. */
export async function readBlenderCheckDriver() {
  const files = await Promise.all(STAGED_DRIVER_FILES.map(async ([path, url]) => ({ path, content: await readFile(url) })));
  const hash = createHash('sha256');
  for (const { path, content } of files) hash.update(`${path}\0${content.length}\0`).update(content);
  return { files, sha256: hash.digest('hex') };
}

function parseLine(line) {
  if (!line.startsWith(PREFIX)) return null;
  try {
    const event = JSON.parse(line.slice(PREFIX.length));
    return event && typeof event === 'object' ? event : null;
  } catch { return null; }
}

const ENDINGS = { canceled: 'canceled', time: 'timed-out', memory: 'memory-limit', disk: 'disk-limit', files: 'file-limit', 'file-size': 'file-limit', 'output-invalid': 'invalid-output' };
// An importer's message can quote the staged path, which names a folder on this computer.
const withoutFolders = (message) => message.replace(/(?:\/[^\s/'":]+)+\/(?=[^\s/'":]+)/g, '');

/**
 * Check `asset` (`{ format, bytes }`) with `recipe` (`{ views, looks, expressions, size }`).
 * `onOutput(dir, outputs)` runs only for a completed run. Resolves `{ failure }`:
 * null, or `{ code, stage, message }`.
 */
export async function runBlenderCheckDriver({ tool, driver, asset, recipe, limits = BLENDER_CHECK_LIMITS, signal, onStage = () => {}, onOutput }) {
  let stage = 'start';
  let worker = null;
  let reported = false;
  const job = {
    format: asset.format, views: recipe.views, looks: recipe.looks, expressions: recipe.expressions.map(blenderCheckExpression),
    size: recipe.size, samples: BLENDER_CHECK_SAMPLES, threads: Math.min(8, availableParallelism()),
  };
  const run = await runBlenderDriverScript({
    tool: { executable: tool.executable, worker: async (options) => { worker = await runContainedWorker(options); return worker; } },
    entrypoint: DRIVER,
    files: [...driver.files, { path: 'job.json', content: JSON.stringify(job) }, { path: `asset.${asset.format}`, content: asset.bytes }],
    limits,
    signal,
    parseLine,
    onEvent: (event) => {
      if (event.event === 'error') reported = true;
      if (event.event === 'stage' && typeof event.stage === 'string') {
        stage = event.stage.slice(0, 32);
        onStage(stage);
      }
    },
    onOutput,
  });
  if (run.ok) return { failure: null };
  const code = ENDINGS[worker.reason] ?? (reported ? 'check-failed' : worker.signal || worker.exitCode > 128 ? 'crashed' : 'exited');
  return { failure: { code, stage, message: code === 'check-failed' ? withoutFolders(String(run.error)) : codeAnimationWorkerFailure(worker) } };
}
