import { mkdtemp, symlink, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ root: '', track: vi.fn() }));
vi.mock('../../lib/fileUtils.js', async (original) => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, get music() { return fixture.root; } } };
});
vi.mock('../tracks/index.js', () => ({ getTrack: fixture.track }));

import { analyzeSynthYoutubeTrack, synthAudioReferenceBrief } from './synthAudioReference.js';
import { findFfmpeg } from '../../lib/ffmpeg.js';

describe('Synth reference audio', () => {
  beforeAll(async () => { fixture.root = await mkdtemp(join(tmpdir(), 'synth-ref-')); });
  afterAll(async () => { await rm(fixture.root, { recursive: true, force: true }); });

  it('describes pitch from PCM and refuses silence', () => {
    const rate = 22050;
    const tone = Float32Array.from({ length: rate * 2 }, (_, i) => 0.2 * Math.sin(2 * Math.PI * 440 * i / rate));
    expect(synthAudioReferenceBrief(tone, rate)).toMatch(/pitch classes A; .* A4/);
    expect(synthAudioReferenceBrief(new Float32Array(rate), rate)).toBeNull();
  });

  it('reads the imported take, not a newer track mix', async ({ skip }) => {
    const ffmpeg = await findFfmpeg();
    if (!ffmpeg) skip();
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=523.251:duration=2', join(fixture.root, 'original.mp3')]);
    fixture.track.mockResolvedValue({ audioFilename: 'new.wav', renders: [{ source: 'youtube', audioFilename: 'original.mp3' }] });
    const result = await analyzeSynthYoutubeTrack('track-a');
    expect(result.audioFilename).toBe('original.mp3');
    expect(result.summary).toMatch(/2.0 seconds.*\n.*pitch classes C; .* C5/);
  });

  it('refuses another source, traversal and symlinked files', async () => {
    await symlink(tmpdir(), join(fixture.root, 'linked.mp3'));
    for (const [source, audioFilename] of [['upload', 'original.mp3'], ['youtube', '../escape.mp3'], ['youtube', 'linked.mp3']]) {
      fixture.track.mockResolvedValue({ renders: [{ source, audioFilename }] });
      await expect(analyzeSynthYoutubeTrack('track-a')).rejects.toMatchObject({ status: 404, code: 'SYNTH_REFERENCE_MISSING' });
    }
  });
});
