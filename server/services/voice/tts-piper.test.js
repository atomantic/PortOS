import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter, getEventListeners } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Per-test override so one suite can hold both the deterministic EPIPE cases
// below and a future real-binary case without vi.mock's per-file hoisting
// forcing a choice between them (see fineTuning.test.js for the same shape).
let spawnOverride = null;

vi.mock('../../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn: (...args) => (spawnOverride ? spawnOverride(...args) : actual.spawn(...args)) };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...await importOriginal(),
  getVoiceConfig: vi.fn(),
  voiceHome: () => testHome,
}));

const testHome = await mkdtemp(join(tmpdir(), 'piper-catalog-test-'));
afterAll(async () => { await rm(testHome, { recursive: true, force: true }); });
const GOOD_CONFIG = '{"audio":{"sample_rate":22050},"phoneme_id_map":{"a":[14]}}';
const BAD_CONFIG = '{"audio":{"sample_rate":22050},"phoneme_id_map":{"aɪ":[161]}}';
const { synthesizePiper, listPiperVoices } = await import('./tts-piper.js');
const { IS_WIN } = await import('./config.js');

// A minimal child-process double: an EventEmitter with stdin/stdout/stderr.
// stdin is itself an EventEmitter (not a bare stub) so the production
// guardChildStdin listener has something real to attach to.
function makeFakeChild() {
  const child = new EventEmitter();
  child.kill = vi.fn();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() });
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

