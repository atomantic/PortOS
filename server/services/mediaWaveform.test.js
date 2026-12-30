import { describe, it, expect, afterAll, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'waveform-' });

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makeProxy(actual);
});
const decodes = vi.fn();
vi.mock('../lib/audioAnalysis.js', async () => {
  const actual = await vi.importActual('../lib/audioAnalysis.js');
  return { ...actual, decodeAudioToPcm: (...args) => { decodes(...args); return actual.decodeAudioToPcm(...args); } };
});

const { readWaveform } = await import('./mediaWaveform.js');
const { PATHS } = await import('../lib/fileUtils.js');

const haveFfmpeg = ['ffmpeg', 'ffprobe'].every((bin) => spawnSync(bin, ['-version']).status === 0);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);

// A 16-bit mono WAV that is silent but for 10ms of full scale at each of `atSecs`.
function writeImpulses(path, durationSec, atSecs, rate = 8000) {
  const data = Buffer.alloc(durationSec * rate * 2);
  for (const at of atSecs) {
    for (let i = 0; i < rate / 100; i += 1) data.writeInt16LE(i % 2 ? -32000 : 32000, (Math.round(at * rate) + i) * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
}

const loudestSec = ({ max, spanSec }) => (max.indexOf(Math.max(...max)) / max.length) * spanSec;

mkdirSync(PATHS.music, { recursive: true });
mkdirSync(PATHS.videos, { recursive: true });
afterAll(() => cleanup());

describe('readWaveform assets', () => {
  it('reports a missing file, clip or kind without decoding anything', async () => {
    writeFileSync(join(tempRoot, 'outside.wav'), 'x');
    writeFileSync(join(PATHS.data, 'video-history.json'), JSON.stringify([{ id: 'clip-escape', filename: '../outside.wav' }]));
    for (const asset of [
      { kind: 'music', ref: 'nope.wav' },
      { kind: 'music', ref: '../outside.wav' },
      { kind: 'images', ref: 'nope.png' },
      { kind: 'video', ref: 'unknown-clip' },
      { kind: 'video', ref: 'clip-escape' },
    ]) {
      expect(await readWaveform(asset)).toEqual({ status: 'missing' });
    }
    expect(decodes).not.toHaveBeenCalled();
  });
});

describe.skipIf(!haveFfmpeg)('readWaveform with ffmpeg', () => {
  it('finds impulses window by window, shares and caches the decode, and reads a replaced file again', async () => {
    const path = join(PATHS.music, 'impulse.wav');
    writeImpulses(path, 70, [2, 63]);
    const asset = { kind: 'music', ref: 'impulse.wav' };
    decodes.mockClear();

    const [first, joined] = await Promise.all([readWaveform(asset), readWaveform(asset)]);
    expect(joined).toBe(first);
    expect(await readWaveform(asset)).toBe(first);
    expect(decodes).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ status: 'ready', silent: false });
    expect(first.spanSec).toBeCloseTo(60, 1);
    expect(first.max.length).toBe(8192);
    expect(loudestSec(first)).toBeCloseTo(2, 1);

    const second = await readWaveform({ ...asset, window: 1 });
    expect(second.spanSec).toBeCloseTo(10, 1);
    expect(loudestSec(second)).toBeCloseTo(3, 1);
    expect(await readWaveform({ ...asset, window: 5 })).toMatchObject({ status: 'ready', spanSec: 0, max: [] });

    writeImpulses(path, 8, [5]);
    const replaced = await readWaveform(asset);
    expect(loudestSec(replaced)).toBeCloseTo(5, 1);
  }, 60_000);

  it('tells a silent file, a video without audio and an unreadable file apart', async () => {
    writeImpulses(join(PATHS.music, 'quiet.wav'), 2, []);
    writeFileSync(join(PATHS.music, 'broken.wav'), 'not audio');
    ffmpeg('-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=1', join(PATHS.videos, 'mute.mp4'));
    ffmpeg('-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', join(PATHS.videos, 'tone.mp4'));
    writeFileSync(join(PATHS.data, 'video-history.json'), JSON.stringify([
      { id: 'clip-mute', filename: 'mute.mp4' }, { id: 'clip-tone', filename: 'tone.mp4' },
    ]));

    expect(await readWaveform({ kind: 'music', ref: 'quiet.wav' })).toMatchObject({ status: 'ready', silent: true });
    expect(await readWaveform({ kind: 'video', ref: 'clip-mute' })).toEqual({ status: 'no-audio' });
    expect(await readWaveform({ kind: 'video', ref: 'clip-tone' })).toMatchObject({ status: 'ready', silent: false });
    expect(await readWaveform({ kind: 'music', ref: 'broken.wav' })).toEqual({ status: 'failed' });
  }, 60_000);

  it('keeps a shared decode for the caller that stays when another leaves', async () => {
    writeImpulses(join(PATHS.music, 'shared.wav'), 2, [1]);
    const asset = { kind: 'music', ref: 'shared.wav' };
    const controller = new AbortController();
    const leaving = readWaveform(asset, { signal: controller.signal });
    const staying = readWaveform(asset);
    controller.abort();
    expect(await leaving).toEqual({ status: 'failed' });
    expect(await staying).toMatchObject({ status: 'ready' });
  }, 30_000);

  it('does not decode for a caller that has already gone', async () => {
    writeImpulses(join(PATHS.music, 'gone.wav'), 2, [1]);
    const controller = new AbortController();
    controller.abort();
    decodes.mockClear();
    expect(await readWaveform({ kind: 'music', ref: 'gone.wav' }, { signal: controller.signal })).toEqual({ status: 'failed' });
    expect(decodes).not.toHaveBeenCalled();
    expect(await readWaveform({ kind: 'music', ref: 'gone.wav' })).toMatchObject({ status: 'ready' });
  }, 30_000);
});
