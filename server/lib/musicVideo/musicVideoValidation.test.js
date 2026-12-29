import { describe, it, expect } from 'vitest';
import { musicVideoConceptSchema, musicVideoSceneCreateSchema, musicVideoSceneUpdateSchema, musicVideoVisualSpecSchema } from './musicVideoValidation.js';
import { musicVideoPublishPrepareSchema, musicVideoPublishCopyPatchSchema } from './routeValidation/publish.js';
import { MUSIC_VIDEO_MAX_SUBJECTS } from './musicVideoLimits.js';

describe('musicVideoPublishPrepareSchema (DistroKid release answers)', () => {
  const parse = (body) => musicVideoPublishPrepareSchema.safeParse(body);

  it('accepts the release answers the publish panel sends', () => {
    expect(parse({ genre: 'Electronic', secondaryGenre: 'Pop', language: 'English', songwriterRole: 'both', newArtistProfile: false, preserveCaps: true, performerName: 'Alice Example', performerRole: 'Vocals', producerName: 'Alice Example', previewStartSec: 42 }).success).toBe(true);
  });

  it('refuses an unknown songwriter role, an out-of-range preview start, and unknown keys', () => {
    expect(parse({ songwriterRole: 'producer' }).success).toBe(false);
    expect(parse({ previewStartSec: -1 }).success).toBe(false);
    expect(parse({ previewStartSec: 3601 }).success).toBe(false);
    expect(parse({ stores: ['spotify'] }).success).toBe(false);
  });
});

describe('YouTube AI disclosure', () => {
  it.each(['studio', 'yes', 'no'])('accepts %s for drafts and saved projects', (youtubeAiDisclosure) => {
    const choice = { youtubeAiDisclosure };
    expect(musicVideoPublishPrepareSchema.parse(choice)).toEqual(choice);
    expect(musicVideoPublishCopyPatchSchema.parse({ postOptions: { youtube: choice, shorts: choice } })).toEqual({ postOptions: { youtube: choice, shorts: choice } });
  });

  it('does not accept ambiguous boolean or string values', () => {
    expect(musicVideoPublishPrepareSchema.safeParse({ youtubeAiDisclosure: true }).success).toBe(false);
    expect(musicVideoPublishCopyPatchSchema.safeParse({ postOptions: { youtube: { youtubeAiDisclosure: 'unknown' } } }).success).toBe(false);
  });
});

describe('source take (#15588)', () => {
  const sourceTake = { sceneId: 'mvs-source', offsetSec: 1.5 };

  it('accepts a source take on create and update, and clears it with null', () => {
    expect(musicVideoSceneCreateSchema.safeParse({ sourceTake }).data?.sourceTake).toEqual(sourceTake);
    expect(musicVideoSceneCreateSchema.safeParse({ sourceTake: { sceneId: 'mvs-source' } }).success).toBe(true);
    expect(musicVideoSceneUpdateSchema.safeParse({ sourceTake: null }).data).toEqual({ sourceTake: null });
  });

  it('refuses a blank scene, a negative offset, and extra keys', () => {
    expect(musicVideoSceneUpdateSchema.safeParse({ sourceTake: { sceneId: '' } }).success).toBe(false);
    expect(musicVideoSceneUpdateSchema.safeParse({ sourceTake: { sceneId: 'mvs-source', offsetSec: -1 } }).success).toBe(false);
    expect(musicVideoSceneUpdateSchema.safeParse({ sourceTake: { sceneId: 'mvs-source', clip: 'a' } }).success).toBe(false);
    expect(musicVideoSceneCreateSchema.safeParse({ sourceTake, extra: true }).success).toBe(false);
  });
});

describe('scene camera (#10589)', () => {
  it('accepts a catalog camera on create and update, and clears it with null', () => {
    const camera = { move: 'whip-pan', speed: 'snap', endFraming: 'medium', onBeat: true };
    expect(musicVideoSceneCreateSchema.safeParse({ label: 'Hook', camera }).data?.camera).toEqual(camera);
    expect(musicVideoSceneUpdateSchema.safeParse({ camera }).success).toBe(true);
    expect(musicVideoSceneUpdateSchema.safeParse({ camera: null }).data).toEqual({ camera: null });
    expect(musicVideoSceneUpdateSchema.safeParse({ camera: { move: 'locked-off', reason: 'the dancer fills the frame' } }).success).toBe(true);
  });

  it('refuses an unknown move, speed or framing and extra keys', () => {
    for (const camera of [{ move: 'teleport' }, { move: 'whip-pan', speed: 'warp' }, { move: 'whip-pan', endFraming: 'huge' }, { move: 'whip-pan', lens: '35mm' }, { speed: 'snap' }]) {
      expect(musicVideoSceneUpdateSchema.safeParse({ camera }).success).toBe(false);
    }
  });
});

