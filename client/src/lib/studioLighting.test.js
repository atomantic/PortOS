import { beforeEach, describe, expect, it } from 'vitest';
import {
  BACKDROP_DISTANCE, MAX_STUDIO_LIGHTS, STUDIO_PRESETS, getPreset, kelvinToHex, kelvinToRgb, lightPosition, lightTarget,
  normalizeSetup, parseSetup, presetSetup, sameLighting, serializeSetup, shadowSoftnessRadius, spotIntensity, spotShape,
} from './studioLighting.js';
import {
  STUDIO_SETUPS_STORAGE_KEY, deleteSavedSetup, modelKeyForSrc, readSavedSetups, saveStudioSetup, savedSetupsForModel,
} from './studioLightingStorage.js';

const close = (actual, expected, digits = 5) => expect(actual).toBeCloseTo(expected, digits);

describe('lightPosition', () => {
  it('puts azimuth 0 in front of the subject (+Z)', () => {
    const [x, y, z] = lightPosition({ azimuth: 0, elevation: 0, distance: 3 });
    close(x, 0); close(y, 0); close(z, 3);
  });

  it('swings positive azimuth toward the viewer\'s right (+X) and ±180 behind', () => {
    let [x, , z] = lightPosition({ azimuth: 90, elevation: 0, distance: 2 });
    close(x, 2); close(z, 0);
    [x, , z] = lightPosition({ azimuth: -90, elevation: 0, distance: 2 });
    close(x, -2); close(z, 0);
    [, , z] = lightPosition({ azimuth: 180, elevation: 0, distance: 2 });
    close(z, -2);
  });

  it('raises the light with elevation and puts +90 straight above', () => {
    const [x, y, z] = lightPosition({ azimuth: 40, elevation: 90, distance: 2 });
    close(x, 0); close(y, 2); close(z, 0);
    const [, low] = lightPosition({ azimuth: 0, elevation: -30, distance: 2 });
    close(low, -1);
  });

  it('scales distance by the subject radius and offsets by its centre', () => {
    const [x, y, z] = lightPosition({ azimuth: 0, elevation: 0, distance: 3 }, [1, 2, 3], 0.5);
    close(x, 1); close(y, 2); close(z, 4.5);
  });

  it('keeps the light the same distance from the centre at any angle', () => {
    for (const azimuth of [-170, -45, 0, 33, 120]) {
      for (const elevation of [-60, 0, 25, 80]) {
        const [x, y, z] = lightPosition({ azimuth, elevation, distance: 4 }, [0, 0, 0], 2);
        close(Math.hypot(x, y, z), 8, 4);
      }
    }
  });
});

describe('lightTarget', () => {
  it('aims subject lights at the centre', () => {
    expect(lightTarget({ aim: 'subject' }, [1, 1, 1], 2)).toEqual([1, 1, 1]);
  });

  it('aims backdrop lights straight back onto the backdrop wall, level with the light', () => {
    const light = { aim: 'backdrop', azimuth: 180, elevation: 20, distance: 4 };
    const [, lightY] = lightPosition(light, [0, 1, 0], 2);
    const target = lightTarget(light, [0, 1, 0], 2);
    expect(target[0]).toBe(0);
    close(target[1], lightY);
    close(target[2], -2 * BACKDROP_DISTANCE);
  });
});

