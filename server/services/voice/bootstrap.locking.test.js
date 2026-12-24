import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    constants: actual.constants,
    existsSync: vi.fn(() => false),
    statSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
    accessSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const { existsSync: exists } = await import('node:fs');
  return {
    ...(await importOriginal()),
    access: vi.fn(async (path) => {
      if (!exists(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
  };
});
const assetState = vi.hoisted(() => ({ override: null }));
vi.mock('../../lib/voice/modelAssets.js', async (importOriginal) => {
  const { existsSync: exists } = await import('node:fs');
  return {
    ...(await importOriginal()),
    inspectVoiceAssetAsync: async (kind, path) => {
      if (assetState.override) return assetState.override(kind, path);
      return exists(path) ? { state: 'verified', reason: '' } : { state: 'missing', reason: '' };
    },
  };
});
vi.mock('../../lib/processEnv.js', () => ({ whichFirst: vi.fn(async () => null) }));
vi.mock('../pm2.js', () => ({
  clearJlistCache: vi.fn(),
  execPm2: vi.fn(async () => ({})),
  getAppStatusStrict: vi.fn(async () => ({ status: 'online' })),
}));
vi.mock('../../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: vi.fn(async () => ({})) }));
vi.mock('node:net', () => ({
  createServer: () => {
    const handlers = {};
    return {
      once: (event, callback) => { handlers[event] = callback; },
      listen: () => { handlers.listening(); },
      close: (callback) => { callback?.(); },
    };
  },
}));
vi.mock('../../lib/voice/whisperRequestPath.js', () => ({ whisperRequestPathArgs: vi.fn(async () => []) }));
vi.mock('../../lib/localServerKeys.js', () => ({
  readLocalServerKey: () => '', publishLocalServerKey: vi.fn(async () => {}), clearLocalServerKey: vi.fn(async () => {}),
}));
vi.mock('./llm.js', () => ({ isToolCapable: vi.fn(), isReasoningModel: vi.fn() }));
vi.mock('./modelProvisioners.js', async (importOriginal) => ({ ...(await importOriginal()), getVoiceProvisioner: vi.fn() }));
vi.mock('../provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../../lib/childProcess.js', () => ({ execFile: vi.fn() }));
vi.mock('./realtimeRuntime.js', () => ({ stopRealtimeSidecar: vi.fn(async () => {}) }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));

import { accessSync, existsSync, statSync } from 'node:fs';
const { whichFirst } = await import('../../lib/processEnv.js');
const { execPm2 } = await import('../pm2.js');
const { execFile } = await import('../../lib/childProcess.js');
const { expandHome } = await import('../../lib/paths.js');
const { VOICE_DEFAULTS, piperVoiceTildePath, voiceHome, PIPER_BIN_NAME } = await import('./config.js');
const { downloadPiperVoice, reconcile, startWhisper, stopWhisper } = await import('./bootstrap.js');

const VOICE_A = 'en_US-lessac-medium';
const VOICE_B = 'en_GB-alba-medium';
const PIPER_BIN_PATH = join(voiceHome(), 'piper', PIPER_BIN_NAME);
const PIPER_LIB_SO_PATH = join(voiceHome(), 'piper', 'lib', 'libpiper_phonemize.so.1');

const mockFsFiles = (readyFiles, { nonExecutable = new Set() } = {}) => {
  existsSync.mockImplementation((p) => readyFiles.has(p));
  statSync.mockImplementation((p) => {
    if (!readyFiles.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { isFile: () => true };
  });
  accessSync.mockImplementation((p) => {
    if (!readyFiles.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    if (nonExecutable.has(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  });
};

const voiceCfg = (overrides = {}) => ({
  ...VOICE_DEFAULTS,
  enabled: true,
  stt: { ...VOICE_DEFAULTS.stt, engine: 'whisper' },
  tts: { engine: 'piper', piper: { voicePath: piperVoiceTildePath(VOICE_A) } },
  llm: { ...VOICE_DEFAULTS.llm, model: 'explicit' },
  ...overrides,
});

describe('voice provisioning and PM2 process lock separation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    assetState.override = null;
    existsSync.mockReturnValue(false);
    statSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    accessSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    whichFirst.mockResolvedValue(null);
  });

  it('lets stopWhisper, startWhisper, and disable reconcile complete while downloadPiperVoice is blocked in setup', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const modelPath = expandHome(VOICE_DEFAULTS.stt.modelPath);
    let voiceADownloaded = false;
    existsSync.mockImplementation((p) => p === modelPath || (voiceADownloaded && p === voiceAPath));
    whichFirst.mockImplementation(async (bin) => (bin === 'whisper-server' ? '/usr/bin/whisper-server' : null));

    const setupStarted = Promise.withResolvers();
    const finishSetup = Promise.withResolvers();
    execFile.mockImplementationOnce((_cmd, _args, _opts, done) => {
      setupStarted.resolve();
      finishSetup.promise.then(() => {
        voiceADownloaded = true;
        done(null, { stdout: '', stderr: '' });
      });
    });

    const cfg = voiceCfg();
    const download = downloadPiperVoice(VOICE_A, cfg);
    await setupStarted.promise;

    // All PM2 process lifecycle operations must resolve while the download is still blocked.
    await expect(stopWhisper()).resolves.toEqual({ stopped: true });
    await expect(startWhisper(cfg)).resolves.toMatchObject({ name: 'portos-whisper' });
    await expect(reconcile({ ...cfg, enabled: false }, { allowSetup: false, provisionMissing: false }))
      .resolves.toEqual({ stopped: true });

    finishSetup.resolve();
    await expect(download).resolves.toEqual({ downloaded: true, voicePath: piperVoiceTildePath(VOICE_A) });
  });

  it('lets disable reconcile complete immediately during a reconcile download and skips restarting Whisper when superseded', async () => {
    const setupStarted = Promise.withResolvers();
    const finishSetup = Promise.withResolvers();
    execFile.mockImplementationOnce((_cmd, _args, _opts, done) => {
      setupStarted.resolve();
      finishSetup.promise.then(() => {
        existsSync.mockReturnValue(true);
        whichFirst.mockResolvedValue('/usr/bin/whisper-server');
        done(null, { stdout: '', stderr: '' });
      });
    });

    const cfg = voiceCfg();
    const provisioningReconcile = reconcile(cfg);
    await setupStarted.promise;

    // Disabling voice must stop Whisper right away without waiting for setup-voice.
    await expect(reconcile({ ...cfg, enabled: false }, { allowSetup: false, provisionMissing: false }))
      .resolves.toEqual({ stopped: true });
    expect(execPm2).toHaveBeenCalledExactlyOnceWith(['delete', 'portos-whisper']);

    // Once the earlier setup script exits, it sees the superseded generation and leaves Whisper stopped.
    finishSetup.resolve();
    await expect(provisioningReconcile).resolves.toEqual({ skipped: 'superseded' });
    expect(execPm2).toHaveBeenCalledTimes(1);
  });

  it('skips starting Whisper when stopWhisper supersedes an in-flight reconcile download', async () => {
    const setupStarted = Promise.withResolvers();
    const finishSetup = Promise.withResolvers();
    execFile.mockImplementationOnce((_cmd, _args, _opts, done) => {
      setupStarted.resolve();
      finishSetup.promise.then(() => {
        existsSync.mockReturnValue(true);
        whichFirst.mockResolvedValue('/usr/bin/whisper-server');
        done(null, { stdout: '', stderr: '' });
      });
    });

    const provisioningReconcile = reconcile(voiceCfg());
    await setupStarted.promise;

    await expect(stopWhisper()).resolves.toEqual({ stopped: true });
    expect(execPm2).toHaveBeenCalledExactlyOnceWith(['delete', 'portos-whisper']);

    finishSetup.resolve();
    await expect(provisioningReconcile).resolves.toEqual({ skipped: 'superseded' });
    expect(execPm2).toHaveBeenCalledTimes(1);
  });

  it('releases the process lock during receipt adoption in reconcile and respects superseding stopWhisper', async () => {
    existsSync.mockReturnValue(true);
    whichFirst.mockResolvedValue('/usr/bin/whisper-server');
    assetState.override = () => ({ state: 'unverified', reason: '' });

    const setupStarted = Promise.withResolvers();
    const finishSetup = Promise.withResolvers();
    execFile.mockImplementationOnce((_cmd, _args, _opts, done) => {
      setupStarted.resolve();
      finishSetup.promise.then(() => {
        assetState.override = () => ({ state: 'verified', reason: '' });
        done(null, { stdout: '', stderr: '' });
      });
    });

    const adoptingReconcile = reconcile(voiceCfg());
    await setupStarted.promise;

    await expect(stopWhisper()).resolves.toEqual({ stopped: true });

    finishSetup.resolve();
    await expect(adoptingReconcile).resolves.toEqual({ skipped: 'superseded' });
    expect(execPm2).toHaveBeenCalledExactlyOnceWith(['delete', 'portos-whisper']);
  });

  it('allows concurrent downloads of different Piper voices when the Piper binary and companion libs are installed', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const voiceBPath = expandHome(piperVoiceTildePath(VOICE_B));
    const readyFiles = new Set([PIPER_BIN_PATH, PIPER_LIB_SO_PATH]);
    mockFsFiles(readyFiles);

    const startedA = Promise.withResolvers();
    const startedB = Promise.withResolvers();
    const finishA = Promise.withResolvers();
    const finishB = Promise.withResolvers();

    execFile.mockImplementation((_cmd, _args, opts, done) => {
      if (opts.env.VOICE_NAME === VOICE_A) {
        startedA.resolve();
        finishA.promise.then(() => {
          readyFiles.add(voiceAPath);
          done(null, { stdout: '', stderr: '' });
        });
      } else {
        startedB.resolve();
        finishB.promise.then(() => {
          readyFiles.add(voiceBPath);
          done(null, { stdout: '', stderr: '' });
        });
      }
    });

    const cfg = voiceCfg();
    const dlA = downloadPiperVoice(VOICE_A, cfg);
    const dlB = downloadPiperVoice(VOICE_B, cfg);

    // Both setup scripts enter concurrently because Piper binary and companion libs are already installed.
    await Promise.all([startedA.promise, startedB.promise]);
    expect(execFile).toHaveBeenCalledTimes(2);

    finishA.resolve();
    finishB.resolve();
    await expect(Promise.all([dlA, dlB])).resolves.toEqual([
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_A) },
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_B) },
    ]);
  });

  it('serializes concurrent downloads of different Piper voices when the Piper binary exists but companion libs are missing', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const voiceBPath = expandHome(piperVoiceTildePath(VOICE_B));
    // Binary is present and executable, but piper/lib/libpiper_phonemize.{1.dylib,so.1} are missing.
    const readyFiles = new Set([PIPER_BIN_PATH]);
    mockFsFiles(readyFiles);

    const startedA = Promise.withResolvers();
    const finishA = Promise.withResolvers();
    const startedB = Promise.withResolvers();
    const finishB = Promise.withResolvers();

    execFile.mockImplementation((_cmd, _args, opts, done) => {
      if (opts.env.VOICE_NAME === VOICE_A) {
        startedA.resolve();
        finishA.promise.then(() => {
          readyFiles.add(PIPER_LIB_SO_PATH);
          readyFiles.add(voiceAPath);
          done(null, { stdout: '', stderr: '' });
        });
      } else {
        startedB.resolve();
        finishB.promise.then(() => {
          readyFiles.add(voiceBPath);
          done(null, { stdout: '', stderr: '' });
        });
      }
    });

    const cfg = voiceCfg();
    const dlA = downloadPiperVoice(VOICE_A, cfg);
    const dlB = downloadPiperVoice(VOICE_B, cfg);

    await startedA.promise;
    await new Promise(setImmediate);
    // Second voice must wait on the shared binary lock so setup-voice.sh cannot race promote_dir on piper/lib.
    expect(execFile).toHaveBeenCalledTimes(1);

    finishA.resolve();
    await startedB.promise;
    expect(execFile).toHaveBeenCalledTimes(2);

    finishB.resolve();
    await expect(Promise.all([dlA, dlB])).resolves.toEqual([
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_A) },
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_B) },
    ]);
  });

  it('serializes concurrent downloads of different Piper voices when the Piper binary is not executable', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const voiceBPath = expandHome(piperVoiceTildePath(VOICE_B));
    const readyFiles = new Set([PIPER_BIN_PATH, PIPER_LIB_SO_PATH]);
    const nonExecutable = new Set([PIPER_BIN_PATH]);
    mockFsFiles(readyFiles, { nonExecutable });

    const startedA = Promise.withResolvers();
    const finishA = Promise.withResolvers();
    const startedB = Promise.withResolvers();
    const finishB = Promise.withResolvers();

    execFile.mockImplementation((_cmd, _args, opts, done) => {
      if (opts.env.VOICE_NAME === VOICE_A) {
        startedA.resolve();
        finishA.promise.then(() => {
          nonExecutable.delete(PIPER_BIN_PATH);
          readyFiles.add(voiceAPath);
          done(null, { stdout: '', stderr: '' });
        });
      } else {
        startedB.resolve();
        finishB.promise.then(() => {
          readyFiles.add(voiceBPath);
          done(null, { stdout: '', stderr: '' });
        });
      }
    });

    const cfg = voiceCfg();
    const dlA = downloadPiperVoice(VOICE_A, cfg);
    const dlB = downloadPiperVoice(VOICE_B, cfg);

    await startedA.promise;
    await new Promise(setImmediate);
    expect(execFile).toHaveBeenCalledTimes(1);

    finishA.resolve();
    await startedB.promise;
    expect(execFile).toHaveBeenCalledTimes(2);

    finishB.resolve();
    await expect(Promise.all([dlA, dlB])).resolves.toEqual([
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_A) },
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_B) },
    ]);
  });

  it('serializes reconcile and downloadPiperVoice for distinct voices when Piper binary exists but companion libs are missing', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const voiceBPath = expandHome(piperVoiceTildePath(VOICE_B));
    const readyFiles = new Set([PIPER_BIN_PATH]);
    mockFsFiles(readyFiles);

    const firstStarted = Promise.withResolvers();
    const firstFinish = Promise.withResolvers();
    const secondStarted = Promise.withResolvers();
    const secondFinish = Promise.withResolvers();

    execFile
      .mockImplementationOnce((_cmd, _args, _opts, done) => {
        firstStarted.resolve();
        firstFinish.promise.then(() => {
          readyFiles.add(PIPER_LIB_SO_PATH);
          readyFiles.add(voiceAPath);
          done(null, { stdout: '', stderr: '' });
        });
      })
      .mockImplementationOnce((_cmd, _args, _opts, done) => {
        secondStarted.resolve();
        secondFinish.promise.then(() => {
          readyFiles.add(voiceBPath);
          done(null, { stdout: '', stderr: '' });
        });
      });

    const cfg = voiceCfg({ stt: { ...VOICE_DEFAULTS.stt, engine: 'web-speech' } });
    const rec = reconcile(cfg);
    await firstStarted.promise;

    const dlB = downloadPiperVoice(VOICE_B, cfg);
    await new Promise(setImmediate);
    expect(execFile).toHaveBeenCalledTimes(1);

    // PM2 controls remain unblocked while reconcile and audition serialize on the binary lock.
    await expect(stopWhisper()).resolves.toEqual({ stopped: true });

    firstFinish.resolve();
    await secondStarted.promise;
    expect(execFile).toHaveBeenCalledTimes(2);

    secondFinish.resolve();
    await expect(rec).resolves.toEqual({ skipped: 'superseded' });
    await expect(dlB).resolves.toEqual({ downloaded: true, voicePath: piperVoiceTildePath(VOICE_B) });
  });

  it('serializes callers targeting the same managed voice basename from different configured paths', async () => {
    const managedVoiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const customVoiceAPath = `/custom/alt-voices/${VOICE_A}.onnx`;
    // Piper binary and companion libs are complete, so only the per-voice lock can serialize these two callers.
    const readyFiles = new Set([PIPER_BIN_PATH, PIPER_LIB_SO_PATH]);
    mockFsFiles(readyFiles);

    const recStarted = Promise.withResolvers();
    const recFinish = Promise.withResolvers();

    execFile.mockImplementationOnce((_cmd, _args, opts, done) => {
      expect(opts.env.VOICE_NAME).toBe(VOICE_A);
      recStarted.resolve();
      recFinish.promise.then(() => {
        readyFiles.add(managedVoiceAPath);
        done(null, { stdout: '', stderr: '' });
      });
    });

    const customCfg = voiceCfg({
      stt: { ...VOICE_DEFAULTS.stt, engine: 'web-speech' },
      tts: { engine: 'piper', piper: { voicePath: customVoiceAPath } },
    });
    const rec = reconcile(customCfg);
    await recStarted.promise;

    // downloadPiperVoice targets ~/.portos/voice/voices/<VOICE_A>.onnx — same managed VOICE_NAME as customCfg.
    const dlA = downloadPiperVoice(VOICE_A, voiceCfg());
    await new Promise(setImmediate);
    expect(execFile).toHaveBeenCalledTimes(1);

    recFinish.resolve();
    await expect(rec).resolves.toEqual({ skipped: 'web-speech', piperProvisioned: true });
    // Once reconcile finishes, downloadPiperVoice enters the same per-voice lock, sees the managed voice verified, and skips.
    await expect(dlA).resolves.toEqual({ skipped: true, voicePath: piperVoiceTildePath(VOICE_A) });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('rechecks shared Piper readiness under the provisioning lock if companion libs disappear while waiting', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const voiceBPath = expandHome(piperVoiceTildePath(VOICE_B));
    const readyFiles = new Set([PIPER_BIN_PATH, PIPER_LIB_SO_PATH]);
    mockFsFiles(readyFiles);

    const firstAStarted = Promise.withResolvers();
    const firstAFinish = Promise.withResolvers();
    const secondAStarted = Promise.withResolvers();
    const secondAFinish = Promise.withResolvers();
    const bStarted = Promise.withResolvers();
    const bFinish = Promise.withResolvers();

    let callIndex = 0;
    execFile.mockImplementation((_cmd, _args, opts, done) => {
      callIndex += 1;
      if (callIndex === 1) {
        expect(opts.env.VOICE_NAME).toBe(VOICE_A);
        firstAStarted.resolve();
        firstAFinish.promise.then(() => {
          // Simulate companion libs disappearing before the queued waiter runs (and voice A not yet verified).
          readyFiles.delete(PIPER_LIB_SO_PATH);
          done(null, { stdout: '', stderr: '' });
        });
      } else if (opts.env.VOICE_NAME === VOICE_A) {
        secondAStarted.resolve();
        secondAFinish.promise.then(() => {
          readyFiles.add(PIPER_LIB_SO_PATH);
          readyFiles.add(voiceAPath);
          done(null, { stdout: '', stderr: '' });
        });
      } else {
        bStarted.resolve();
        bFinish.promise.then(() => {
          readyFiles.add(voiceBPath);
          done(null, { stdout: '', stderr: '' });
        });
      }
    });

    const cfg = voiceCfg();
    // Both Voice A callers start while companion libs are present (neither initially takes binary lock).
    const firstA = downloadPiperVoice(VOICE_A, cfg);
    await firstAStarted.promise;
    const queuedA = downloadPiperVoice(VOICE_A, cfg);
    await new Promise(setImmediate);

    // First Voice A fails post-check after companion libs vanish; queued Voice A rechecks under the lock and acquires binary lock.
    firstAFinish.resolve();
    await expect(firstA).rejects.toThrow(/still not usable/);
    await secondAStarted.promise;

    // A concurrent Voice B download must now serialize behind queued Voice A because it re-acquired the binary lock.
    const dlB = downloadPiperVoice(VOICE_B, cfg);
    await new Promise(setImmediate);
    expect(execFile).toHaveBeenCalledTimes(2);

    secondAFinish.resolve();
    await expect(queuedA).resolves.toEqual({ downloaded: true, voicePath: piperVoiceTildePath(VOICE_A) });
    await bStarted.promise;
    expect(execFile).toHaveBeenCalledTimes(3);

    bFinish.resolve();
    await expect(dlB).resolves.toEqual({ downloaded: true, voicePath: piperVoiceTildePath(VOICE_B) });
  });

  it('serializes concurrent downloads of different Piper voices when the shared Piper binary is missing', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const voiceBPath = expandHome(piperVoiceTildePath(VOICE_B));
    const readyFiles = new Set();
    existsSync.mockImplementation((p) => readyFiles.has(p));

    const startedA = Promise.withResolvers();
    const finishA = Promise.withResolvers();
    const startedB = Promise.withResolvers();
    const finishB = Promise.withResolvers();

    execFile.mockImplementation((_cmd, _args, opts, done) => {
      if (opts.env.VOICE_NAME === VOICE_A) {
        startedA.resolve();
        finishA.promise.then(() => {
          readyFiles.add(PIPER_BIN_PATH);
          readyFiles.add(voiceAPath);
          done(null, { stdout: '', stderr: '' });
        });
      } else {
        startedB.resolve();
        finishB.promise.then(() => {
          readyFiles.add(voiceBPath);
          done(null, { stdout: '', stderr: '' });
        });
      }
    });

    const cfg = voiceCfg();
    const dlA = downloadPiperVoice(VOICE_A, cfg);
    const dlB = downloadPiperVoice(VOICE_B, cfg);

    await startedA.promise;
    await new Promise(setImmediate);
    // Second download must wait on the shared binary lock so setup-voice scripts don't race on PIPER_DIR.
    expect(execFile).toHaveBeenCalledTimes(1);

    finishA.resolve();
    await startedB.promise;
    expect(execFile).toHaveBeenCalledTimes(2);

    finishB.resolve();
    await expect(Promise.all([dlA, dlB])).resolves.toEqual([
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_A) },
      { downloaded: true, voicePath: piperVoiceTildePath(VOICE_B) },
    ]);
  });

  it('serializes binary-installing reconcile and downloadPiperVoice while keeping stopWhisper unblocked', async () => {
    const voiceAPath = expandHome(piperVoiceTildePath(VOICE_A));
    const readyFiles = new Set();
    existsSync.mockImplementation((p) => readyFiles.has(p));

    const firstStarted = Promise.withResolvers();
    const firstFinish = Promise.withResolvers();
    const secondStarted = Promise.withResolvers();
    const secondFinish = Promise.withResolvers();

    execFile
      .mockImplementationOnce((_cmd, _args, _opts, done) => {
        firstStarted.resolve();
        firstFinish.promise.then(() => {
          readyFiles.add(PIPER_BIN_PATH);
          readyFiles.add(expandHome(VOICE_DEFAULTS.stt.modelPath));
          whichFirst.mockResolvedValue('/usr/bin/whisper-server');
          done(null, { stdout: '', stderr: '' });
        });
      })
      .mockImplementationOnce((_cmd, _args, _opts, done) => {
        secondStarted.resolve();
        secondFinish.promise.then(() => {
          readyFiles.add(voiceAPath);
          done(null, { stdout: '', stderr: '' });
        });
      });

    const cfg = voiceCfg({ tts: { engine: 'qwen3-tts', piper: { voicePath: piperVoiceTildePath(VOICE_A) } } });
    const rec = reconcile(cfg);
    await firstStarted.promise;

    const dl = downloadPiperVoice(VOICE_A, voiceCfg());
    await new Promise(setImmediate);
    expect(execFile).toHaveBeenCalledTimes(1);

    // Process control stays responsive even while both provisioning callers are queued on the binary lock.
    await expect(stopWhisper()).resolves.toEqual({ stopped: true });

    firstFinish.resolve();
    await secondStarted.promise;
    expect(execFile).toHaveBeenCalledTimes(2);

    secondFinish.resolve();
    await expect(rec).resolves.toEqual({ skipped: 'superseded' });
    await expect(dl).resolves.toEqual({ downloaded: true, voicePath: piperVoiceTildePath(VOICE_A) });
  });
});
