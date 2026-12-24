import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../lib/hostShutdown.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('../lib/childProcess.js', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: (...args) => spawn(...args),
}));

const { default: mediaService } = await import('./mediaService.js');

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = vi.fn();
  return proc;
}

beforeEach(() => {
  mediaService.stopAll();
  spawn.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  mediaService.stopAll();
  resetHostShutdownFlagForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('mediaService stream ownership', () => {
  it('escalates ignored stops for active and replaced captures and spares a child that exits', async () => {
    vi.useFakeTimers();
    const oldVideo = fakeProcess();
    const activeVideo = fakeProcess();
    const oldAudio = fakeProcess();
    const activeAudio = fakeProcess();
    spawn.mockReturnValueOnce(oldVideo).mockReturnValueOnce(activeVideo)
      .mockReturnValueOnce(oldAudio).mockReturnValueOnce(activeAudio);
    const oldStream = mediaService.startVideoStream('0');
    mediaService.startVideoStream('1');
    mediaService.startAudioStream('0');
    mediaService.startAudioStream('1');

    mediaService.stopAll();
    expect(oldStream.writableEnded).toBe(true);
    expect(mediaService.isVideoStreaming()).toBe(false);
    expect(mediaService.isAudioStreaming()).toBe(false);
    const drained = vi.fn();
    const stopping = mediaService.drainCaptureStops().then(drained);
    oldAudio.signalCode = 'SIGTERM';
    oldAudio.emit('close', null, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(999);
    for (const child of [oldVideo, activeVideo, oldAudio, activeAudio]) {
      expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    }
    expect(drained).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(oldVideo.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(activeVideo.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(activeAudio.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(oldAudio.kill.mock.calls).toEqual([['SIGTERM']]);
  });

  it('rejects new captures once the host is shutting down', () => {
    markHostShuttingDown();
    expect(() => mediaService.startVideoStream()).toThrow(expect.objectContaining({ status: 503 }));
    expect(() => mediaService.startAudioStream()).toThrow(expect.objectContaining({ status: 503 }));
    expect(spawn).not.toHaveBeenCalled();
  });

  it('throws 400 VALIDATION_ERROR ServerError for non-numeric device IDs', () => {
    expect(() => mediaService.startVideoStream('bad')).toThrow(expect.objectContaining({ status: 400, code: 'VALIDATION_ERROR' }));
    expect(() => mediaService.startAudioStream('1:2')).toThrow(expect.objectContaining({ status: 400, code: 'VALIDATION_ERROR' }));
    expect(spawn).not.toHaveBeenCalled();
  });

  it('ignores a replaced video process close event', () => {
    const oldProcess = fakeProcess();
    const replacementProcess = fakeProcess();
    spawn.mockReturnValueOnce(oldProcess).mockReturnValueOnce(replacementProcess);

    mediaService.startVideoStream('0');
    const replacement = mediaService.startVideoStream('1');
    oldProcess.emit('close', 0);

    expect(oldProcess.kill).toHaveBeenCalledWith('SIGTERM');
    expect(mediaService.getVideoStream()).toBe(replacement);
    expect(mediaService.isVideoStreaming()).toBe(true);

    replacementProcess.emit('close', 0);
    expect(mediaService.getVideoStream()).toBeNull();
    expect(mediaService.isVideoStreaming()).toBe(false);
  });

  it('ignores a replaced audio process close event', () => {
    const oldProcess = fakeProcess();
    const replacementProcess = fakeProcess();
    spawn.mockReturnValueOnce(oldProcess).mockReturnValueOnce(replacementProcess);

    mediaService.startAudioStream('0');
    const replacement = mediaService.startAudioStream('1');
    oldProcess.emit('close', 0);

    expect(oldProcess.kill).toHaveBeenCalledWith('SIGTERM');
    expect(mediaService.getAudioStream()).toBe(replacement);
    expect(mediaService.isAudioStreaming()).toBe(true);

    replacementProcess.emit('close', 0);
    expect(mediaService.getAudioStream()).toBeNull();
    expect(mediaService.isAudioStreaming()).toBe(false);
  });
});

describe('media device probe bounds', () => {
  it('kills a hung probe and rejects without retaining its output listener', async () => {
    vi.useFakeTimers();
    const proc = fakeProcess();
    spawn.mockReturnValue(proc);
    const result = expect(mediaService.listDevices()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(proc.stderr.listenerCount('data')).toBe(0);
    proc.emit('close', 1);
    vi.useRealTimers();
  });

  it('rejects oversized probe output and still parses the next normal probe', async () => {
    const oversized = fakeProcess();
    const normal = fakeProcess();
    spawn.mockReturnValueOnce(oversized).mockReturnValueOnce(normal);
    const failure = expect(mediaService.listDevices()).rejects.toThrow('exceeded limit');
    oversized.stderr.emit('data', Buffer.alloc(1024 * 1024 + 1));
    await failure;
    expect(oversized.kill).toHaveBeenCalledWith('SIGKILL');
    const devices = mediaService.listDevices();
    normal.stderr.emit('data', '[AVFoundation] AVFoundation video devices:\n[AVFoundation] [0] Example Camera\n[AVFoundation] AVFoundation audio devices:\n[AVFoundation] [1] Example Microphone\n');
    normal.emit('close', 1);
    await expect(devices).resolves.toEqual({ video: [{ id: '0', name: 'Example Camera' }], audio: [{ id: '1', name: 'Example Microphone' }] });
  });
});

describe('mediaService idle viewer stop', () => {
  it.each([
    ['video', 'startVideoStream', 'isVideoStreaming'],
    ['audio', 'startAudioStream', 'isAudioStreaming'],
  ])('stops %s capture once after the last viewer leaves, and spares it while one remains', (kind, start, isOn) => {
    vi.useFakeTimers();
    const proc = fakeProcess();
    spawn.mockReturnValueOnce(proc);
    mediaService[start]('0');
    const first = mediaService.addViewer(kind);
    const second = mediaService.addViewer(kind);

    vi.advanceTimersByTime(60_000);
    expect(mediaService[isOn]()).toBe(true);

    first();
    first();
    vi.advanceTimersByTime(60_000);
    expect(mediaService[isOn]()).toBe(true);

    second();
    vi.advanceTimersByTime(29_999);
    expect(mediaService[isOn]()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(mediaService[isOn]()).toBe(false);
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });

  it('cancels the pending stop when a new viewer arrives inside the grace period', () => {
    vi.useFakeTimers();
    spawn.mockReturnValueOnce(fakeProcess());
    mediaService.startVideoStream('0');
    mediaService.addViewer('video')();
    vi.advanceTimersByTime(20_000);
    const release = mediaService.addViewer('video');
    vi.advanceTimersByTime(60_000);
    expect(mediaService.isVideoStreaming()).toBe(true);
    release();
  });

  it('stops a started capture that never gets a viewer', () => {
    vi.useFakeTimers();
    spawn.mockReturnValueOnce(fakeProcess());
    mediaService.startVideoStream('0');
    vi.advanceTimersByTime(30_000);
    expect(mediaService.isVideoStreaming()).toBe(false);
  });
});
