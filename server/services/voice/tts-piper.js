// Piper TTS backend — spawn-per-request CLI: text on stdin, WAV on stdout.

import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { spawn } from '../../lib/childProcess.js';
import { randomUUID } from 'node:crypto';
import { access, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { piperVoiceTildePath, voiceHome, IS_WIN, PIPER_BIN_NAME } from './config.js';
import { expandHome } from '../../lib/paths.js';
import { PIPER_VOICES, findPiperVoice } from './piper-voices.js';
import { safeChildProcessOptions } from '../../lib/processEnv.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { inspectVoiceAssetAsync, isManagedVoiceAsset, isVoiceAssetUsable } from '../../lib/voice/modelAssets.js';
import { ServerError } from '../../lib/errorHandler.js';

const PIPER_TIMEOUT_MS = 30_000;
const VOICES_DIR = join(voiceHome(), 'voices');
const PIPER_BIN = join(voiceHome(), 'piper', PIPER_BIN_NAME);

const voicePathFor = (id) => join(VOICES_DIR, `${id}.onnx`);
const pathExists = (p) => access(p).then(() => true, () => false);

export const synthesizePiper = async (text, cfg, signal) => {
  if (signal?.aborted) throw new Error('piper synthesis aborted');

  const voiceId = cfg.piper.voice;
  const voicePath = expandHome(cfg.piper.voicePath || voicePathFor(voiceId));
  const asset = await inspectVoiceAssetAsync('piper', voicePath);
  if (signal?.aborted) throw new Error('piper synthesis aborted');
  if (!isVoiceAssetUsable(asset.state)) {
    const next = isManagedVoiceAsset(voicePath, VOICES_DIR)
      ? 'Open Settings → Voice and use Save & Reconcile to install or repair the selected voice.'
      : 'Choose a compatible voice in Settings → Voice, or replace the custom model and its config with a compatible pair.';
    throw new ServerError(`Piper voice not usable (${asset.reason}). ${next}`, {
      status: 503,
      code: 'PIPER_VOICE_UNAVAILABLE',
    });
  }

  const rate = Math.max(0.25, Math.min(4, cfg.rate ?? 1.0));
  const lengthScale = String(1 / rate);
  // On Windows, piper.exe writes stdout in text mode which corrupts binary WAV
  // (CR+LF expansion). Use a temp file and read it back instead.
  const tmpFile = IS_WIN ? join(tmpdir(), `piper-${process.pid}-${randomUUID()}.wav`) : null;
  const args = ['--model', voicePath, '--length_scale', lengthScale, '--output_file', tmpFile ?? '-'];

  // Multi-speaker voices (VCTK) need a speaker index. Prefer the per-session
  // override from config, fall back to the catalog default.
  const catalog = findPiperVoice(voiceId);
  const speakerId = cfg.piper.speakerId ?? catalog?.speakerId;
  if (speakerId != null) args.push('--speaker', String(speakerId));

  const piperLib = join(voiceHome(), 'piper', 'lib');
  const [hasLocalBin, hasPiperLib] = await Promise.all([
    pathExists(PIPER_BIN),
    pathExists(piperLib),
  ]);
  if (signal?.aborted) throw new Error('piper synthesis aborted');

  const started = Date.now();

  return new Promise((resolve, reject) => {
    const piperBin = hasLocalBin ? PIPER_BIN : 'piper';
    // Prepend piperLib onto existing DYLD_/LD_LIBRARY_PATH so users who rely
    // on other libraries (MKL, Metal plugins, locally-built deps) don't have
    // their paths clobbered. Piper's dylibs win first-match without erasing
    // the caller's environment.
    const env = withoutServerSecretsEnv();
    if (hasPiperLib) {
      env.DYLD_LIBRARY_PATH = process.env.DYLD_LIBRARY_PATH
        ? `${piperLib}${delimiter}${process.env.DYLD_LIBRARY_PATH}`
        : piperLib;
      env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH
        ? `${piperLib}${delimiter}${process.env.LD_LIBRARY_PATH}`
        : piperLib;
    }
    const child = spawn(piperBin, args, safeChildProcessOptions({ stdio: ['pipe', 'pipe', 'pipe'], env }));
    // A failed spawn or early exit can close stdin while the delivery helper loads.
    const guardEarlyStdin = () => {};
    child.stdin.on('error', guardEarlyStdin);
    const chunks = [];
    let errBuf = '';
    let killed = false;
    let settled = false;
    let escalation = null;

    const cleanupTmp = () => (tmpFile ? unlink(tmpFile).catch(() => {}) : Promise.resolve());

    const settle = (fn) => (arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const doResolve = settle(resolve);
    const _reject = settle(reject);
    // Clean up temp file on every rejection path (timeout, abort, error, non-zero exit).
    const doReject = (err) => {
      void cleanupTmp();
      _reject(err);
    };

    const killTimer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      doReject(new Error(`piper timed out after ${PIPER_TIMEOUT_MS}ms`));
    }, PIPER_TIMEOUT_MS);

    const onAbort = () => {
      killed = true;
      try {
        escalation = killWithEscalation(child, { label: 'piper synthesis', stillRunning: () => true });
      } catch (error) {
        console.error(`❌ piper synthesis SIGTERM failed: ${error.message}`);
      }
      doReject(new Error('piper synthesis aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { errBuf += c.toString(); });
    child.on('error', (err) => { doReject(err); });
    child.on('close', (code, closeSignal) => {
      // The caller is rejected immediately on abort, but the child may still be running.
      clearTimeout(escalation);
      if (killed) return doReject(new Error('piper synthesis aborted'));
      if (code !== 0) {
        const outcome = closeSignal ? `killed by ${closeSignal}` : `exited ${code}`;
        return doReject(new Error(`piper ${outcome}: ${errBuf.slice(0, 400)}`));
      }
      if (tmpFile) {
        readFile(tmpFile)
          .then((wav) => doResolve({ wav, latencyMs: Date.now() - started }), _reject)
          .finally(cleanupTmp);
      } else {
        doResolve({ wav: Buffer.concat(chunks), latencyMs: Date.now() - started });
      }
    });

    // Keep the delivery helper scoped to actual Piper calls.
    import('../../lib/bufferedSpawn.js')
      .then(({ guardChildStdin, deliverChildStdin }) => {
        if (settled) return;
        guardChildStdin(child);
        child.stdin.off('error', guardEarlyStdin);
        deliverChildStdin(child, text, 'piper synthesis');
      })
      .catch(doReject);
  });
};

// Return the curated catalog, annotated with `downloaded` and the portable
// tilde `path`. The absolute host path is used only for the local asset check
// and is never returned: it discloses the host username and home directory on
// open and public voice listings (#24421). Storing `path` in tilde form keeps
// voice.tts.piper.voicePath portable across machines/users.
export const listPiperVoices = async () => Promise.all(PIPER_VOICES.map(async (v) => {
  const tildePath = piperVoiceTildePath(v.id);
  const asset = await inspectVoiceAssetAsync('piper', voicePathFor(v.id));
  return {
    name: v.id,
    path: tildePath,
    downloaded: isVoiceAssetUsable(asset.state),
    gender: v.gender,
    accent: v.accent,
    note: v.note,
    sizeMB: v.sizeMB,
    speakerId: v.speakerId,
  };
}));
