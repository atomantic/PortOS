import { describe, expect, it } from 'vitest';
import {
  HOSTED_CLIP_BACKENDS, HOSTED_CLIP_FIELDS, hostedClipBodyFields, hostedClipField, hostedClipFieldSchemas, hostedClipRequest, hostedClipSetFields,
} from './hostedVideoClipFields.js';
import { generateBodySchema } from './video/videoGenValidation.js';

describe('HOSTED_CLIP_FIELDS', () => {
  it('names exactly the clip fields the video request schema accepts', () => {
    const tabled = Object.values(HOSTED_CLIP_FIELDS).flatMap((row) => Object.values(row)).filter(Boolean);
    for (const field of tabled) expect(generateBodySchema.shape, field).toHaveProperty(field);
    // Every provider-named clip option the schema has is in the table (no hand-added field outside it).
    const clipShaped = Object.keys(generateBodySchema.shape)
      .filter((key) => /^(fal|runway|higgsfield|google|vivix|grok)(ModelId|Duration|Resolution|GenerateAudio|Seed)$/.test(key));
    expect(clipShaped.sort()).toEqual([...tabled].sort());
  });

  it('lists the catalog-backed providers', () => {
    expect(HOSTED_CLIP_BACKENDS).toEqual(['fal', 'runway', 'higgsfield', 'google', 'vivix']);
    expect(hostedClipField('grok', 'duration')).toBe('grokDuration');
    expect(hostedClipField('grok', 'modelId')).toBeNull();
    expect(hostedClipField('local', 'duration')).toBeNull();
    expect(hostedClipField('fal', 'toString')).toBeNull();
    expect(hostedClipField('constructor', 'modelId')).toBeNull();
    expect(hostedClipRequest('constructor', { modelId: 'x' })).toEqual({});
  });
});

describe('hostedClipRequest and hostedClipBodyFields', () => {
  it.each(HOSTED_CLIP_BACKENDS)('round-trips every option %s takes', (backend) => {
    const all = { modelId: 'm', duration: 6, resolution: '720p', generateAudio: true, seed: 7 };
    const options = Object.fromEntries(Object.entries(all).filter(([option]) => hostedClipField(backend, option)));
    const body = hostedClipBodyFields(backend, options);
    expect(Object.keys(body)).toEqual(Object.keys(options).map((option) => hostedClipField(backend, option)));
    expect(hostedClipRequest(backend, { ...body, prompt: 'x', backend })).toEqual(options);
  });

  it('omits unset options when reading and undefined ones when writing, but writes null clears', () => {
    expect(hostedClipRequest('google', { googleModelId: null, googleDuration: undefined, googleResolution: '', googleSeed: 0 }))
      .toEqual({ resolution: '', seed: 0 });
    expect(hostedClipRequest('fal', null)).toEqual({});
    expect(hostedClipRequest('local', { modelId: 'x' })).toEqual({});
    expect(hostedClipBodyFields('higgsfield', { modelId: 'm', duration: null, resolution: undefined }))
      .toEqual({ higgsfieldModelId: 'm', higgsfieldDuration: null });
  });

  it('refuses an option the provider does not take', () => {
    expect(() => hostedClipBodyFields('fal', { seed: 1 })).toThrow(/fal takes no "seed"/);
    expect(() => hostedClipBodyFields('runway', { generateAudio: true })).toThrow(/runway takes no "generateAudio"/);
    expect(() => hostedClipBodyFields('local', {})).toThrow(/not a hosted video provider/);
    expect(() => hostedClipBodyFields('__proto__', {})).toThrow(/not a hosted video provider/);
    expect(() => hostedClipBodyFields('fal', { toString: 'x' })).toThrow(/fal takes no "toString"/);
    expect(hostedClipBodyFields('fal', { seed: undefined })).toEqual({});
  });

  it('writes only the options that are set', () => {
    expect(hostedClipSetFields('higgsfield', { modelId: '', duration: '', resolution: null, generateAudio: false, seed: '' })).toEqual({});
    expect(hostedClipSetFields('runway', { modelId: 'gen4_turbo', duration: 0, seed: 0 })).toEqual({ runwayModelId: 'gen4_turbo', runwayDuration: 0, runwaySeed: 0 });
    expect(hostedClipSetFields('google', { generateAudio: 'yes', resolution: '1080p' })).toEqual({ googleGenerateAudio: true, googleResolution: '1080p' });
  });
});

describe('hostedClipFieldSchemas', () => {
  it('builds one schema per listed option under its provider field name', () => {
    const builders = { duration: (arg, field) => ({ arg, field }) };
    expect(hostedClipFieldSchemas(builders, { runway: { duration: { max: 9 } } }))
      .toEqual({ runwayDuration: { arg: { max: 9 }, field: 'runwayDuration' } });
    expect(() => hostedClipFieldSchemas(builders, { fal: { seed: {} } })).toThrow(/No fal "seed"/);
  });
});