describe('kelvinToRgb', () => {
  it('is warm below daylight and cool above it', () => {
    const candle = kelvinToRgb(1800);
    expect(candle.r).toBe(255);
    expect(candle.b).toBeLessThan(60);
    const tungsten = kelvinToRgb(3200);
    expect(tungsten.r).toBeGreaterThan(tungsten.b);
    const daylight = kelvinToRgb(6600);
    expect(Math.min(daylight.r, daylight.g, daylight.b)).toBeGreaterThan(230);
    const shade = kelvinToRgb(10000);
    expect(shade.b).toBe(255);
    expect(shade.r).toBeLessThan(shade.b);
  });

  it('gets less red-dominant as temperature rises', () => {
    const ratio = (k) => { const { r, b } = kelvinToRgb(k); return b / r; };
    const samples = [2000, 3000, 4000, 5000, 6500, 8000, 11000].map(ratio);
    for (let i = 1; i < samples.length; i += 1) expect(samples[i]).toBeGreaterThanOrEqual(samples[i - 1]);
  });

  it('clamps invalid input and formats hex', () => {
    expect(kelvinToRgb(Number.NaN)).toEqual(kelvinToRgb(6500));
    expect(kelvinToHex(5600)).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('softness and intensity', () => {
  it('widens the cone and the penumbra as softness rises', () => {
    const hard = spotShape(0);
    const soft = spotShape(1);
    expect(soft.angle).toBeGreaterThan(hard.angle);
    expect(soft.penumbra).toBeGreaterThan(hard.penumbra);
    expect(spotShape(0.5, 10).angle).toBeCloseTo((10 * Math.PI) / 180, 6);
  });

  it('blurs shadows more for softer lights', () => {
    expect(shadowSoftnessRadius(1)).toBeGreaterThan(shadowSoftnessRadius(0));
  });

  it('scales spot intensity with distance squared so model size does not change the look', () => {
    expect(spotIntensity(2, 4)).toBeCloseTo(spotIntensity(2, 2) * 4, 6);
    expect(spotIntensity(0, 4)).toBe(0);
  });
});

describe('presets', () => {
  it('includes the requested lighting setups', () => {
    const ids = STUDIO_PRESETS.map((preset) => preset.id);
    for (const id of ['studio', 'three-point', 'rembrandt', 'butterfly', 'split', 'loop', 'high-key', 'low-key', 'rim', 'silhouette', 'monochrome']) {
      expect(ids).toContain(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives every preset learn notes and valid lights', () => {
    for (const preset of STUDIO_PRESETS) {
      expect(preset.learn.summary).toBeTruthy();
      expect(preset.learn.watch).toBeTruthy();
      expect(preset.learn.use).toBeTruthy();
      expect(preset.setup.lights.length).toBeLessThanOrEqual(MAX_STUDIO_LIGHTS);
      expect(preset.setup.presetId).toBe(preset.id);
    }
    expect(getPreset('monochrome').setup.monochrome).toBe(true);
  });

  it('returns independent copies', () => {
    const a = presetSetup('three-point');
    a.lights[0].intensity = 0;
    expect(presetSetup('three-point').lights[0].intensity).not.toBe(0);
  });
});

describe('serialization', () => {
  it('round-trips a setup', () => {
    const setup = presetSetup('neon');
    expect(parseSetup(serializeSetup(setup))).toEqual(setup);
  });

  it('rejects junk and clamps out-of-range values', () => {
    expect(parseSetup('not json')).toBeNull();
    expect(parseSetup('[]')).toBeNull();
    expect(parseSetup({ nope: true })).toBeNull();
    const setup = normalizeSetup({
      exposure: 99,
      background: 'red',
      lights: [{ intensity: 50, kelvin: 100, azimuth: 720, elevation: -200, softness: 4, gel: 'blue', role: 'weird' }],
    });
    expect(setup.exposure).toBe(3);
    expect(setup.background).toBe('#1a1a1e');
    expect(setup.lights[0]).toMatchObject({ intensity: 10, kelvin: 1500, azimuth: 180, elevation: -90, softness: 1, gel: null, role: 'accent' });
  });

  it('caps the number of lights and makes ids unique', () => {
    const lights = Array.from({ length: 9 }, () => ({ id: 'same' }));
    const setup = normalizeSetup({ lights });
    expect(setup.lights).toHaveLength(MAX_STUDIO_LIGHTS);
    expect(new Set(setup.lights.map((light) => light.id)).size).toBe(MAX_STUDIO_LIGHTS);
  });

  it('compares lighting regardless of the preset it started from', () => {
    const a = presetSetup('loop');
    const b = { ...presetSetup('loop'), presetId: null };
    expect(sameLighting(a, b)).toBe(true);
    b.lights[0].azimuth = 10;
    expect(sameLighting(a, b)).toBe(false);
  });
});

describe('saved setups', () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
  });

  it('saves per model and globally, and lists them for a model', () => {
    saveStudioSetup({ name: 'Hero rim', setup: presetSetup('rim'), modelSrc: '/data/models3d/hero.glb' });
    saveStudioSetup({ name: 'House style', setup: presetSetup('three-point') });
    saveStudioSetup({ name: 'Other model', setup: presetSetup('split'), modelSrc: '/data/models3d/other.glb' });
    const forHero = savedSetupsForModel(readSavedSetups(), '/data/models3d/hero.glb?v=2');
    expect(forHero.model.map((entry) => entry.name)).toEqual(['Hero rim']);
    expect(forHero.global.map((entry) => entry.name)).toEqual(['House style']);
    expect(forHero.model[0].setup).toEqual(presetSetup('rim'));
  });

  it('replaces a setup saved again under the same name and scope', () => {
    saveStudioSetup({ name: 'Look', setup: presetSetup('rim') });
    saveStudioSetup({ name: 'look', setup: presetSetup('split') });
    const all = readSavedSetups();
    expect(all).toHaveLength(1);
    expect(all[0].setup.presetId).toBe('split');
  });

  it('deletes and survives corrupt storage', () => {
    const [saved] = saveStudioSetup({ name: 'Look', setup: presetSetup('rim') });
    expect(deleteSavedSetup(saved.id)).toEqual([]);
    globalThis.localStorage.setItem(STUDIO_SETUPS_STORAGE_KEY, '{bad');
    expect(readSavedSetups()).toEqual([]);
  });

  it('keys models by path without query or hash', () => {
    expect(modelKeyForSrc('/data/a.glb?x=1#y')).toBe('/data/a.glb');
  });
});
