import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { MIXAMO_JOINT_ORDER } from '../../lib/humanoidAvatars/humanoidGlbBuilder.js';
import { AVATAR_PRESETS, DEFAULT_AVATAR_SPEC } from '../../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { buildHumanoidAvatarGlb, listAvatarBackends, resolveAvatarBackendId } from '../../lib/humanoidAvatars/avatarBackendRegistry.js';
import { buildMpfb2HumanoidGlb } from './mpfb2HumanoidGlb.js';
import { MPFB2_LICENSE_LABEL } from './mpfb2Runtime.js';
import { buildMpfb2JobSpec, hexToLinearRgba, mapSpecToMpfb2DetailTargets, mapSpecToMpfb2MacroDetails } from '../../lib/humanoidAvatars/mpfb2SpecMapper.js';
import { buildProceduralHumanoidGlb } from '../../lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { RIG_MOUTH_TARGETS } from '../../lib/voice/riggedAvatar.js';

describe('mpfb2SpecMapper', () => {
  it('maps HumanoidAvatarSpec into upstream MPFB2 v2.0.18 macro details, target basenames, armature, and OpenXR morphs', () => {
    const macro = mapSpecToMpfb2MacroDetails({
      ...DEFAULT_AVATAR_SPEC,
      body: { ...DEFAULT_AVATAR_SPEC.body, presentation: 'feminine', age: 42, heightCm: 180, build: 0.6 },
    });
    expect(macro.gender).toBe(0);
    expect(macro.age).toBeGreaterThan(0.5);
    expect(macro.height).toBeGreaterThan(0.5);
    expect(macro.cupsize).toBe(0.5);
    expect(macro.firmness).toBe(0.5);
    expect(macro.race).toEqual({ asian: 0.33, caucasian: 0.34, african: 0.33 });
    expect(macro).not.toHaveProperty('african');

    const targets = mapSpecToMpfb2DetailTargets({
      ...DEFAULT_AVATAR_SPEC,
      body: { ...DEFAULT_AVATAR_SPEC.body, shoulders: 0.9, waist: 0.1, hips: 0.85 },
      face: { ...DEFAULT_AVATAR_SPEC.face, jawWidth: 0.9, noseLength: 0.1, browDepth: 0.9 },
    });
    // Every target name must be an exact v2.0.18 basename (no directory prefixes) with positive weight
    for (const t of targets) {
      expect(t.name).not.toContain('/');
      expect(t.weight).toBeGreaterThan(0);
      expect(t.weight).toBeLessThanOrEqual(1);
    }
    expect(targets.some((t) => t.name === 'chin-width-incr')).toBe(true);
    expect(targets.some((t) => t.name === 'nose-scale-vert-decr')).toBe(true);
    expect(targets.some((t) => t.name === 'eyebrows-trans-forward')).toBe(true);
    expect(targets.some((t) => t.name === 'measure-shoulder-dist-incr')).toBe(true);
    expect(targets.some((t) => t.name === 'measure-waist-circ-decr')).toBe(true);
    expect(targets.some((t) => t.name === 'hip-scale-horiz-incr')).toBe(true);

    const job = buildMpfb2JobSpec(AVATAR_PRESETS[0].spec, {
      addonDir: '/tmp/addon',
      userDataDir: '/tmp/user_data',
      outputGlbPath: '/tmp/out.glb',
      reportPath: '/tmp/report.json',
    });
    expect(job.armature.skeletonHint).toBe('mixamo');
    expect(job.armature.bones).toHaveLength(MIXAMO_JOINT_ORDER.length);
    expect(job.openXrMorphTargets).toEqual([...RIG_MOUTH_TARGETS]);
    expect(hexToLinearRgba('#ffffff')).toEqual([1, 1, 1, 1]);
  });
});

