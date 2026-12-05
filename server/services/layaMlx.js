/** Explicit Laya-MLX install and scoring. No boot hooks or prompt persistence; scoring runs on the warm worker in `layaMlxWorker.js`. */
import { notifyLayaStatus } from './layaMlxEvents.js';
import { isLayaWorkerBusy, isLayaWorkerResident, requestLayaWorker, stopLayaWorker } from './layaMlxWorker.js';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { PATHS } from '../lib/paths.js';
import { isAppleSilicon } from '../lib/platform.js';
import { LAYA_MLX, layaQuestionsRequestSchema, layaScoreRequestSchema, normalizeLayaAnswer } from '../lib/layaMlx.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';

const execFileAsync = promisify(execFile);
const root = () => join(PATHS.data, 'python', 'laya-mlx');
const python = () => join(root(), 'venv', 'bin', 'python3');
const model = () => join(root(), 'model');
const marker = () => join(root(), 'installed.json');
const script = () => join(PATHS.root, 'scripts', 'ml', 'run_laya_mlx.py');
let installation = null;
let stage = null;
let installError = null;
const failure = code => ({ ok: false, code });
// A signal or exit code only: an exec error's message carries argv and local paths.
// It separates an interpreter crash (a signal) from a network or disk failure (an exit).
const failureReason = (error) => {
  if (typeof error?.signal === 'string' && error.signal) return `signal ${error.signal}`;
  if (Number.isInteger(error?.code)) return `exit ${error.code}`;
  if (typeof error?.code === 'string' && /^[A-Z_]{1,48}$/.test(error.code)) return error.code;
  return 'no exit detail';
};

// These processes receive neither provider credentials nor arbitrary Python paths.
function environment(offline = true) {
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']
    .filter(key => process.env[key] != null).map(key => [key, process.env[key]]));
  return { ...env, PYTHONNOUSERSITE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
    TOKENIZERS_PARALLELISM: 'false', ...(offline ? { HF_HUB_OFFLINE: '1' } : {}) };
}

export async function getLayaStatus() {
  const supported = isAppleSilicon();
  const installed = await readFile(marker(), 'utf8').then(JSON.parse).catch(() => null);
  const ready = supported && installed?.revision === LAYA_MLX.revision
    && installed?.runtimeRevision === LAYA_MLX.runtimeRevision
    && existsSync(python()) && ['model.safetensors', 'rl_agent_config.json', 'encoder/config.json', 'tokenizer/tokenizer.json']
      .every(file => existsSync(join(model(), file)));
  const incomplete = supported && !ready && (existsSync(marker()) || existsSync(python()) || existsSync(model()));
  return { ...LAYA_MLX, supported, ready: !!ready, incomplete, installing: !!installation, stage, installError,
    scoring: isLayaWorkerBusy(), resident: isLayaWorkerResident(),
    ...(usesInstallSidecars() ? {} : { available: false, reason: ISOLATED_SIDECARS_REASON }) };
}

