import { dirname } from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('../../lib/childProcess.js', async (importOriginal) => ({ ...await importOriginal(), spawn: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(), mkdtemp: vi.fn(actual.mkdtemp) };
});
vi.mock('./qwen3TtsRuntime.js', async (importOriginal) => ({
  ...await importOriginal(), resolveQwen3Python: vi.fn().mockResolvedValue('python3'),
}));
import { spawn } from '../../lib/childProcess.js';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { resolveQwen3Python } from './qwen3TtsRuntime.js';
import { synthesizeQwen3, listQwen3Voices } from './tts-qwen3.js';

const modelId = 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign';
const evidence = { ok: true, modelRevision: `${modelId}@${'a'.repeat(40)}`, effectiveControls: { mode: 'design', seed: 42, rate: 1, instructions: 'warm low alto' } };
// Explicit PCM fixture, never production/model-generated speech.
const wav = Buffer.alloc(4844, 1);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(4800, 40);

const writeInput = vi.fn();

function runnerChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = writeInput;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

function runnerResponse(response, code = 0, inputError = null) {
  spawn.mockImplementation(() => {
    const child = runnerChild();
    queueMicrotask(() => {
      if (inputError) child.stdin.emit('error', inputError);
      (code === 0 ? child.stdout : child.stderr).emit('data', JSON.stringify(response));
      child.emit('close', code);
    });
    return child;
  });
}