describe('synthesizePiper', () => {
  let voiceDir;
  let voicePath;

  beforeEach(async () => {
    voiceDir = await mkdtemp(join(tmpdir(), 'portos-piper-voice-'));
    voicePath = join(voiceDir, 'test-voice.onnx');
    await writeFile(voicePath, Buffer.from('fake-onnx-model'));
    await writeFile(`${voicePath}.json`, GOOD_CONFIG);
    spawnOverride = null;
  });

  afterEach(async () => {
    spawnOverride = null;
    vi.useRealTimers();
    await rm(voiceDir, { recursive: true, force: true });
  });

  it('rejects a pre-aborted request without spawning a child', async () => {
    const controller = new AbortController();
    controller.abort();
    spawnOverride = vi.fn(() => makeFakeChild());

    await expect(synthesizePiper('hello', { piper: { voicePath } }, controller.signal))
      .rejects.toThrow('piper synthesis aborted');
    expect(spawnOverride).not.toHaveBeenCalled();
  });

  it('refuses an incompatible Piper sidecar before spawning', async () => {
    await writeFile(`${voicePath}.json`, BAD_CONFIG);
    const child = makeFakeChild();
    spawnOverride = vi.fn(() => {
      setImmediate(() => child.emit('close', null, 'SIGABRT'));
      return child;
    });

    await expect(synthesizePiper('hello', { piper: { voicePath } })).rejects.toThrow(/aɪ.*newer Piper runtime/);
    expect(spawnOverride).not.toHaveBeenCalled();
  });

  it('rejects without spawning when aborted during async pre-flight checks', async () => {
    const controller = new AbortController();
    spawnOverride = vi.fn(() => makeFakeChild());

    const promise = synthesizePiper('hello', { piper: { voicePath } }, controller.signal);
    controller.abort();

    await expect(promise).rejects.toThrow('piper synthesis aborted');
    expect(spawnOverride).not.toHaveBeenCalled();
  });

  it('reports the native signal instead of an exit code of null', async () => {
    const child = makeFakeChild();
    const spawned = Promise.withResolvers();
    spawnOverride = vi.fn(() => { spawned.resolve(); return child; });
    const spoken = synthesizePiper('hello', { piper: { voicePath } });
    await spawned.promise;
    child.emit('close', null, 'SIGABRT');
    await expect(spoken).rejects.toThrow('piper killed by SIGABRT');
  });

  it('removes the shared abort listener each time a Piper child closes', async () => {
    const controller = new AbortController();
    for (let i = 0; i < 3; i++) {
      const child = makeFakeChild();
      const spawned = Promise.withResolvers();
      spawnOverride = vi.fn(() => { spawned.resolve(); return child; });
      const promise = synthesizePiper('hello', { piper: { voicePath } }, controller.signal);
      await spawned.promise;
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
      child.emit('close', 1);
      await expect(promise).rejects.toThrow('piper exited 1');
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
  });

  it('escalates an aborting child that has not exited after rejecting synthesis', async () => {
    vi.useFakeTimers();
    const child = Object.assign(makeFakeChild(), { exitCode: null, signalCode: null });
    const spawned = Promise.withResolvers();
    spawnOverride = vi.fn(() => { spawned.resolve(); return child; });
    const controller = new AbortController();
    const promise = synthesizePiper('hello', { piper: { voicePath } }, controller.signal);
    await spawned.promise;

    controller.abort();
    await expect(promise).rejects.toThrow('piper synthesis aborted');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(8000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null, 'SIGKILL');
  });

  it('marks an incompatible model as not downloaded in the curated picker', async () => {
    const name = 'en_GB-jenny_dioco-medium';
    const voices = join(testHome, 'voices');
    const model = join(voices, name + '.onnx');
    await mkdir(voices, { recursive: true });
    await writeFile(model, 'mock model');
    await writeFile(model + '.json', BAD_CONFIG);
    expect((await listPiperVoices()).find(voice => voice.name === name)).toMatchObject({ downloaded: false });
    await writeFile(model + '.json', GOOD_CONFIG);
    expect((await listPiperVoices()).find(voice => voice.name === name)).toMatchObject({ downloaded: true });
  });

  it('lists only the portable tilde path, never the host-absolute model path (#24421)', async () => {
    const voices = await listPiperVoices();
    expect(voices.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(voices);
    expect(voices.every(voice => !('resolvedPath' in voice))).toBe(true);
    expect(voices.every(voice => voice.path.startsWith('~/'))).toBe(true);
    expect(serialized).not.toContain(testHome);
  });

  it('creates no Piper child when the turn aborts during facade configuration loading', async () => {
    const { getVoiceConfig } = await import('./config.js');
    const { synthesize } = await import('./tts.js');
    const controller = new AbortController();
    let resolveConfig;
    getVoiceConfig.mockReturnValueOnce(new Promise((resolve) => { resolveConfig = resolve; }));
    spawnOverride = vi.fn(() => makeFakeChild());

    const promise = synthesize('hello', { signal: controller.signal });
    controller.abort();
    resolveConfig({ tts: { engine: 'piper', piper: { voicePath } } });

    await expect(promise).rejects.toThrow('piper synthesis aborted');
    expect(spawnOverride).not.toHaveBeenCalled();
  });

  // #7006: an unlistened 'error' on child.stdin re-throws in Node and crashes
  // the whole server process (there is no request lifecycle to catch it).
  // Piper emits exactly this when it exits (missing shared libs, bad flags)
  // before finishing its read of stdin.
  it('rejects cleanly instead of crashing when piper closes stdin before reading it (EPIPE)', async () => {
    const child = makeFakeChild();
    const spawned = Promise.withResolvers();
    spawnOverride = vi.fn(() => { spawned.resolve(); return child; });

    const promise = synthesizePiper('hello world', { piper: { voice: 'test-voice', voicePath } });
    await spawned.promise;

    // Emitting 'error' on stdin must not throw synchronously — that would mean
    // no listener was attached and Node would treat it as an uncaught error.
    expect(() => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();

    // The child's own close handler is the authoritative settle point.
    child.stderr.emit('data', Buffer.from('piper: failed to load shared library'));
    child.emit('close', 1);

    await expect(promise).rejects.toThrow(/piper exited 1/);
    await vi.dynamicImportSettled();
    expect(child.stdin.write).not.toHaveBeenCalled();
  });

  it('answers a missing voice as 503 PIPER_VOICE_UNAVAILABLE, keeping the message', async () => {
    const err = await synthesizePiper('hello', { piper: { voicePath: join(voiceDir, 'absent.onnx') } })
      .then(() => null, (e) => e);
    expect(err).toMatchObject({ status: 503, code: 'PIPER_VOICE_UNAVAILABLE' });
    expect(err.message).toMatch(/^Piper voice not usable \(.+\)\. /);
  });

  it('keeps a Piper process crash untyped, so it still answers 500', async () => {
    const child = makeFakeChild();
    const spawned = Promise.withResolvers();
    spawnOverride = vi.fn(() => { spawned.resolve(); return child; });

    const promise = synthesizePiper('hello world', { piper: { voice: 'test-voice', voicePath } });
    await spawned.promise;
    child.emit('close', 1);

    const err = await promise.then(() => null, (e) => e);
    expect(err.message).toMatch(/^piper exited 1/);
    expect(err.status).toBeUndefined();
    expect(err.code).toBeUndefined();
  });

  it('rejects cleanly when the piper binary fails to spawn at all (ENOENT)', async () => {
    const child = makeFakeChild();
    const spawned = Promise.withResolvers();
    spawnOverride = vi.fn(() => { spawned.resolve(); return child; });

    const promise = synthesizePiper('hello world', { piper: { voice: 'test-voice', voicePath } });
    await spawned.promise;

    child.emit('error', Object.assign(new Error('spawn piper ENOENT'), { code: 'ENOENT' }));

    await expect(promise).rejects.toThrow(/ENOENT/);
  });

  // On Windows, piper writes to a temp file instead of stdout (see tts-piper.js),
  // so this stdout-streaming path only applies elsewhere.
  it.skipIf(IS_WIN)('resolves with the synthesized WAV bytes on a clean exit', async () => {
    const child = makeFakeChild();
    const spawned = Promise.withResolvers();
    spawnOverride = vi.fn(() => { spawned.resolve(); return child; });

    const promise = synthesizePiper('hello world', { piper: { voice: 'test-voice', voicePath } });
    await spawned.promise;
    child.stdout.emit('data', Buffer.from('RIFFwav'));
    child.emit('close', 0);

    const result = await promise;
    expect(result.wav.toString()).toBe('RIFFwav');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });
});