async function performInstall() {
  const { detectVenvBasePythonSync, installLockedRuntime } = await import('../lib/pythonSetup.js');
  stage = 'python';
  notifyLayaStatus();
  const base = detectVenvBasePythonSync();
  if (!base) throw new Error('python');
  await execFileAsync(base, ['-c', 'import sys,platform; assert sys.version_info >= (3,11) and platform.machine() == "arm64" and int(platform.mac_ver()[0].split(".")[0]) >= 14'],
    { env: environment(), timeout: 10000, maxBuffer: 4096 });
  await mkdir(root(), { recursive: true });
  stage = 'runtime';
  notifyLayaStatus();
  const { streamResumableDownload } = await import('../lib/downloadPreflight.js');
  const staging = await mkdtemp(join(root(), 'runtime-'));
  try {
    const archive = join(staging, 'laya-mlx.zip');
    await streamResumableDownload({
      url: `https://codeload.github.com/mizorewww/laya-mlx/zip/${LAYA_MLX.runtimeRevision}`,
      destPath: archive,
      expectedSha256: LAYA_MLX.runtimeArchiveSha256,
      signal: AbortSignal.timeout(60_000),
    });
    // Preserve an existing installation until the replacement archive passes verification.
    await unlink(marker()).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await execFileAsync(base, ['-m', 'venv', '--clear', join(root(), 'venv')], { env: environment(), timeout: 120000, maxBuffer: 4096 });
    const locked = installLockedRuntime(python(), 'laya-mlx', () => {}, { preferUv: true, env: environment(false),
      sourceInstalls: [['install', '--force-reinstall', '--no-index', '--no-deps', '--no-build-isolation', archive]] });
    const timer = setTimeout(locked.kill, 600000);
    const installed = await locked.promise.finally(() => clearTimeout(timer));
    if (!installed.ok) throw new Error('runtime');
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  stage = 'model';
  notifyLayaStatus();
  await execFileAsync(python(), [script(), 'download', model(), LAYA_MLX.repository, LAYA_MLX.revision],
    { env: environment(false), timeout: 1200000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' });
  stage = 'verify';
  notifyLayaStatus();
  await execFileAsync(python(), [script(), 'verify', model()],
    { env: environment(), timeout: 120000, maxBuffer: 4096, killSignal: 'SIGKILL' });
  await writeFile(`${marker()}.tmp`, JSON.stringify(LAYA_MLX));
  await rename(`${marker()}.tmp`, marker());
}

export async function installLaya() {
  if (!isAppleSilicon()) return failure('laya-unsupported');
  if (!installation) {
    installError = null;
    // The install rebuilds the virtualenv a resident worker is running from.
    stopLayaWorker();
    installation = performInstall().catch((error) => {
      installError = `laya-install-${stage}-failed`;
      console.error(`❌ Laya-MLX install failed at the ${stage} stage (${failureReason(error)})`);
    })
      .finally(() => { installation = null; stage = null; notifyLayaStatus(); });
    notifyLayaStatus();
  }
  return { ok: true, installing: true };
}

// Consulted only when a worker has to be started, so a resident worker costs no readiness probe.
async function workerTarget() {
  if (installation) return failure('laya-busy');
  const status = await getLayaStatus();
  if (!status.supported) return failure('laya-unsupported');
  if (!status.ready) return failure('laya-not-ready');
  return { ok: true, command: python(), args: [script(), 'serve', model()], options: { env: environment() } };
}

// The codes the worker itself may put on a whole reply. Anything else it says is not trusted as a code.
const WORKER_REPLY_CODES = ['laya-request-invalid', 'laya-scoring-failed'];

/**
 * Ask several closed-set questions about one premise in a single worker round trip.
 *
 * Resolves `{ ok: true, answers: { [id]: result }, elapsedMs }`, where each result is
 * a normalized answer or its own failure code: a question the runtime would truncate
 * is refused alone (`laya-context-too-long`) and the others are still answered.
 * Ungated on purpose: the callers own the feature check.
 */
export async function scoreLayaQuestions(input, { signal, timeoutMs } = {}) {
  const parsed = layaQuestionsRequestSchema.safeParse(input);
  if (!parsed.success) return failure('laya-request-invalid');
  if (installation) return failure('laya-busy');
  const started = Date.now();
  const { premise, questions } = parsed.data;
  // Never place the premise in argv, a temporary file, a log, or an error.
  const sent = await requestLayaWorker(workerTarget, {
    premise, questions: questions.map(({ id, instructions, options }) => ({ id, instructions, options })),
  }, { signal, ...(timeoutMs ? { timeoutMs } : {}) });
  if (!sent.ok) return sent;
  const { reply } = sent;
  if (typeof reply.code === 'string') return failure(WORKER_REPLY_CODES.includes(reply.code) ? reply.code : 'laya-response-invalid');
  if (!reply.answers || typeof reply.answers !== 'object') return failure('laya-response-invalid');
  const answers = {};
  for (const { id, options, minMargin } of questions) {
    const raw = Object.hasOwn(reply.answers, id) ? reply.answers[id] : null;
    answers[id] = raw?.code === 'laya-context-too-long'
      ? failure(raw.code)
      : normalizeLayaAnswer(raw, options, minMargin) ?? failure('laya-response-invalid');
  }
  return { ok: true, answers, elapsedMs: Date.now() - started };
}

export async function scoreLaya(input, signal) {
  const parsed = layaScoreRequestSchema.safeParse(input);
  if (!parsed.success) return failure('laya-request-invalid');
  const { premise, instructions, options, minMargin } = parsed.data;
  const scored = await scoreLayaQuestions({ premise, questions: [{ id: 'decision', instructions, options, minMargin }] }, { signal });
  if (!scored.ok) return scored;
  const answer = scored.answers.decision;
  return answer.ok ? { ...answer, elapsedMs: scored.elapsedMs } : answer;
}
