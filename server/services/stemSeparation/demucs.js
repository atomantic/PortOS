// Run Demucs on the best available device and collect its WAV output files.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { DEMUCS_REVISIONS } from '../../lib/music/demucsStemModes.js';
import { isAppleSilicon } from '../../lib/platform.js';
import { withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';
import { assertFileNotMediaManifest } from '../../lib/uploads.js';
import { treeEntryPath, walkTree } from '../../lib/walkTree.js';
import { ensureDemucsRuntime } from './demucsRuntime.js';

const DEMUCS_SCRIPT = join(import.meta.dirname, '../../../scripts/ml/separate_demucs.py');
const SEPARATE_TIMEOUT_MS = 60 * 60 * 1000;

export function _pickDemucsDevice({
  platform = process.platform, arch = process.arch, cudaAvailable = false, appleSilicon,
} = {}) {
  const silicon = appleSilicon ?? isAppleSilicon({ platform, arch });
  if (platform === 'darwin' && silicon) return 'mps';
  return cudaAvailable ? 'cuda' : 'cpu';
}

async function defaultCudaAvailable() {
  if (process.platform === 'darwin') return false;
  const { getCudaCapability } = await import('../../lib/cudaCapability.js');
  return (await getCudaCapability().catch(() => null))?.status === 'available';
}

/** Overall percent across Demucs's per-model progress bars. */
function createDemucsProgress(passes) {
  let pass = 0;
  let last = -1;
  return (line) => {
    const match = String(line).match(/(\d{1,3})%\|/);
    if (!match) return null;
    const pct = Math.min(100, Number(match[1]));
    if (pct < last) pass = Math.min(passes - 1, pass + 1);
    if (pct === last) return null;
    last = pct;
    return Math.min(100, Math.round((pass * 100 + pct) / passes));
  };
}

const demucsFailed = (message) => new ServerError(message, { status: 502, code: 'DEMUCS_FAILED' });

export async function runDemucs({
  audioPath, plan, progress, checkCancel, signal, isCancelled, handleOutput,
  deps: { run = runStreamingCommand, resolveBasePython, cudaAvailable = defaultCudaAvailable } = {},
}) {
  await assertFileNotMediaManifest(audioPath);
  checkCancel();
  progress({ stage: 'preparing' });
  const python = await ensureDemucsRuntime({ onProgress: progress, run, resolveBasePython, signal, isCancelled });
  checkCancel();
  const dir = await mkdtemp(join(tmpdir(), 'portos-demucs-'));
  const separate = (device) => {
    // An accelerator can fail after writing some stems. CPU output must be independent.
    const outDir = join(dir, device);
    const toPercent = createDemucsProgress(plan.passes);
    const detail = `Separating ${plan.flags.length ? 'vocals' : 'stems'} on ${device}`;
    progress({ stage: 'separating', detail, percent: 0 });
    const args = [DEMUCS_SCRIPT, ...plan.flags, '-n', plan.model, '--revision', DEMUCS_REVISIONS[plan.model],
      '-d', device, '-o', outDir, audioPath];
    return run(python, args, (line) => {
      const percent = toPercent(line);
      if (percent != null) progress({ stage: 'separating', detail, percent });
    }, {
      timeoutMs: SEPARATE_TIMEOUT_MS,
      splitRe: /[\r\n]+/,
      env: { ...withoutServerSecretsEnv(process.env), PYTORCH_ENABLE_MPS_FALLBACK: '1' },
      signal,
      isCancelled,
    });
  };

  try {
    let device = _pickDemucsDevice({ cudaAvailable: await cudaAvailable() });
    checkCancel();
    let result = await separate(device);
    checkCancel();
    if (!result.success && device !== 'cpu') {
      console.log(`↪️ Demucs on ${device} failed (${result.error}); retrying on cpu`);
      device = 'cpu';
      result = await separate(device);
      checkCancel();
    }
    if (!result.success) throw demucsFailed(`Demucs could not separate the audio: ${result.error}`);
    const entries = await walkTree(join(dir, device)).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const paths = new Map(entries.filter((entry) => entry.isFile())
      .map((entry) => [entry.name, treeEntryPath(entry)]));
    const outputs = Object.fromEntries(Object.entries(plan.outputs).map(([name, filename]) => {
      const path = paths.get(filename);
      if (!path) throw demucsFailed(`Demucs finished but wrote no ${filename}`);
      return [name, path];
    }));
    return await handleOutput(outputs);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((error) => {
      console.error(`❌ Demucs output cleanup failed: ${error.message}`);
    });
  }
}