describe('per-video limits above the old 24 cap (#16196)', () => {
  const subject = (i) => ({ id: `s${i}`, kind: i % 3 === 0 ? 'place' : 'character', name: `Subject ${i}` });
  const reference = (i) => ({ id: `r${i}`, imageId: `img-${i}.png`, role: 'mood' });

  it('accepts 60 subjects and 60 references, rejects past the sanity bound', () => {
    const subjects = Array.from({ length: 60 }, (_, i) => subject(i));
    expect(musicVideoConceptSchema.safeParse({ subjects }).success).toBe(true);
    expect(musicVideoConceptSchema.safeParse({ subjects: Array.from({ length: MUSIC_VIDEO_MAX_SUBJECTS + 1 }, (_, i) => subject(i)) }).success).toBe(false);
    expect(musicVideoVisualSpecSchema.safeParse({ references: Array.from({ length: 60 }, (_, i) => reference(i)) }).success).toBe(true);
  });
});

describe('scene lastFailure job fields (#24582)', () => {
  it('accepts the failed job id, mode and model and rejects over-long ones', () => {
    const failure = { lane: 'video', error: 'boom', at: '2026-10-05T00:00:00.000Z', jobId: 'job-1', mode: 'fal', model: 'example-model' };
    expect(musicVideoSceneUpdateSchema.safeParse({ lastFailure: failure }).data.lastFailure).toEqual(failure);
    expect(musicVideoSceneUpdateSchema.safeParse({ lastFailure: { ...failure, jobId: 'x'.repeat(129) } }).success).toBe(false);
  });
});

describe('scene lastFailure slot (#24607)', () => {
  const failure = { lane: 'image', error: 'boom', at: '2026-10-05T00:00:00.000Z' };

  it('accepts a failure with no slot (a start-frame failure) and an end-frame slot', () => {
    expect(musicVideoSceneUpdateSchema.safeParse({ lastFailure: failure }).success).toBe(true);
    expect(musicVideoSceneUpdateSchema.safeParse({ lastFailure: { ...failure, slot: 'end' } }).data.lastFailure).toEqual({ ...failure, slot: 'end' });
  });

  it('refuses an unknown slot', () => {
    expect(musicVideoSceneUpdateSchema.safeParse({ lastFailure: { ...failure, slot: 'middle' } }).success).toBe(false);
  });
});

describe('Substack Notes post format', () => {
  it.each(['video', 'link'])('accepts and saves %s separately from newsletter posts', (substackNotesFormat) => {
    const choice = { substackNotesFormat };
    expect(musicVideoPublishPrepareSchema.parse(choice)).toEqual(choice);
    expect(musicVideoPublishCopyPatchSchema.parse({ postOptions: { substackNotes: choice } })).toEqual({ postOptions: { substackNotes: choice } });
  });
  it('rejects invalid formats', () => {
    expect(musicVideoPublishPrepareSchema.safeParse({ substackNotesFormat: 'other' }).success).toBe(false);
    expect(musicVideoPublishCopyPatchSchema.safeParse({ postOptions: { substackNotes: { substackNotesFormat: 'other' } } }).success).toBe(false);
  });
});

describe('Substack post format', () => {
  it.each(['video', 'article'])('validates and persists %s', (substackFormat) => {
    const choice = { substackFormat };
    expect(musicVideoPublishPrepareSchema.parse(choice)).toEqual(choice);
    expect(musicVideoPublishCopyPatchSchema.parse({ postOptions: { substack: choice } })).toEqual({ postOptions: { substack: choice } });
  });
  it('rejects a malformed format at both boundaries', () => {
    expect(musicVideoPublishPrepareSchema.safeParse({ substackFormat: 'unknown' }).success).toBe(false);
    expect(musicVideoPublishCopyPatchSchema.safeParse({ postOptions: { substack: { substackFormat: 'unknown' } } }).success).toBe(false);
  });
});
