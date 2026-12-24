// Piper TTS backend — spawn-per-request CLI: text on stdin, WAV on stdout.

import { spawn } from '../../lib/childProcess.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { piperVoiceTildePath, voiceHome, IS_WIN, PIPER_BIN_NAME } from './config.js';
import { expandHome } from '../../lib/paths.js';
import { PIPER_VOICES, findPiperVoice } from './piper-voices.js';
import { safeChildProcessOptions } from '../../lib/processEnv.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { inspectVoiceAsset, isManagedVoiceAsset, isVoiceAssetUsable } from '../../lib/voice/modelAssets.js';

const PIPER_TIMEOUT_MS = 30_000;
const VOICES_DIR = join(voiceHome(), 'voices');
const PIPER_BIN = join(voiceHome(), 'piper', PIPER_BIN_NAME);

const voicePathFor = (id) => join(VOICES_DIR, `${id}.onnx`);

export const synthesizePiper = (text, cfg, signal) => {
  if (signal?.aborted) return Promise.reject(new Error('piper synthesis aborted'));

  const voiceId = cfg.piper.voice;
  const voicePath = expandHome(cfg.piper.voicePath || voicePathFor(voiceId));
  const asset = inspectVoiceAsset('piper', voicePath);
  if (!isVoiceAssetUsable(asset.state)) {
    const next = isManagedVoiceAsset(voicePath, VOICES_DIR)
      ? 'Open Settings → Voice and use Save & Reconcile to install or repair the selected voice.'
      : 'Choose a compatible voice in Settings → Voice, or replace the custom model and its config with a compatible pair.';
    return Promise.reject(new Error(`Piper voice not usable (${asset.reason}). ${next}`));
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

  const started = Date.now();

  return new Promise((resolve, reject) => {
    const piperBin = existsSync(PIPER_BIN) ? PIPER_BIN : 'piper';
    const piperLib = join(voiceHome(), 'piper', 'lib');
    // Prepend piperLib onto existing DYLD_/LD_LIBRARY_PATH so users who rely
    // on other libraries (MKL, Metal plugins, locally-built deps) don't have
    // their paths clobbered. Piper's dylibs win first-match without erasing
    // the caller's environment.
    const env = { ...process.env };
    if (existsSync(piperLib)) {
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
      if (tmpFile) try { unlinkSync(tmpFile); } catch { /* best effort */ }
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
    child.on('close', (code, signal) => {
      // The caller is rejected immediately on abort, but the child may still be running.
      clearTimeout(escalation);
      if (killed) return doReject(new Error('piper synthesis aborted'));
      if (code !== 0) {
        const outcome = signal ? `killed by ${signal}` : `exited ${code}`;
        return doReject(new Error(`piper ${outcome}: ${errBuf.slice(0, 400)}`));
      }
      if (tmpFile) {
        try { doResolve({ wav: readFileSync(tmpFile), latencyMs: Date.now() - started }); }
        catch (err) { doReject(err); }
        finally { try { unlinkSync(tmpFile); } catch { /* already gone */ } }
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
export const listPiperVoices = async () => PIPER_VOICES.map((v) => {
  const tildePath = piperVoiceTildePath(v.id);
  return {
    name: v.id,
    path: tildePath,
    downloaded: isVoiceAssetUsable(inspectVoiceAsset('piper', voicePathFor(v.id)).state),
    gender: v.gender,
    accent: v.accent,
    note: v.note,
    sizeMB: v.sizeMB,
    speakerId: v.speakerId,
  };
});
