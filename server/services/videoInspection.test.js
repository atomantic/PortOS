import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-video-inspection-'),
}));

import { vi } from 'vitest';
import { PATHS } from '../lib/paths.js';
import { pcmToWavBuffer } from '../lib/chiptuneRender.js';
import {
  classifySceneCuts,
  inspectDownloadedVideo,
  summarizeAudioEvidence,
} from './videoInspection.js';

afterAll(() => cleanupTempDataRoots());

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

/** Generate a 120 BPM click track WAV (0.5s period) so the DSP finds a real rhythmic pulse. */
function makeClickTrackWav(durationSec, bpm = 120, sampleRate = 22050) {
  const total = Math.round(durationSec * sampleRate);
  const samples = new Float32Array(total);
  const period = Math.round((60 / bpm) * sampleRate);
  const clickLen = Math.round(0.015 * sampleRate);
  for (let beat = 0; beat * period < total; beat++) {
    const start = beat * period;
    for (let i = 0; i < clickLen && start + i < total; i++) {
      const env = Math.exp(-i / (sampleRate * 0.004));
      samples[start + i] = env * Math.sin((2 * Math.PI * 1000 * i) / sampleRate) * 0.9;
    }
  }
  return pcmToWavBuffer(samples, { sampleRate });
}

describe('classifySceneCuts', () => {
  it('distinguishes detected cuts, completed pass with no cuts, and failed pass', () => {
    expect(classifySceneCuts([1.0, 2.5])).toEqual({
      status: 'detected', threshold: 0.3, count: 2, timestampsSec: [1.0, 2.5],
    });
    expect(classifySceneCuts([])).toEqual({
      status: 'none', threshold: 0.3, count: 0, timestampsSec: [],
    });
    expect(classifySceneCuts(null)).toEqual({
      status: 'failed', threshold: 0.3, count: null, timestampsSec: null,
    });
  });
});

describe('summarizeAudioEvidence', () => {
  it('distinguishes silent (no stream), silent (all-zero PCM), reliable grid, unreliable grid, and failed decode', () => {
    expect(summarizeAudioEvidence(null, { hasAudioStream: false })).toMatchObject({
      status: 'silent', hasAudioStream: false, durationSec: null, bpm: null,
    });

    expect(summarizeAudioEvidence({
      durationSec: 4, waveform: [0, 0, 0], beats: [], downbeats: [], sections: [],
      bpm: null, tempoSource: null, tempoConfidence: null, gridDecision: null, gridReason: null,
      features: { envelopes: { rms: [0, 0], low: [0, 0], mid: [0, 0], high: [0, 0] }, truncatedAtSec: null },
    }, { hasAudioStream: true })).toMatchObject({
      status: 'silent', hasAudioStream: true, durationSec: 4, bpm: null,
    });

    expect(summarizeAudioEvidence({
      durationSec: 10, waveform: [0.5, 0.8], beats: [0.5, 1.0, 1.5], downbeats: [0.5],
      sections: [{ label: 'Section 1', startSec: 0, endSec: 10, energy: 1 }],
      bpm: 120, tempoSource: 'full', tempoConfidence: 0.82, gridDecision: 'use', gridReason: null,
      beatContrast: 0.4, beatSpread: 0.05, phaseCancellation: false,
      features: { envelopes: { rms: [0.4, 0.8], low: [0.3, 0.7], mid: [0.2, 0.5], high: [0.1, 0.3] }, truncatedAtSec: null },
    }, { hasAudioStream: true })).toMatchObject({
      status: 'reliable_grid', hasAudioStream: true, durationSec: 10, bpm: 120,
      tempoConfidence: 0.82, gridDecision: 'use',
      energy: { mean: 0.6, peak: 0.8, waveformBins: 2, bands: { low: 0.5, mid: 0.35, high: 0.2 } },
    });

    expect(summarizeAudioEvidence({
      durationSec: 6, waveform: [0.3, 0.4], beats: [], downbeats: [],
      sections: [{ label: 'Section 1', startSec: 0, endSec: 6, energy: 1 }],
      bpm: null, tempoSource: null, tempoConfidence: null, gridDecision: null, gridReason: null,
      features: { envelopes: { rms: [0.3, 0.4], low: [0.1, 0.1], mid: [0.3, 0.4], high: [0.05, 0.05] }, truncatedAtSec: null },
    }, { hasAudioStream: true })).toMatchObject({
      status: 'unreliable_grid', hasAudioStream: true, durationSec: 6, bpm: null, gridDecision: null,
    });

    expect(summarizeAudioEvidence(null, { hasAudioStream: true })).toMatchObject({
      status: 'failed', hasAudioStream: true, durationSec: null,
    });
  });
});

