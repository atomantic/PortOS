/** Serialize private local Zonos renders, streaming short Mini WAVs to live calls while keeping studio takes whole. */
import { spawn } from '../../lib/childProcess.js';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { safeChildProcessOptions } from '../../lib/processEnv.js';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';
import { scrubbedInstallEnv } from '../../lib/runtimeInstallJob.js';
import { changeZonos, zonosJob, zonosModels, zonosPython, zonosReady, zonosRoot, zonosScript } from './zonosInstall.js';

const failure = (message, status = 502) => new ServerError(message, { status, code: 'ZONOS_SPEECH' });
let active;
let idle;
let rendering = false;

function stop(message = 'Zonos stopped.') {
  clearTimeout(idle);
  const old = active;
  active = null;
  old?.pending?.reject(failure(message));
  old?.child.kill('SIGKILL');
}
registerShutdownHook('zonos:stop', stop);

export function configureZonos(options, notify) {
  if (rendering) throw failure('Wait for the current Zonos take.', 409);
  stop();
  changeZonos(options, notify);
}

export async function listMiniVoices() {
  if (!await zonosReady('mini')) return [];
  const voices = JSON.parse(await readFile(join(zonosRoot, 'mini', 'voices.json'), 'utf8'));
  return Object.keys(voices).map(voice => ({ voice, name: voice, label: voice[0].toUpperCase() + voice.slice(1), downloaded: true }));
}

function getWorker(size) {
  if (active?.size === size) return active;
  stop();
  const child = spawn(zonosPython, ['-I', zonosScript, size], safeChildProcessOptions({
    cwd: zonosRoot, env: withSpawnCwdEnv(scrubbedInstallEnv({ HF_HUB_OFFLINE: '1' }, { network: false }), zonosRoot),
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  const worker = { child, size, pending: null };
  active = worker;
  const closed = () => {
    if (active === worker) stop('Zonos worker stopped. Check memory and repair the model in Voice Studio.');
  };
  child.once('error', closed);
  child.once('close', closed);
  child.stdin.on('error', closed);
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const request = worker.pending;
    if (!request || active !== worker || !line.startsWith('RESULT:')) return;
    try {
      const result = JSON.parse(line.slice(7));
      if (result.wav) request.audio(Buffer.from(result.wav, 'base64'));
      else if (result.done) request.done();
      else stop('Zonos failed to render. Check the reference and shorten the line.');
    } catch {
      stop('Invalid Zonos audio response.');
    }
  });
  return worker;
}

export async function renderZonos(size, { text, instructions, reference, voice = 'jett', seed = 42, signal, onAudio }) {
  zonosJob.assertCanStart();
  if (rendering || zonosJob.status().busy) throw failure('Zonos is busy.', 409);
  rendering = true;
  clearTimeout(idle);
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const abort = () => stop('Zonos synthesis cancelled.');
  let timer;
  try {
    if (!await zonosReady(size)) throw failure('Install this Zonos model in Voice Studio.', 503);
    if (size === 'mini' && !(await listMiniVoices()).some(item => item.voice === voice)) throw failure('Choose a Zonos Mini voice.', 400);
    signal?.throwIfAborted();
    zonosJob.assertCanStart();
    const worker = getWorker(size);
    const stream = Boolean(onAudio && size === 'mini');
    const payload = { text, instructions, reference, voice, seed, stream };
    let wav;
    let firstAudioMs;
    await new Promise((resolve, reject) => {
      worker.pending = { reject, audio: bytes => {
        if (bytes.length <= 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(40) + 44 !== bytes.length || (wav && !stream)) {
          throw failure('Unreadable Zonos audio.');
        }
        wav = bytes;
        firstAudioMs ??= elapsed();
        if (stream) onAudio(bytes, elapsed());
      }, done: () => wav ? resolve() : reject(failure('Empty Zonos audio.')) };
      timer = setTimeout(() => stop('Zonos timed out. Try a shorter line.'), size === 'small' ? 900_000 : 90_000);
      signal?.addEventListener('abort', abort, { once: true });
      worker.child.stdin.write(JSON.stringify(payload) + '\n');
    });
    return { wav, latencyMs: elapsed(), firstAudioMs, modelRevision: zonosModels[size].revision };
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
    rendering = false;
    if (active) {
      active.pending = null;
      idle = setTimeout(stop, size === 'mini' ? 600_000 : 120_000);
      idle.unref?.();
    }
  }
}