describe('tts-qwen3', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readFile.mockImplementation(async path => {
      if (process.platform !== 'win32') expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
      return wav;
    });
    runnerResponse(evidence);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not resolve Python, create a directory or spawn for a pre-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(synthesizeQwen3('Example', {}, controller.signal)).rejects.toBe(controller.signal.reason);
    expect(resolveQwen3Python).not.toHaveBeenCalled();
    expect(mkdtemp).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'abort'])('escalates a synthesis %s and waits for close before removing its directory', async (stop) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const controller = new AbortController();
    const spawned = Promise.withResolvers();
    const child = runnerChild();
    spawn.mockImplementation((_python, args) => {
      spawned.resolve(dirname(args.at(-1)));
      return child;
    });
    const result = synthesizeQwen3('Example', {}, controller.signal);
    const verdict = stop === 'timeout'
      ? expect(result).rejects.toMatchObject({ status: 504, code: 'QWEN3_SYNTHESIS_TIMEOUT' })
      : expect(result).rejects.toMatchObject({ name: 'AbortError' });
    const directory = await spawned.promise;

    if (stop === 'timeout') await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    else controller.abort();
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    expect((await stat(directory)).isDirectory()).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect((await stat(directory)).isDirectory()).toBe(true);

    child.emit('close', null, 'SIGKILL');
    await verdict;
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('enumerates default Qwen3 voices', async () => {
    const voices = await listQwen3Voices();
    expect(voices).toContainEqual(expect.objectContaining({
      id: 'qwen3-tts:warm-narrator',
      voice: 'warm-narrator',
      name: 'Warm Narrator (1.7B Design)',
      label: 'Warm Narrator (1.7B Design)',
    }));
    expect(voices.every((preset) => preset.id === `qwen3-tts:${preset.voice}`)).toBe(true);
  });

  it('returns only playable audio with the actual immutable revision and buffered latency', async () => {
    const text = ' An invented example sentence.\n— ';
    const instructions = 'warm low alto';
    const result = await synthesizeQwen3(text, { mode: 'design', instructions });
    expect(result).toMatchObject({ wav, modelRevision: evidence.modelRevision, effectiveControls: evidence.effectiveControls });
    expect(result.firstAudioMs).toBe(result.latencyMs);
    const args = spawn.mock.calls[0][1];
    expect(args).toContain('--models-dir');
    expect(args).toContain('--stdin-json');
    expect(args.join(' ')).not.toContain(text);
    expect(args.join(' ')).not.toContain(instructions);
    expect(JSON.parse(writeInput.mock.calls[0][0])).toEqual({ text, instructions });
    await expect(stat(dirname(args.at(-1)))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sends a distinct delivery instruction for each preset and none for an unknown voice', async () => {
    const sent = [];
    for (const voice of ['warm-narrator', 'expressive-alto', 'clear-baritone']) {
      writeInput.mockClear();
      await synthesizeQwen3('Example', { voice });
      sent.push(JSON.parse(writeInput.mock.calls[0][0]).instructions);
    }
    expect(sent.every((i) => typeof i === 'string' && i.length > 0)).toBe(true);
    expect(new Set(sent).size).toBe(3);
    writeInput.mockClear();
    await synthesizeQwen3('Example', { voice: 'no-such-voice' });
    expect(JSON.parse(writeInput.mock.calls[0][0]).instructions).toBeUndefined();
    writeInput.mockClear();
    await synthesizeQwen3('Example', { voice: 'warm-narrator', instructions: 'profile supplied' });
    expect(JSON.parse(writeInput.mock.calls[0][0]).instructions).toBe('profile supplied');
  });

  it('sends the clone transcript on stdin alongside the speech text', async () => {
    const cloneModel = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base';
    runnerResponse({ ...evidence, modelRevision: `${cloneModel}@${'a'.repeat(40)}`, effectiveControls: { ...evidence.effectiveControls, mode: 'clone' } });
    const text = 'Example speech';
    const referenceTranscript = 'Invented words from the reference recording';
    await synthesizeQwen3(text, { referenceAudio: '/example/reference.wav', referenceTranscript });
    const args = spawn.mock.calls[0][1];
    expect(args).toContain('/example/reference.wav');
    expect(args.join(' ')).not.toContain(referenceTranscript);
    expect(JSON.parse(writeInput.mock.calls[0][0])).toEqual({ text, reference_transcript: referenceTranscript });
  });

  it('fails safely when the runner closes its input pipe early', async () => {
    runnerResponse(evidence, 0, new Error('EPIPE'));
    await expect(synthesizeQwen3('Example')).rejects.toMatchObject({ status: 502, code: 'QWEN3_SYNTHESIS_FAILED' });
    expect(readFile).not.toHaveBeenCalled();
    await expect(stat(dirname(spawn.mock.calls[0][1].at(-1)))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses unsupported operations without exposing child logs', async () => {
    runnerResponse({ code: 'QWEN3_RUNTIME_UNAVAILABLE', error: 'private reference detail' }, 1);
    await expect(synthesizeQwen3('An invented example sentence.', {
      mode: 'design', instructions: 'warm low alto',
    })).rejects.toMatchObject({ status: 503, code: 'QWEN3_RUNTIME_UNAVAILABLE' });
    expect(readFile).not.toHaveBeenCalled();
  });

  it('rejects missing or mismatched inference evidence and invalid WAV despite process success', async () => {
    runnerResponse({ ok: true });
    await expect(synthesizeQwen3('Example')).rejects.toMatchObject({ code: 'QWEN3_SYNTHESIS_INVALID_RESULT' });
    runnerResponse({ ...evidence, modelRevision: `other/model@${'a'.repeat(40)}` });
    await expect(synthesizeQwen3('Example')).rejects.toMatchObject({ code: 'QWEN3_SYNTHESIS_INVALID_RESULT' });
    runnerResponse(evidence);
    readFile.mockResolvedValue(Buffer.from('not a wav'));
    await expect(synthesizeQwen3('Example')).rejects.toMatchObject({ code: 'QWEN3_SYNTHESIS_INVALID_RESULT' });
  });

  it('speaks a fine-tuned voice only from the exact promoted checkpoint revision', async () => {
    const revision = `Qwen/Qwen3-TTS-12Hz-1.7B-Base@${'a'.repeat(40)}+sha256.${'b'.repeat(64)}`;
    const opts = { mode: 'fine-tuned', checkpointPath: '/example/checkpoint-step-20', modelId: revision };
    const fineTuned = { ok: true, modelRevision: revision, effectiveControls: { mode: 'fine-tuned', seed: 42, rate: 1, instructions: null } };
    runnerResponse(fineTuned);
    await expect(synthesizeQwen3('Example', opts)).resolves.toMatchObject({ modelRevision: revision });
    const args = spawn.mock.calls[0][1];
    expect(args[args.indexOf('--checkpoint-path') + 1]).toBe('/example/checkpoint-step-20');
    expect(args[args.indexOf('--mode') + 1]).toBe('fine-tuned');

    // Different trained weights under the same base revision are not this voice.
    runnerResponse({ ...fineTuned, modelRevision: revision.replace(/b{64}$/, 'c'.repeat(64)) });
    await expect(synthesizeQwen3('Example', opts)).rejects.toMatchObject({ code: 'QWEN3_SYNTHESIS_INVALID_RESULT' });

    spawn.mockClear();
    await expect(synthesizeQwen3('Example', { mode: 'fine-tuned', modelId: revision }))
      .rejects.toMatchObject({ status: 503, code: 'QWEN3_RUNTIME_UNAVAILABLE' });
    expect(spawn).not.toHaveBeenCalled();
  });
});