describe.skipIf(!hasFfmpeg)('inspectDownloadedVideo (real ffmpeg synthetic clips)', () => {
  it('returns geometry, timestamped stills, detected hard cut, audio evidence, and zero absolute paths', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const clickWav = join(PATHS.videos, 'click-120.wav');
    const clipPath = join(PATHS.videos, 'downloaded-cut-audio.mp4');
    writeFileSync(clickWav, makeClickTrackWav(4, 120));
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=red:s=320x180:d=2:r=24',
      '-f', 'lavfi', '-i', 'color=blue:s=320x180:d=2:r=24',
      '-i', clickWav,
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]',
      '-map', '[v]', '-map', '2:a',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
      clipPath,
    ]);

    const result = await inspectDownloadedVideo(clipPath);
    expect(result.media.width).toBe(320);
    expect(result.media.height).toBe(180);
    expect(result.media.frameRate).toBeCloseTo(24, 1);
    expect(result.media.durationSec).toBeGreaterThanOrEqual(3.8);
    expect(result.media.durationSec).toBeLessThanOrEqual(4.2);

    expect(result.contactSheet.url).toMatch(/^\/data\/video-thumbnails\/download-analysis-[a-f0-9]+-sheet\.png$/);
    expect(result.contactSheet.timestampsSec.length).toBeGreaterThanOrEqual(4);
    expect(result.stills.length).toBe(4); // 1 contact sheet + 3 keyframes
    for (const still of result.stills) {
      expect(still.url).toMatch(/^\/data\/video-thumbnails\//);
      const localFile = join(PATHS.videoThumbnails, decodeURIComponent(still.url.split('/').pop()));
      expect(existsSync(localFile)).toBe(true);
    }

    expect(result.cuts.status).toBe('detected');
    expect(result.cuts.count).toBeGreaterThanOrEqual(1);
    expect(result.cuts.timestampsSec.some((t) => Math.abs(t - 2.0) <= 0.25)).toBe(true);

    expect(result.audio.hasAudioStream).toBe(true);
    expect(['reliable_grid', 'unreliable_grid']).toContain(result.audio.status);
    expect(result.audio.durationSec).toBeGreaterThan(3.5);
    expect(result.audio.energy.peak).toBeGreaterThan(0);

    // No absolute filesystem paths leaked anywhere in the serialized payload.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(PATHS.data);
    expect(serialized).not.toContain(PATHS.videos);
    expect(serialized).not.toContain(PATHS.videoThumbnails);
    expect(serialized).not.toContain(clipPath);
  });

  it('reports silent audio and zero cuts distinctly on a silent single-shot clip', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const clipPath = join(PATHS.videos, 'downloaded-silent-steady.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=green:s=320x180:d=2:r=24',
      '-pix_fmt', 'yuv420p',
      clipPath,
    ]);

    const result = await inspectDownloadedVideo(clipPath);
    expect(result.cuts).toEqual({
      status: 'none', threshold: 0.3, count: 0, timestampsSec: [],
    });
    expect(result.audio.status).toBe('silent');
    expect(result.audio.hasAudioStream).toBe(false);
    expect(result.audio.durationSec).toBeNull();
    expect(result.audioPreviews).toEqual({ status: 'silent', clips: [] });
  });

  it('preserves unreliable-grid measurements and stills when audio preview extraction fails, then retries the preview', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const clipPath = join(PATHS.videos, 'downloaded-steady-tone.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=black:s=320x180:d=3:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
      clipPath,
    ]);

    const extractAudioPreview = vi.fn().mockRejectedValue(new Error('audio encoder failed'));
    const result = await inspectDownloadedVideo(clipPath, { extractAudioPreview });
    expect(extractAudioPreview).toHaveBeenCalledOnce();
    expect(result.audioPreviews).toEqual({ status: 'failed', clips: [] });
    expect(result.stills).toHaveLength(4);
    expect(result.cuts.status).toBe('none');
    expect(result.audio.status).toBe('unreliable_grid');
    expect(result.audio.hasAudioStream).toBe(true);
    expect(result.audio.durationSec).toBeGreaterThan(2.5);
    expect(result.audio.energy.peak).toBeGreaterThan(0);

    const analyzeAudio = vi.fn();
    const retried = await inspectDownloadedVideo(clipPath, { analyzeAudio });
    expect(analyzeAudio).not.toHaveBeenCalled();
    expect(retried.audio).toEqual(result.audio);
    expect(retried.audioPreviews.status).toBe('ready');
    expect(retried.audioPreviews.clips).toHaveLength(1);

    extractAudioPreview.mockClear();
    const cached = await inspectDownloadedVideo(clipPath, { extractAudioPreview });
    expect(extractAudioPreview).not.toHaveBeenCalled();
    expect(cached.audioPreviews).toEqual(retried.audioPreviews);
  });

  it('reports a failed cut pass distinctly from a completed pass with no cuts', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const clipPath = join(PATHS.videos, 'downloaded-cut-fail.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=yellow:s=320x180:d=2:r=24',
      '-pix_fmt', 'yuv420p',
      clipPath,
    ]);

    const result = await inspectDownloadedVideo(clipPath, {
      detectCuts: async () => null,
    });
    expect(result.cuts).toEqual({
      status: 'failed', threshold: 0.3, count: null, timestampsSec: null,
    });
  });

  it('rejects an unreadable or corrupt video file with 422 VIDEO_UNREADABLE and no filesystem path', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    const corruptPath = join(PATHS.videos, 'downloaded-corrupt.mp4');
    writeFileSync(corruptPath, 'not a real mp4 file');

    await expect(inspectDownloadedVideo(corruptPath)).rejects.toMatchObject({
      status: 422,
      code: 'VIDEO_UNREADABLE',
    });
    try {
      await inspectDownloadedVideo(corruptPath);
    } catch (err) {
      expect(err.message).not.toContain(corruptPath);
      expect(err.message).not.toContain(PATHS.videos);
    }
  });
});
