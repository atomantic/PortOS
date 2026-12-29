// Voice stack lifecycle — owns the whisper-server PM2 app and model/binary
// provisioning. Piper (TTS) is spawned per-request in services/voice/tts.js.

import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../../lib/runtimeEnv.js';
import { access } from 'node:fs/promises';
import * as fs from 'node:fs';
import { execFile } from '../../lib/childProcess.js';
import { promisify } from 'node:util';
import { basename, join } from 'node:path';
import { createServer } from 'node:net';
import { PATHS, sleep } from '../../lib/fileUtils.js';
import { expandHome } from '../../lib/paths.js';
import { clearJlistCache, execPm2, getAppStatusStrict } from '../pm2.js';
import { piperVoiceTildePath, voiceHome, IS_WIN, PIPER_BIN_NAME } from './config.js';
import { isReasoningModel } from './llm.js';
import {
  getVoiceProvisioner, DEFAULT_VOICE_BACKEND, sortPreferred, sizeOf, FAST_VOICE_MODEL_MAX_B,
} from './modelProvisioners.js';
import { getProviderById } from '../provider/providers.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { whichFirst } from '../../lib/processEnv.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { PORTS } from '../../lib/ports.js';
import { inspectVoiceAssetAsync, isManagedVoiceAsset, isVoiceAssetUsable } from '../../lib/voice/modelAssets.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { ServerError } from '../../lib/errorHandler.js';
import { newLocalServerKey, redactLocalServerKeys } from '../../lib/localServerKeyToken.js';
import { clearLocalServerKey, publishLocalServerKey, readLocalServerKey } from '../../lib/localServerKeys.js';
import { whisperRequestPathArgs } from '../../lib/voice/whisperRequestPath.js';
import { WHISPER_APP } from './whisperEndpoint.js';

export const pexec = promisify(execFile);

export { WHISPER_APP };

// Fast mutex guarding PM2 process transitions and runtime state decisions.
// Never held across `runSetupScript` subprocess awaits so Whisper controls and
// non-provisioning config saves remain responsive while downloads run.
const withProcessLifecycle = createMutex();

// Monotonic counter incremented under `withProcessLifecycle` whenever a process
// lifecycle decision runs (`reconcile`, `startWhisper`, `stopWhisper`), so a
// reconcile that finishes a long download cannot overwrite a newer stop/disable.
let lifecycleGeneration = 0;

// Provisioning locks guarding `runSetupScript` executions. Always acquired in
// strict order: binary -> whisper -> piperVoiceKey (and never nested with
// `withProcessLifecycle`) so concurrent setup runs cannot deadlock or race on
// shared binary installs (`PIPER_DIR`, `brew install whisper-cpp`) or the same
// Piper voice file.
const withBinaryProvisioning = createMutex();
const withWhisperProvisioning = createMutex();
const piperVoiceLocks = new Map();

const withPiperVoiceLock = async (key, fn) => {
  let entry = piperVoiceLocks.get(key);
  if (!entry) {
    entry = { withLock: createMutex(), count: 0 };
    piperVoiceLocks.set(key, entry);
  }
  entry.count += 1;
  try {
    return await entry.withLock(fn);
  } finally {
    entry.count -= 1;
    if (entry.count === 0 && piperVoiceLocks.get(key) === entry) {
      piperVoiceLocks.delete(key);
    }
  }
};

const acquireProvisioningLocks = ({ binary = false, whisper = false, piperVoiceKey = null }, fn) => {
  let run = fn;
  if (piperVoiceKey) {
    const inner = run;
    run = () => withPiperVoiceLock(piperVoiceKey, inner);
  }
  if (whisper) {
    const inner = run;
    run = () => withWhisperProvisioning(inner);
  }
  if (binary) {
    const inner = run;
    run = () => withBinaryProvisioning(inner);
  }
  return run();
};

const withProvisioningLocks = async ({ binary = false, checkBinary = null, whisper = false, piperVoiceKey = null }, fn) => {
  let holdBinary = binary || Boolean(await checkBinary?.());
  for (;;) {
    let retryWithBinary = false;
    const result = await acquireProvisioningLocks(
      { binary: holdBinary, whisper, piperVoiceKey },
      async () => {
        if (!holdBinary && await checkBinary?.()) {
          retryWithBinary = true;
          return undefined;
        }
        return fn();
      },
    );
    if (!retryWithBinary) return result;
    holdBinary = true;
  }
};

