import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from './childProcess.js';
import { hasAudioStream, probeFirstAudioStream } from './ffmpeg/probe.js';

vi.mock('./ffmpeg/discovery.js', () => ({ findFfmpeg: vi.fn(), findFfprobe: async () => 'ffprobe' }));
const ffprobeRun = vi.hoisted(() => vi.fn());
vi.mock('./childProcess.js', async original => ({
  ...await original(),
  spawn: vi.fn(),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: ffprobeRun }),
}));

afterEach(() => vi.useRealTimers());

it('treats a timed-out audio probe as silent even after receiving audio stream output', async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(signal => child.emit('close', null, signal)),
    exitCode: null,
    signalCode: null,
  });
  spawn.mockReturnValueOnce(child);
  const result = hasAudioStream('/fixture/clip.mp4', { timeoutMs: 15_000 });
  await vi.advanceTimersByTimeAsync(0);
  child.stdout.emit('data', Buffer.from('0\n'));
  await vi.advanceTimersByTimeAsync(14_999);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe(false);
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

const probeOutput = ({ streams = [], format = { start_time: '0.000000' }, stderr = '' } = {}) => ({
  stdout: JSON.stringify({ streams, format }), stderr,
});

it.each([
  ['a stream with a measured duration', { streams: [{ index: 0, start_time: '0.025057', duration: '2.000000' }], format: { start_time: '0.025057' } }, { present: true, endSec: 2 }],
  ['a stream that starts after its container', { streams: [{ index: 1, start_time: '3.000000', duration: '2.000000' }] }, { present: true, endSec: 5 }],
  ['a format without timestamps', { streams: [{ index: 0, duration: '2.000000' }], format: {} }, { present: true, endSec: 2 }],
  // With only one side timestamped, a late audio start cannot be ruled out.
  ['a timed container whose stream has no start', { streams: [{ index: 0, duration: '2.000000' }] }, { present: true, endSec: null }],
  ['a timed stream whose container has no start', { streams: [{ index: 0, start_time: '3.000000', duration: '2.000000' }], format: {} }, { present: true, endSec: null }],
  ['a stream without its own duration', { streams: [{ index: 0, start_time: '0.000000' }] }, { present: true, endSec: null }],
  // Raw ADTS and headerless MP3 can be off by a large factor, so the end stays unknown.
  ['a duration estimated from bitrate', { streams: [{ index: 0, duration: '3.534357' }], stderr: '[aac @ 0x0] Estimating duration from bitrate, this may be inaccurate\n' }, { present: true, endSec: null }],
  ['a container without an audio stream', {}, { present: false, endSec: null }],
])('reads %s', async (_label, output, expected) => {
  ffprobeRun.mockResolvedValueOnce(probeOutput(output));
  await expect(probeFirstAudioStream('/fixture/audio.m4a')).resolves.toEqual(expected);
});

it.each([
  ['fails', () => ffprobeRun.mockRejectedValueOnce(new Error('Invalid data found when processing input'))],
  ['prints nothing', () => ffprobeRun.mockResolvedValueOnce({ stdout: '', stderr: '' })],
  ['omits the stream list', () => ffprobeRun.mockResolvedValueOnce({ stdout: '{}', stderr: '' })],
])('reports unknown, never silence, when the audio probe %s', async (_label, arrange) => {
  arrange();
  await expect(probeFirstAudioStream('/fixture/audio.wav')).resolves.toEqual({ present: null, endSec: null });
});
