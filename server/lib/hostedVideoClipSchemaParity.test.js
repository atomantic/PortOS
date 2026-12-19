// The hosted clip field schemas are generated from one table (#21620). The
// definitions below are the hand-written schemas they replaced, kept as the
// oracle: every generated field must parse each probe exactly as before.
import { describe, expect, it } from 'vitest';
import { z } from './schema/index.js';
import { generateBodySchema } from './video/videoGenValidation.js';
import { musicVideoVideoSettingsSchema } from './musicVideo/musicVideoValidation.js';
import { musicVideoSceneClipRenderSchema } from './musicVideo/routeValidation/scenes.js';
import { HIGGSFIELD_VIDEO_MODEL_IDS } from './higgsfieldVideoModels.js';
import { GOOGLE_VIDEO_MODEL_IDS } from './googleVideoModels.js';

const optionalNum = (min, max, label) => z.preprocess(
  (v) => v == null || v === '' ? undefined : Number(v),
  z.number().refine((n) => n >= min && n <= max, `${label} ${min}..${max}`).optional(),
);
const seconds = (label) => z.preprocess((v) => (v == null || v === '' ? undefined : Number(v)), optionalNum(1, 60, label));
const size = (inner) => z.preprocess((v) => (v === '' ? undefined : v), inner.optional());
const audio = () => z.preprocess((v) => (v === 'true' ? true : v === 'false' || v === '' ? undefined : v), z.boolean().optional());

const LEGACY_REQUEST = {
  falModelId: z.string().min(1).max(200).optional(),
  falDuration: seconds('falDuration'),
  falResolution: size(z.string().min(1).max(16)),
  falGenerateAudio: audio(),
  runwayModelId: z.string().min(1).max(64).optional(),
  runwaySeed: optionalNum(0, 4294967295, 'runwaySeed'),
  runwayDuration: seconds('runwayDuration'),
  runwayResolution: size(z.string().min(1).max(16)),
  higgsfieldModelId: z.enum(HIGGSFIELD_VIDEO_MODEL_IDS).optional(),
  higgsfieldDuration: seconds('higgsfieldDuration'),
  higgsfieldResolution: size(z.enum(['480p', '720p', '1080p'])),
  higgsfieldGenerateAudio: audio(),
  higgsfieldSeed: optionalNum(0, 2147483647, 'higgsfieldSeed'),
  googleModelId: z.enum(GOOGLE_VIDEO_MODEL_IDS).optional(),
  googleDuration: seconds('googleDuration'),
  googleResolution: size(z.enum(['720p', '1080p'])),
  googleGenerateAudio: audio(),
  googleSeed: optionalNum(0, 4294967295, 'googleSeed'),
};

const LEGACY_STORED = {
  falDuration: z.number().min(1).max(60).nullable().optional(),
  falModelId: z.string().min(1).max(200).nullable().optional(),
  falResolution: z.string().min(1).max(16).nullable().optional(),
  higgsfieldModelId: z.string().min(1).max(100).nullable().optional(),
  higgsfieldDuration: z.number().int().min(2).max(30).nullable().optional(),
  higgsfieldResolution: z.enum(['480p', '720p', '1080p']).nullable().optional(),
  googleModelId: z.string().min(1).max(100).nullable().optional(),
  googleDuration: z.number().int().min(1).max(60).nullable().optional(),
  googleResolution: z.enum(['720p', '1080p']).nullable().optional(),
  runwayModelId: z.string().min(1).max(64).nullable().optional(),
  runwayDuration: z.number().min(1).max(60).nullable().optional(),
  runwayResolution: z.string().min(1).max(16).nullable().optional(),
};

const LEGACY_TARGET_FIELDS = [
  'higgsfieldModelId', 'higgsfieldDuration', 'higgsfieldResolution', 'googleModelId', 'googleDuration', 'googleResolution',
];

// Per option kind: an empty string, a numeric string, the audio strings, null,
// undefined, in- and out-of-range numbers, and each kind's valid values.
const PROBES = [
  '', '5', '8', 'true', 'false', null, undefined, 0, 1, 1.5, 2, 5, 8, 30, 31, 60, 61, -1, 2147483648, 4294967296, true, false,
  '480p', '720p', '1080p', '768P', '4k', 'x'.repeat(17), 'x'.repeat(65), 'x'.repeat(101), 'x'.repeat(201),
  'gen4_turbo', HIGGSFIELD_VIDEO_MODEL_IDS[0], GOOGLE_VIDEO_MODEL_IDS[0], 'not-a-model',
];

const outcome = (result) => (result.success ? { ok: true, data: result.data } : { ok: false, messages: result.error.issues.map((i) => i.message) });

describe('generated hosted clip schemas parse exactly as the hand-written ones did', () => {
  it.each(Object.keys(LEGACY_REQUEST))('video-gen request %s', (field) => {
    for (const value of PROBES) {
      expect(outcome(generateBodySchema.shape[field].safeParse(value)), `${field} ← ${JSON.stringify(value)}`)
        .toEqual(outcome(LEGACY_REQUEST[field].safeParse(value)));
    }
  });

  it.each(Object.keys(LEGACY_STORED))('Music Video settings %s', (field) => {
    for (const value of PROBES) {
      expect(outcome(musicVideoVideoSettingsSchema.shape[field].safeParse(value)), `${field} ← ${JSON.stringify(value)}`)
        .toEqual(outcome(LEGACY_STORED[field].safeParse(value)));
    }
  });

  it.each(LEGACY_TARGET_FIELDS)('Music Video render target %s', (field) => {
    for (const value of PROBES) {
      const parsed = musicVideoSceneClipRenderSchema.safeParse({ target: { [field]: value } });
      const legacy = LEGACY_STORED[field].safeParse(value);
      expect(parsed.success, `${field} ← ${JSON.stringify(value)}`).toBe(legacy.success);
      if (legacy.success) expect(parsed.data.target[field]).toEqual(legacy.data);
    }
  });
});
