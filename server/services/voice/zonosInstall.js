/** Install the optional Apple Silicon Zonos engines on demand, sharing one isolated MLX environment. */
import { access, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, sha256File } from '../../lib/fileCore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureLockedVenv } from '../../lib/lockedPythonEnv.js';
import { LOCK_PROFILES } from '../../lib/pythonLockProfiles.js';
import { isAppleSilicon } from '../../lib/platform.js';
import { PATHS } from '../../lib/paths.js';
import { createRuntimeInstallJob, ensureInstallDirectory, runInstallStep, scrubbedInstallEnv } from '../../lib/runtimeInstallJob.js';
import { installPinnedAppleUv } from '../mkserveRuntimeInstall.js';

export const zonosRoot = join(homedir(), '.portos', 'zonos3');
export const zonosPython = join(zonosRoot, '.venv', 'bin', 'python3');
export const zonosScript = join(PATHS.root, 'scripts', 'ml', 'zonos_voice_worker.py');
export const zonosModels = Object.freeze({
  mini: { name: 'mlx-community/ZONOS3-Mini', revision: 'c3b1320037be83fdbe57586bd6678573de1789f4' },
  small: { name: 'mlx-community/ZONOS3-Small-nvfp4', revision: 'e6c2dd6044cc5b5419e3d71c2edeb87c72d4ed96' },
});
// The released MLX-Audio wheel in this lock lacks Small. The worker imports the pinned source ahead of it.
const source = 'd843eec455e89d62e08f2df05f50e54c6cf63408';
const { lockFile } = LOCK_PROFILES['qwen3-tts-mlx'];
const backend = join(zonosRoot, 'backend');
const marker = size => join(zonosRoot, size, '.portos-ready');
const identity = async size => [source, zonosModels[size].revision, await sha256File(lockFile)].join('.');
let notify = () => {};
export const zonosJob = createRuntimeInstallJob({ name: 'Zonos', onProgress: () => notify() });
const present = async path => access(path).then(() => true, () => false);

export async function zonosReady(size) {
  if (!isAppleSilicon() || zonosJob.status().busy) return false;
  const installed = await readFile(marker(size), 'utf8').catch(() => null);
  if (!installed || installed !== await identity(size)) return false;
  const files = size === 'mini' ? ['model.safetensors', 'voices.json', 'speaker_encoder/model.safetensors']
    : Array.from({ length: 8 }, (_, i) => `model-0000${i + 1}-of-00008.safetensors`);
  return (await Promise.all([zonosPython, join(backend, 'mlx_audio', 'tts', 'utils.py'),
    ...[...files, 'codec/model.safetensors', 'tokenizer.json', 'config.json'].map(file => join(zonosRoot, size, file))].map(present))).every(Boolean);
}

export async function zonosStatus() {
  const [mini, small] = await Promise.all(['mini', 'small'].map(zonosReady));
  const { busy, state, detail, context } = zonosJob.status();
  return { mini, small, supported: isAppleSilicon(), busy, state, size: context, detail };
}

async function provision({ signal, report, context: size }) {
  const { name, revision } = zonosModels[size];
  const env = scrubbedInstallEnv({ HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', HF_HUB_DISABLE_XET: '1' });
  for (const dir of [join(homedir(), '.portos'), zonosRoot, backend, join(zonosRoot, size)]) {
    await ensureInstallDirectory(dir, () => new ServerError('Invalid Zonos installation folder.', { status: 409 }));
  }
  await rm(marker(size), { force: true });
  const command = (file, args, cwd = zonosRoot) => runInstallStep(file, args, { signal, cwd, env, timeoutMs: 2 * 60 * 60_000 });
  const stamp = await identity(size);
  const common = join(zonosRoot, '.runtime');
  const runtimeId = stamp.replace(revision, '');
  if (await readFile(common, 'utf8').catch(() => null) !== runtimeId || !await present(zonosPython) || !await present(join(backend, 'mlx_audio'))) {
    await rm(common, { force: true });
    report('Preparing the pinned MLX backend');
    await command('git', ['init', '-q'], backend);
    await command('git', ['fetch', '--depth=1', 'https://github.com/Blaizzy/mlx-audio.git', source], backend);
    await command('git', ['checkout', '--detach', source], backend);
    const uv = await installPinnedAppleUv(zonosRoot, report, signal);
    await ensureLockedVenv({ uv, dir: join(zonosRoot, '.venv'), venvFlags: ['--clear'], python: 'cpython-3.12-macos-aarch64-none',
      lockFile, signal, cwd: zonosRoot, env, report });
    await atomicWrite(common, runtimeId);
  }
  report(`Downloading ${name} weights`);
  await command(zonosPython, ['-I', '-c', 'from huggingface_hub import snapshot_download; import sys; snapshot_download(sys.argv[1],revision=sys.argv[2],local_dir=sys.argv[3],allow_patterns=["*.json","*.npz","*.safetensors"],max_workers=3)',
    name, revision, size]);
  report('Checking model load');
  await command(zonosPython, ['-I', zonosScript, size, '--probe']);
  signal.throwIfAborted();
  await atomicWrite(marker(size), stamp);
}

export function changeZonos({ size, action }, onChange) {
  zonosJob.assertCanStart();
  if (!isAppleSilicon() || zonosJob.status().busy) throw new ServerError('Zonos requires an idle Apple Silicon runtime.', { status: 409 });
  notify = onChange;
  zonosJob.start({ context: size, detail: 'Preparing Zonos', steps: action === 'remove'
    ? async () => rm(join(zonosRoot, size), { recursive: true, force: true }) : provision });
}