describe('buildMpfb2HumanoidGlb', () => {
  it('throws AVATAR_BACKEND_UNAVAILABLE when Blender/MPFB2 is not ready', async () => {
    await expect(
      buildMpfb2HumanoidGlb(DEFAULT_AVATAR_SPEC, {
        probeReadinessImpl: async () => ({
          ready: false,
          reason: 'rigging-runtime-unavailable',
          detail: 'Blender runtime missing',
          blender: { ready: false, python: null },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'AVATAR_BACKEND_UNAVAILABLE',
      status: 503,
    });
  });

  it('builds a CC0 rigged GLB via the out-of-process worker and reads back the report', async () => {
    const sampleGlb = buildProceduralHumanoidGlb(DEFAULT_AVATAR_SPEC).glb;
    const runWorkerImpl = vi.fn(async ({ jobFile }) => {
      const job = JSON.parse(await readFile(jobFile, 'utf8'));
      await writeFile(job.outputGlbPath, sampleGlb);
      await writeFile(job.reportPath, JSON.stringify({
        version: 1,
        ok: true,
        boneCount: 17,
        morphCount: 19,
        morphCoverage: { total: 19, native: 0, synthesized: 19, missing: [] },
        portraitCamera: { height: 0.42, target: [0, 1.56, 0] },
        attachedAssets: [{ slot: 'hair', file: 'short01.mhclo' }],
        warnings: [],
        byteLength: sampleGlb.byteLength,
      }));
      return { code: 0, tail: '' };
    });

    const out = await buildMpfb2HumanoidGlb(DEFAULT_AVATAR_SPEC, {
      mpfb2Dir: '/tmp/fake-mpfb2',
      probeReadinessImpl: async () => ({
        ready: true,
        reason: null,
        detail: 'ready',
        blender: { ready: true, python: '/fake/rigging/bin/python', version: '5.2.3' },
      }),
      runWorkerImpl,
    });

    expect(runWorkerImpl).toHaveBeenCalledTimes(1);
    expect(out.backendUsed).toBe('mpfb2');
    expect(out.license).toBe(MPFB2_LICENSE_LABEL);
    expect(out.skeleton).toBe('mixamo');
    expect(out.boneCount).toBe(17);
    expect(out.morphCount).toBe(19);
    expect(out.byteLength).toBe(sampleGlb.byteLength);
    expect(out.attachedAssets).toEqual([{ slot: 'hair', file: 'short01.mhclo' }]);
  });

  it('throws MPFB2_BUILD_FAILED when the worker exits non-zero', async () => {
    await expect(
      buildMpfb2HumanoidGlb(DEFAULT_AVATAR_SPEC, {
        probeReadinessImpl: async () => ({
          ready: true,
          reason: null,
          detail: 'ready',
          blender: { ready: true, python: '/fake/rigging/bin/python', version: '5.2.3' },
        }),
        runWorkerImpl: async ({ jobFile }) => {
          const job = JSON.parse(await readFile(jobFile, 'utf8'));
          await writeFile(job.reportPath, JSON.stringify({ ok: false, error: 'Create human failed' }));
          return { code: 2, tail: 'Create human failed' };
        },
      }),
    ).rejects.toMatchObject({
      code: 'MPFB2_BUILD_FAILED',
      status: 502,
    });
  });

  it('falls back cleanly to procedural when mpfb2 is unavailable and allowFallback is true', async () => {
    const out = await buildHumanoidAvatarGlb(AVATAR_PRESETS[0].spec, {
      backend: 'mpfb2',
      allowFallback: true,
      probeReadinessImpl: async () => ({
        ready: false,
        reason: 'mpfb2-not-installed',
        detail: 'MPFB2 not installed',
        blender: { ready: true, python: '/fake/rigging/bin/python' },
      }),
    });

    expect(out.backendUsed).toBe('procedural');
    expect(out.fallbackFrom).toBe('mpfb2');
    expect(out.fallbackReason).toContain('MPFB2 not installed');
  });

  it('exposes mpfb2 in backend registry and aliases makehuman to mpfb2', () => {
    const backends = listAvatarBackends();
    expect(backends.some((b) => b.id === 'mpfb2')).toBe(true);
    expect(resolveAvatarBackendId('makehuman', DEFAULT_AVATAR_SPEC)).toBe('mpfb2');
  });
});