// Mirrors the setup-voice.sh / setup-voice.ps1 Piper install & companion-lib
// repair gates so concurrent setup scripts cannot race `promote_dir` on
// `PIPER_DIR` or `PIPER_DIR/lib` when the binary exists without its shared libs
// or without execute permission.
const PIPER_COMPANION_LIBS = ['libpiper_phonemize.1.dylib', 'libpiper_phonemize.so.1'];
const DEFAULT_SETUP_VOICE_NAME = 'en_GB-alba-medium';

const isRegularFile = (filePath) => {
  if (typeof fs.statSync === 'function') {
    try { return fs.statSync(filePath).isFile(); } catch { return false; }
  }
  return fs.existsSync(filePath);
};

const isExecutableFile = (filePath) => {
  if (!isRegularFile(filePath)) return false;
  if (IS_WIN) return true;
  if (typeof fs.accessSync === 'function' && fs.constants?.X_OK !== undefined) {
    try {
      fs.accessSync(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return true;
};

const hasLocalPiperInstall = () => {
  const piperDir = join(voiceHome(), 'piper');
  if (!isExecutableFile(join(piperDir, PIPER_BIN_NAME))) return false;
  if (IS_WIN) return true;
  const piperLibDir = join(piperDir, 'lib');
  return PIPER_COMPANION_LIBS.some((lib) => isRegularFile(join(piperLibDir, lib)));
};

// Thin re-export of the shared PATH probe so voice callers keep the local name.
export const which = (bin) => whichFirst(bin);

const pathExists = (p) => access(p).then(() => true, () => false);

export const verifyBinaries = async (cfg) => {
  const piperLocal = join(voiceHome(), 'piper', PIPER_BIN_NAME);
  const piperResolved = (await pathExists(piperLocal)) ? piperLocal : null;
  // Only search PATH when piper isn't locally installed — spawning `where`/`which` is expensive.
  const [whisper, piperOnPath] = await Promise.all([
    which('whisper-server'),
    piperResolved ? Promise.resolve(null) : which('piper'),
  ]);
  const piperRequired = cfg?.tts?.engine === 'piper';
  return { whisper, piper: piperResolved ?? piperOnPath, piperRequired };
};

// A model is ready only when it passes the completion contract
// (lib/voice/modelAssets.js) — a file that merely exists may be a truncated
// download. `*State` carries the verdict ('verified' | 'unverified' |
// 'incomplete' | 'missing') so callers can tell "repair me" from "install me".
export const verifyModels = async (cfg) => {
  const modelPath = expandHome(cfg.stt.modelPath);
  const isPiper = cfg.tts.engine === 'piper';
  const voicePath = isPiper ? expandHome(cfg.tts.piper?.voicePath || '') : null;
  const mlPath = cfg.stt.coreml ? modelPath.replace(/\.bin$/, '-encoder.mlmodelc') : null;

  const [sttAsset, voiceAsset, hasCoreml] = await Promise.all([
    inspectVoiceAssetAsync('whisper', modelPath),
    isPiper ? inspectVoiceAssetAsync('piper', voicePath) : Promise.resolve(null),
    mlPath ? pathExists(mlPath) : Promise.resolve(false),
  ]);

  const out = {
    sttModel: isVoiceAssetUsable(sttAsset.state) ? modelPath : null,
    sttModelState: sttAsset.state,
  };

  if (isPiper) {
    out.ttsVoice = isVoiceAssetUsable(voiceAsset.state) ? voicePath : null;
    out.ttsVoiceState = voiceAsset.state;
  } else {
    // Qwen3 runtime owns its model readiness.
    out.ttsVoice = null;
  }

  if (cfg.stt.coreml) {
    out.coreml = hasCoreml ? mlPath : null;
  }
  return out;
};

const parseVoiceName = (voicePath) => basename(voicePath || '').replace(/\.onnx$/, '');

// Lock key derived from the managed output voice name passed to setup-voice
// (`VOICE_NAME` -> `${VOICES_DIR}/${VOICE_NAME}.onnx`), so callers with
// different configured paths targeting the same managed voice file serialize.
const piperVoiceLockKey = (voicePath) => parseVoiceName(expandHome(voicePath || '')) || DEFAULT_SETUP_VOICE_NAME;

export const runSetupScript = async (cfg) => {
  const modelName = basename(expandHome(cfg.stt.modelPath));
  const voiceName = cfg.tts.engine === 'piper' ? parseVoiceName(expandHome(cfg.tts.piper.voicePath)) : '';
  const sttEngine = cfg.stt?.engine || 'whisper';
  const env = {
    ...withoutServerSecretsEnv(),
    MODEL_NAME: modelName,
    VOICE_NAME: voiceName,
    STT_ENGINE: sttEngine,
    TTS_ENGINE: cfg.tts.engine || 'piper',
    INSTALL_COREML: cfg.stt.coreml ? '1' : '0',
  };
  console.log(`🔧 voice: setup-voice (stt=${sttEngine}/${modelName}, tts=${cfg.tts.engine}, coreml=${env.INSTALL_COREML})`);
  // 10-minute cap — large models + slow network can legitimately take several
  // minutes, but a hung curl must not pin the HTTP request that triggered us.
  // On Windows prefer pwsh (PowerShell 7+) but fall back to the always-present
  // Windows PowerShell when pwsh isn't installed.
  let cmd;
  let args;
  if (IS_WIN) {
    const psBin = (await which('pwsh')) ? 'pwsh' : 'powershell';
    cmd = psBin;
    args = ['-ExecutionPolicy', 'Bypass', '-File', 'scripts\\setup-voice.ps1'];
  } else {
    cmd = 'bash';
    args = ['scripts/setup-voice.sh'];
  }
  const { stdout, stderr } = await pexec(cmd, args, {
    cwd: PATHS.root,
    env,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });
  return { stdout, stderr };
};

/**
 * Download a single Piper voice without touching whisper/STT state. Used by
 * the Settings voice-picker so users can audition voices as they browse the
 * catalog rather than waiting for Save & Reconcile.
 */
export const downloadPiperVoice = async (voiceId, currentCfg) => {
  if (!voiceId || typeof voiceId !== 'string') throw new Error('voiceId required');
  const voicePath = piperVoiceTildePath(voiceId);
  const absVoicePath = expandHome(voicePath);
  const piperVoiceKey = piperVoiceLockKey(voicePath);
  return withProvisioningLocks({ checkBinary: () => !hasLocalPiperInstall(), piperVoiceKey }, async () => {
    // Only a receipted pair is done. A bare .onnx may be a truncated download
    // (or lack its .onnx.json), and an unreceipted pair gets its receipt from the
    // script — so both go through setup instead of being skipped.
    if ((await inspectVoiceAssetAsync('piper', absVoicePath)).state === 'verified') return { skipped: true, voicePath };
    // Re-use the existing setup script but force it into Piper-only mode. The
    // script already short-circuits whisper steps when the model/binary are
    // present, so this is cheap on repeat invocations.
    await runSetupScript({
      ...currentCfg,
      // Voice auditions provision Piper only; Save & Reconcile owns STT setup.
      stt: { ...currentCfg.stt, engine: 'web-speech', coreml: false },
      tts: { engine: 'piper', piper: { voicePath } },
    });
    const after = await inspectVoiceAssetAsync('piper', absVoicePath);
    if (after.state !== 'verified') {
      throw new Error(`Piper voice ${voiceId} is still not usable after setup (${after.reason || after.state})`);
    }
    return { downloaded: true, voicePath };
  });
};

// Returns null if the port is free, else a short description of who's there.
// `port` MUST be coerced to a number — `net.Server.listen(stringPort)` is
// interpreted as a pipe path and silently misses real TCP port collisions.
// Any listen() error other than EADDRINUSE (EACCES, EADDRNOTAVAIL, EINVAL…)
// indicates endpoint misconfiguration — surface it instead of silently
// proceeding to a more confusing PM2 failure downstream.
const probePortInUse = (host, port) => new Promise((resolve) => {
  const portNum = Number(port);
  const s = createServer();
  s.once('error', (err) => {
    s.close();
    if (err.code === 'EADDRINUSE') {
      resolve(`port ${portNum} in use (${err.code})`);
    } else {
      resolve(`cannot bind ${host}:${portNum} (${err.code || err.message})`);
    }
  });
  s.once('listening', () => s.close(() => resolve(null)));
  s.listen(portNum, host);
});

// Poll until whisper's /inference endpoint answers (any HTTP status = bound),
// or give up after `timeoutMs`. Distinguishes "bound but slow" from "crashed".
// Each probe has its own abort-based timeout so a hung connect (firewall,
// half-open socket) can't stall the loop past the overall deadline.
const waitForWhisper = async (host, port, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  const url = `http://${host}:${port}/`;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const probeTimeout = Math.max(1, Math.min(1000, remaining));
    const ok = await fetchWithTimeout(url, { method: 'GET' }, probeTimeout)
      .then(() => true)
      .catch(() => false);
    if (ok) return true;
    const waitMs = Math.min(250, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await sleep(waitMs);
  }
  return false;
};

const startWhisperProcess = async (cfg) => {
  if (!usesInstallSidecars()) throw new ServerError(ISOLATED_SIDECARS_REASON, { status: 503, code: 'SIDECAR_UNAVAILABLE' });
  const whisperBin = await which('whisper-server');
  if (!whisperBin) throw new Error('whisper-server not on PATH — run Save & Reconcile in Settings → Voice to install it');
  const modelPath = expandHome(cfg.stt.modelPath);
  const modelAsset = await inspectVoiceAssetAsync('whisper', modelPath);
  if (modelAsset.state === 'missing') throw new Error(`whisper model missing: ${modelPath}`);
  if (!isVoiceAssetUsable(modelAsset.state)) {
    throw new Error(`whisper model incomplete: ${modelPath} (${modelAsset.reason}) — run Save & Reconcile in Settings → Voice to repair it`);
  }

  const url = new URL(cfg.stt.endpoint);
  const host = url.hostname;
  const port = url.port || String(PORTS.WHISPER);

  // Delete stale PM2 entry so our own previous instance doesn't count as a collision.
  await execPm2(['delete', WHISPER_APP]).catch(() => {});

  // Pre-flight: refuse to start if something ELSE is already on the port —
  // whisper-server crashes on bind failure and takes the model with it.
  // Distinguish "port collision" (use a different port) from "bind error"
  // (EACCES / EINVAL / EADDRNOTAVAIL → host/IP itself is wrong).
  const occupied = await probePortInUse(host, port);
  if (occupied) {
    if (/EADDRINUSE|in use/i.test(occupied)) {
      throw new Error(`${occupied} — another service is bound to ${host}:${port}. Change voice.stt.endpoint to an unused loopback port under Settings → Voice.`);
    }
    throw new Error(`${occupied} — voice.stt.endpoint is misconfigured for ${host}:${port}. Check Settings → Voice and ensure the host/IP is valid and bindable on this machine.`);
  }

  const key = readLocalServerKey('whisper') || newLocalServerKey();
  const requestPath = await whisperRequestPathArgs(whisperBin, key);
  await (requestPath.length ? publishLocalServerKey('whisper', key, `${host}:${port}`) : clearLocalServerKey('whisper'));

  await execPm2([
    'start', whisperBin,
    '--name', WHISPER_APP,
    '--interpreter', 'none',
    '--no-autorestart',
    '--',
    '--host', host, '--port', port, '--model', modelPath, ...requestPath,
  ]).catch((err) => {
    // PM2 failures can quote the whole launch line.
    throw new Error(redactLocalServerKeys(err.message));
  });

  // Verify the server actually bound. whisper-server returns 0 to PM2 even
  // when it aborts on bind failure, so we can't trust pm2 exit status alone.
  const bound = await waitForWhisper(host, port);
  if (!bound) {
    await execPm2(['delete', WHISPER_APP]).catch(() => {});
    throw new Error(`whisper-server failed to bind on ${host}:${port} within 8s — check pm2 logs ${WHISPER_APP}`);
  }

  console.log(`🎙️  voice: ${WHISPER_APP} up on ${host}:${port} (model=${modelPath})`);
  return { name: WHISPER_APP, host, port, modelPath };
};

const stopWhisperProcess = async () => {
  if (!usesInstallSidecars()) throw new ServerError(ISOLATED_SIDECARS_REASON, { status: 503, code: 'SIDECAR_UNAVAILABLE' });
  clearJlistCache();
  const before = await getAppStatusStrict(WHISPER_APP);
  if (!before) {
    throw new ServerError(`PM2 could not read the status of ${WHISPER_APP}. Check that the PM2 daemon is running and retry.`, {
      status: 503, code: 'WHISPER_PM2_UNAVAILABLE',
    });
  }
  if (before.status === 'not_found') return { skipped: true };

  await execPm2(['delete', WHISPER_APP]).finally(() => clearJlistCache()).catch(async () => {
    // A timeout or competing delete can leave the process absent despite a CLI error.
    const after = await getAppStatusStrict(WHISPER_APP);
    if (after?.status !== 'not_found') {
      throw new ServerError(`PM2 could not confirm that ${WHISPER_APP} stopped. Check PM2 logs for ${WHISPER_APP} and retry.`, {
        status: 503, code: 'WHISPER_STOP_FAILED',
      });
    }
  });
  await clearLocalServerKey('whisper');
  console.log(`🛑 voice: ${WHISPER_APP} stopped`);
  return { stopped: true };
};

export const startWhisper = (cfg) => withProcessLifecycle(() => {
  lifecycleGeneration += 1;
  return startWhisperProcess(cfg);
});

export const stopWhisper = () => withProcessLifecycle(() => {
  lifecycleGeneration += 1;
  return stopWhisperProcess();
});

/**
 * The first model in `ids` that is fast, non-reasoning and tool-capable.
 *
 * Sequential on purpose. The capability check can be a per-model HTTP probe
 * (Ollama's /api/show), and we only need the FIRST match — a `Promise.all`
 * here would probe every installed model on an install with dozens of them to
 * answer a question the first hit already settles.
 */
const firstFastCapable = async (backend, ids) => {
  for (const id of ids) {
    if (isReasoningModel(id) || sizeOf(id) > FAST_VOICE_MODEL_MAX_B) continue;
    if (await backend.isToolCapable(id)) return id;
  }
  return null;
};

/**
 * The local backend voice should PROVISION models against for `cfg`, or null
 * when this provider needs no provisioning.
 *
 * Mirrors `resolveLlmEndpoint` in llm.js: voice falls back to the default
 * backend whenever the configured provider is missing, not api-type, or has no
 * endpoint — so a half-configured install still gets a working local model.
 * A provider that DOES resolve to a usable api-type endpoint serves its own
 * models (OpenAI, Groq, a remote vLLM), so there is nothing to install or
 * pre-warm and we return null rather than provisioning the wrong backend.
 */
const resolveVoiceProvisioner = async (cfg) => {
  const providerId = cfg?.llm?.provider || DEFAULT_VOICE_BACKEND;
  const local = getVoiceProvisioner(providerId);
  if (local) return local;
  const provider = await getProviderById(providerId).catch(() => null);
  // A usable remote provider needs no local provisioning.
  if (provider && provider.type === 'api' && provider.endpoint) return null;
  return getVoiceProvisioner(DEFAULT_VOICE_BACKEND);
};

/**
 * Ensure a fast, tool-capable model exists on the configured local backend,
 * installing one from the catalog-derived chain when none does.
 *
 * Only intervenes when the user opted in: voice on, tools on AND model is
 * 'auto'. An explicit model id means they know what they want — respect it
 * even if incompatible.
 *
 * The `enabled` gate is deliberately duplicated from `reconcile`'s early
 * return rather than left to the caller: this function downloads multi-GB
 * weights, so an install with voice OFF must never reach it even if a future
 * caller forgets the gate. `preloadModel` guards itself the same way.
 */
export const ensureToolCapableModel = async (cfg) => {
  if (!cfg?.enabled) return { skipped: 'voice-disabled' };
  if (!cfg?.llm?.tools?.enabled) return { skipped: 'tools-disabled' };
  if (cfg?.llm?.model && cfg.llm.model !== 'auto') return { skipped: 'explicit-model' };

  const backend = await resolveVoiceProvisioner(cfg);
  if (!backend) return { skipped: 'remote-provider', provider: cfg?.llm?.provider };

  const installed = await backend.listModels();
  // `null` = the backend could not be reached. Every entry in the install
  // chain would fail for that one shared reason, so say so ONCE and stop —
  // walking the chain here is what spawned four futile multi-GB downloads on
  // each time reconciliation ran against a stopped local server.
  if (installed === null) {
    console.warn(`🎙️  voice: ${backend.label} is not reachable — ${backend.remedy}`);
    return { skipped: 'backend-unreachable', backend: backend.id };
  }

  // Tool-capable AND non-reasoning AND under the size cap. The size cap
  // matters: a user with only `mistral-small-24B` installed gets a model that
  // thrashes VRAM on every turn; we'd rather pull a small one and give them
  // snappy responses out of the box.
  const fastCapable = await firstFastCapable(backend, installed);
  if (fastCapable) return { skipped: 'already-capable', model: fastCapable };

  // Snapshot the model set BEFORE install so we can detect which id the
  // backend actually registered the download under (ids get case-normalized or
  // gain a quant suffix). Without this snapshot we mis-attributed success to
  // whichever existing tool-capable model happened to match — including the
  // slow reasoning model we were trying to escape.
  const before = new Set(installed);
  const chain = backend.chain();
  if (!chain.length) {
    console.warn(`🎙️  voice: no catalog model with tool support is installable on ${backend.label} — set voice.llm.model explicitly in Settings`);
    return { skipped: 'no-install-target', backend: backend.id };
  }

  for (const target of chain) {
    console.log(`🎙️  voice: installing fast tool-capable model ${target} via ${backend.label} (this may take a few minutes)`);
    const outcome = await backend.install(target);
    const after = await backend.listModels();
    // The backend going away mid-chain is the same shared cause as above —
    // stop rather than retrying every remaining entry against a dead server.
    if (after === null) {
      console.warn(`🎙️  voice: ${backend.label} became unreachable during install — ${backend.remedy}`);
      return { skipped: 'backend-unreachable', backend: backend.id };
    }
    const fastNew = await firstFastCapable(backend, after.filter((id) => !before.has(id)));
    if (fastNew) {
      console.log(`🎙️  voice: fast tool-capable model ready — ${fastNew}`);
      return { installed: fastNew };
    }
    console.log(`🎙️  voice: ${target} unavailable (${String(outcome?.reason || 'unknown').slice(0, 160)}) — trying next`);
  }
  console.warn(`🎙️  voice: exhausted ${backend.label} install chain ${chain.join(', ')} — set voice.llm.model explicitly in Settings`);
  return { failed: chain };
};

// Pre-warm the model that 'auto' will pick on the first turn so the user
// doesn't pay a 5–30 s cold-load on their first question. Skip when the chosen
// model is already resident: on LM Studio a second `lms load` spawns another
// INSTANCE of the same model (3 copies of qwen3-4b reported in the wild),
// eating multiples of its VRAM and producing "Model loading was stopped due to
// insufficient system resources" when nothing is actually wrong.
export const preloadModel = async (cfg) => {
  if (!cfg?.enabled) return { skipped: 'voice-disabled' };
  if (cfg?.llm?.model && cfg.llm.model !== 'auto') return { skipped: 'explicit-model' };

  const backend = await resolveVoiceProvisioner(cfg);
  if (!backend) return { skipped: 'remote-provider', provider: cfg?.llm?.provider };

  const installed = await backend.listModels();
  if (installed === null) return { skipped: 'backend-unreachable', backend: backend.id };
  if (!installed.length) return { skipped: 'no-models', backend: backend.id };

  // Rank first, then walk — so the tool-capability probe runs on the models we
  // would actually pick and stops at the winner, rather than on every model.
  const ranked = sortPreferred(installed);
  let target = ranked[0] || null;
  if (cfg.llm?.tools?.enabled) {
    for (const id of ranked) {
      if (await backend.isToolCapable(id)) { target = id; break; }
    }
  }
  if (!target) return { skipped: 'no-candidate' };

  const loaded = await backend.loadedModels();
  if (loaded.has(target)) {
    console.log(`🎙️  voice: ${target} already loaded — skipping preload`);
    return { skipped: 'already-loaded', model: target };
  }

  // Keep provisioning in flight until the load completes, when a later pass
  // can observe the resident model. Reconcile does not await provisioning.
  console.log(`🎙️  voice: preloading ${target} (warming GPU/cache for first turn)`);
  const result = await backend.load(target).catch((err) => ({ reason: err.message }));
  if (!result?.ok) {
    console.warn(`🎙️  voice: preload ${target} failed: ${result?.reason || 'unknown'}`);
    return { failed: target };
  }
  console.log(`🎙️  voice: ${target} loaded and ready`);
  return { loaded: target };
};

let modelProvisioning = null;
let pendingModelConfig = null;

const drainModelProvisioning = async () => {
  try {
    // Keep just the newest pending config while a pass is active.
    while (pendingModelConfig) {
      const cfg = pendingModelConfig;
      pendingModelConfig = null;
      await ensureToolCapableModel(cfg).catch((err) => {
        console.warn(`🎙️  voice: ensureToolCapableModel failed: ${err.message}`);
      });
      await preloadModel(cfg).catch((err) => {
        console.warn(`🎙️  voice: preloadModel failed: ${err.message}`);
      });
    }
  } finally {
    modelProvisioning = null;
  }
};

const planReconcile = async (cfg, { allowSetup = true, provisionMissing = true } = {}) => {
  const gen = ++lifecycleGeneration;
  if (!usesInstallSidecars()) return { done: true, result: { skipped: 'isolated', reason: ISOLATED_SIDECARS_REASON } };
  // Disabled voice or a retired-engine boot can supersede a pending pass.
  // An ordinary save that leaves voice enabled keeps a queued warm-up.
  if (!cfg.enabled || (!allowSetup && cfg.tts?.retiredEngine === 'kokoro')) pendingModelConfig = null;
  if (!cfg.enabled || !cfg.realtime?.enabled) {
    const { stopRealtimeSidecar } = await import('./realtimeRuntime.js');
    await stopRealtimeSidecar('disabled').catch((err) => {
      console.warn(`🗣️ voice.realtime.stop failed: ${err.message}`);
    });
  }
  if (!cfg.enabled) return { done: true, result: await stopWhisperProcess() };
  // A retired-engine upgrade must wait for the user's Save & Reconcile action.
  // Do not turn a normal restart into a new binary/model download.
  if (!allowSetup && cfg.tts?.retiredEngine === 'kokoro') {
    const [bins, models] = await Promise.all([verifyBinaries(cfg), verifyModels(cfg)]);
    if (bins.piperRequired && (!bins.piper || !models.ttsVoice)) {
      // Keep an already-provisioned speech recognizer available while TTS
      // waits for consent. No setup scripts or LLM preloads run on this path.
      if (cfg.stt?.engine === 'web-speech') {
        await stopWhisperProcess();
      } else if (bins.whisper && models.sttModel && (!cfg.stt.coreml || models.coreml)) {
        return { done: true, result: { ...await startWhisperProcess(cfg), setupRequired: 'piper' } };
      }
      return { done: true, result: { setupRequired: 'piper' } };
    }
  }

  // Only Save & Reconcile can pull or warm LLM weights. Keep that work off both locks.
  if (allowSetup) {
    pendingModelConfig = cfg;
    if (!modelProvisioning) {
      modelProvisioning = drainModelProvisioning().catch((err) => {
        console.warn(`🎙️  voice: model provisioning failed: ${err.message}`);
      });
    }
  }

  const [bins, models] = await Promise.all([verifyBinaries(cfg), verifyModels(cfg)]);
  const piperMissing = bins.piperRequired && (!bins.piper || !models.ttsVoice);
  const webSpeech = cfg.stt?.engine === 'web-speech';
  const coremlMissing = cfg.stt.coreml && !models.coreml;

  // Boot is read-only: an asset that is present but incomplete is repaired by
  // the user's next Save & Reconcile / voice download, never by a restart
  // kicking off a surprise multi-hundred-MB transfer. Missing assets keep their
  // existing first-install behavior.
  if (!allowSetup) {
    const repair = [];
    if (bins.piperRequired && models.ttsVoiceState === 'incomplete') repair.push('piper');
    if (!webSpeech && models.sttModelState === 'incomplete') repair.push('whisper');
    if (repair.length) {
      console.warn(`🎙️  voice: incomplete model download (${repair.join(', ')}) — run Save & Reconcile in Settings → Voice to repair`);
      const setupRequired = repair.join(',');
      if (webSpeech) {
        await stopWhisperProcess();
      } else if (!repair.includes('whisper') && bins.whisper && models.sttModel && !coremlMissing) {
        return { done: true, result: { ...await startWhisperProcess(cfg), setupRequired } };
      }
      return { done: true, result: { setupRequired } };
    }
  }

  // Models that predate completion receipts are usable as-is, but only the
  // setup script can establish their receipt (it may need a remote size check).
  // Do that on a user-authorized pass, for files the script manages — a model
  // at a user-chosen path is validated, never touched.
  const sttNeedsReceipt = !webSpeech && models.sttModelState === 'unverified'
    && isManagedVoiceAsset(expandHome(cfg.stt.modelPath), join(voiceHome(), 'models'));
  const ttsNeedsReceipt = bins.piperRequired && models.ttsVoiceState === 'unverified'
    && isManagedVoiceAsset(expandHome(cfg.tts.piper.voicePath), join(voiceHome(), 'voices'));
  const needsReceiptAdoption = allowSetup && (sttNeedsReceipt || ttsNeedsReceipt);
  const piperVoiceKey = bins.piperRequired ? piperVoiceLockKey(cfg.tts.piper?.voicePath) : null;
  const checkPiperBinary = bins.piperRequired ? () => !hasLocalPiperInstall() : null;

  // Web Speech STT is handled by the browser, not this server — stop any leftover whisper
  // instance and skip STT provisioning. Piper voice provisioning still runs.
  if (webSpeech) {
    if (piperMissing && !provisionMissing) {
      await stopWhisperProcess();
      return { done: true, result: { skipped: 'web-speech', setupRequired: 'piper' } };
    }
    if (!piperMissing && !needsReceiptAdoption) {
      await stopWhisperProcess();
      return { done: true, result: { skipped: 'web-speech', piperProvisioned: false } };
    }
    return {
      done: false,
      gen,
      webSpeech: true,
      piperMissing,
      receiptOnly: !piperMissing,
      locks: {
        binary: false,
        checkBinary: checkPiperBinary,
        whisper: false,
        piperVoiceKey,
      },
    };
  }

  const sttMissing = !bins.whisper || !models.sttModel || coremlMissing;
  // A config edit (not Save & Reconcile) never installs anything: report what
  // is absent and leave the recognizer as it is.
  if (!provisionMissing && sttMissing) {
    // Never leave a recognizer serving the previous model after the saved
    // selection moved to one that is not installed.
    await stopWhisperProcess();
    return { done: true, result: { setupRequired: piperMissing ? 'whisper,piper' : 'whisper' } };
  }
  if (piperMissing && !provisionMissing) {
    return { done: true, result: { ...await startWhisperProcess(cfg), setupRequired: 'piper' } };
  }
  if (!piperMissing && !sttMissing && !needsReceiptAdoption) {
    return { done: true, result: await startWhisperProcess(cfg) };
  }
  return {
    done: false,
    gen,
    webSpeech: false,
    piperMissing,
    receiptOnly: !(piperMissing || sttMissing),
    locks: {
      binary: !bins.whisper,
      checkBinary: checkPiperBinary,
      whisper: sttMissing || sttNeedsReceipt,
      piperVoiceKey,
    },
  };
};

/** Reconcile PM2 and model assets from Save & Reconcile or server boot. */
export const reconcile = async (cfg, options) => {
  const plan = await withProcessLifecycle(() => planReconcile(cfg, options));
  if (plan.done) return plan.result;

  // Release the process lock across setup-voice so Whisper controls and
  // non-provisioning config saves remain responsive during long downloads.
  await withProvisioningLocks(plan.locks, async () => {
    if (plan.receiptOnly) {
      await runSetupScript(cfg).catch((err) => {
        console.warn(`🎙️  voice: could not record model completion receipts: ${err.message}`);
      });
    } else {
      await runSetupScript(cfg);
    }
  });

  return withProcessLifecycle(async () => {
    if (lifecycleGeneration !== plan.gen) {
      console.log('🎙️  voice: reconcile superseded while setup script was running — skipping process change');
      return { skipped: 'superseded' };
    }
    if (plan.webSpeech) {
      await stopWhisperProcess();
      return { skipped: 'web-speech', piperProvisioned: plan.piperMissing };
    }
    return startWhisperProcess(cfg);
  });
};
