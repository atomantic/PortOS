import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

// CRUD round-trip for the layered timeline: a v1 project loads as lanes, both
// PATCH shapes converge on `segments`, and the derived `clips` mirror is
// rebuilt on every write.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-crud-' });

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makeProxy(actual);
});

vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
const { getSettings } = await import('../settings.js');

const { createProject, getProject, listProjects, listProjectSummaries, updateProject, deleteProject } = await import('./local.js');

const PROJECTS_FILE = join(tempRoot, 'video-projects.json');
const CLIP_A = '11111111-1111-4111-8111-111111111111';
const CLIP_B = '22222222-2222-4222-8222-222222222222';

const seed = (projects) => {
  mkdirSync(tempRoot, { recursive: true });
  writeFileSync(PROJECTS_FILE, JSON.stringify(projects, null, 2));
};
const onDisk = () => JSON.parse(readFileSync(PROJECTS_FILE, 'utf8'));

beforeEach(() => { seed([]); getSettings.mockResolvedValue({}); });
afterAll(() => cleanup());

describe('createProject', () => {
  it('uses the configured track count for new cuts and additions without blocking edits after a reduction', async () => {
    const tracks = Array.from({ length: 25 }, (_, startSec) => ({ assetKind: 'music', assetFile: 'line.wav', startSec, durationSec: 1 }));
    const project = await createProject('Example cut', { audio: { tracks } });
    getSettings.mockResolvedValue({ videoAudioTrackLimit: 20 });
    await expect(createProject('Extra cut', { audio: { tracks } })).rejects.toMatchObject({ code: 'AUDIO_TRACK_LIMIT' });
    await expect(updateProject(project.id, { audio: { tracks: [...tracks, tracks[0]] } })).rejects.toMatchObject({ code: 'AUDIO_TRACK_LIMIT' });
    const edited = await updateProject(project.id, { audio: { tracks, clipVolume: 0.7 } });
    expect(edited.audio.tracks).toHaveLength(25);
    expect(edited.audio.clipVolume).toBe(0.7);
  });

  it('starts a new project at the current schema version with three empty lanes', async () => {
    const project = await createProject('Example Project');
    expect(project).toMatchObject({
      name: 'Example Project',
      schemaVersion: 2,
      segments: [],
      overlays: [],
      audio: { clipVolume: 1, tracks: [] },
      clips: [],
    });
  });
});

describe('loading a v1 project', () => {
  it('presents a legacy clips-only project as lanes without needing the migration to have run', async () => {
    seed([{ id: 'p1', name: 'Legacy', updatedAt: 'u1', clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }] }]);

    const project = await getProject('p1');

    expect(project.schemaVersion).toBe(2);
    expect(project.segments).toEqual([
      { type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, volume: 1 },
    ]);
    expect(project.overlays).toEqual([]);
    // Read-only: the file itself is untouched until something writes.
    expect(onDisk()[0].segments).toBeUndefined();
  });

  it('rejects a corrupt non-array root without changing its bytes', async () => {
    const bytes = JSON.stringify({ projects: [] });
    writeFileSync(PROJECTS_FILE, bytes);

    await expect(listProjects()).rejects.toMatchObject({ code: 'UNREADABLE_STORE', status: 500 });
    expect(readFileSync(PROJECTS_FILE, 'utf8')).toBe(bytes);
  });
});

describe('updateProject — lane writes', () => {
  it('accepts the v1 clips payload and upgrades it into the video lane', async () => {
    seed([{ id: 'p1', name: 'Legacy', updatedAt: 'u1', clips: [] }]);

    const updated = await updateProject('p1', { clips: [{ clipId: CLIP_A, inSec: 0, outSec: 2 }] });

    expect(updated.segments).toEqual([
      { type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 2, fadeInSec: 0, fadeOutSec: 0, volume: 1, placementId: expect.any(String) },
    ]);
    expect(onDisk()[0].schemaVersion).toBe(2);
  });

  it('lets segments win when a client sends both shapes', async () => {
    seed([{ id: 'p1', updatedAt: 'u1', clips: [] }]);

    const updated = await updateProject('p1', {
      clips: [{ clipId: CLIP_A, inSec: 0, outSec: 2 }],
      segments: [{ type: 'clip', clipId: CLIP_B, inSec: 0, outSec: 3 }],
    });

    expect(updated.segments).toHaveLength(1);
    expect(updated.segments[0].clipId).toBe(CLIP_B);
  });

  it('rebuilds the clips mirror from the written lane on every save', async () => {
    seed([{ id: 'p1', updatedAt: 'u1', clips: [{ clipId: CLIP_A, inSec: 0, outSec: 9 }] }]);

    const updated = await updateProject('p1', {
      segments: [
        { type: 'clip', clipId: CLIP_B, inSec: 1, outSec: 3 },
        { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 2 },
      ],
    });

    // The stale mirror entry is gone; the still contributes nothing to it.
    expect(updated.clips).toEqual([{ clipId: CLIP_B, inSec: 1, outSec: 3 }]);
    expect(onDisk()[0].clips).toEqual([{ clipId: CLIP_B, inSec: 1, outSec: 3 }]);
  });

  it('persists overlays and the audio mix', async () => {
    seed([{ id: 'p1', updatedAt: 'u1', clips: [] }]);

    const updated = await updateProject('p1', {
      segments: [{ type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 5 }],
      overlays: [{ assetKind: 'images', assetFile: 'logo.png', startSec: 1, durationSec: 2, opacity: 0.5 }],
      audio: { clipVolume: 0.3, tracks: [{ assetKind: 'music', assetFile: 'bed.mp3', startSec: 0, durationSec: 4, volume: 0.7 }] },
    });

    expect(updated.overlays[0]).toMatchObject({ type: 'image', assetFile: 'logo.png', opacity: 0.5 });
    expect(updated.audio).toMatchObject({ clipVolume: 0.3 });
    expect(updated.audio.tracks[0]).toMatchObject({ assetFile: 'bed.mp3', volume: 0.7 });
  });

  it('clears a lane when the client sends it empty', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [],
      segments: [], overlays: [{ assetKind: 'images', assetFile: 'logo.png', startSec: 0, durationSec: 1 }],
      audio: { clipVolume: 1, tracks: [] },
    }]);

    expect((await updateProject('p1', { overlays: [] })).overlays).toEqual([]);
  });

  it('leaves an unmentioned lane alone', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [],
      segments: [], overlays: [{ assetKind: 'images', assetFile: 'logo.png', startSec: 0, durationSec: 1 }],
      audio: { clipVolume: 0.4, tracks: [] },
    }]);

    const updated = await updateProject('p1', { name: 'Renamed' });

    expect(updated.name).toBe('Renamed');
    expect(updated.overlays).toHaveLength(1);
    expect(updated.audio.clipVolume).toBe(0.4);
  });

  it('announces a Film cut rename so the Cuts list updates live, but not a lane-only write', async () => {
    const source = { kind: 'film', workId: 'work-1', draftId: 'wr-draft-1', contentHash: 'a'.repeat(64), chapterId: null };
    seed([{ id: 'p1', name: 'Cut', updatedAt: 'u1', schemaVersion: 2, segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [], source }]);
    const seen = [];
    const listener = (event) => seen.push(event);
    writersRoomEvents.on('film-cuts', listener);
    try {
      await updateProject('p1', { overlays: [] });
      expect(seen).toEqual([]);
      await updateProject('p1', { name: 'Renamed cut' });
      expect(seen).toEqual([{ workId: 'work-1' }]);
    } finally {
      writersRoomEvents.off('film-cuts', listener);
    }
  });

  it('announces each save with its new revision, and nothing for a refused one', async () => {
    seed([{ id: 'p1', name: 'Cut', updatedAt: 'u1', schemaVersion: 2, segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [] }]);
    const seen = [];
    const listener = (event) => seen.push(event);
    modelLifecycleEvents.on('video-timeline:changed', listener);
    try {
      const { updatedAt } = await updateProject('p1', { overlays: [] }, 'u1');
      await expect(updateProject('p1', { overlays: [] }, 'u1')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(seen).toEqual([{ id: 'p1', updatedAt }]);
    } finally {
      modelLifecycleEvents.off('video-timeline:changed', listener);
    }
  });

  it('rejects an invalid lane without writing anything', async () => {
    seed([{ id: 'p1', updatedAt: 'u1', schemaVersion: 2, segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [] }]);

    await expect(updateProject('p1', {
      overlays: [{ assetKind: 'images', assetFile: '../../etc/passwd', startSec: 0, durationSec: 1 }],
    })).rejects.toThrow(/plain filename/);

    expect(onDisk()[0].updatedAt).toBe('u1');
  });

  it('still refuses a stale expectedUpdatedAt across the new lanes', async () => {
    seed([{ id: 'p1', updatedAt: 'u2', schemaVersion: 2, segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [] }]);

    await expect(updateProject('p1', { overlays: [] }, 'u1')).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('deleteProject', () => {
  it('removes the project and 404s on a second attempt', async () => {
    seed([{ id: 'p1', updatedAt: 'u1', clips: [] }]);
    expect(await deleteProject('p1')).toEqual({ ok: true });
    await expect(deleteProject('p1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('updateProject — the v1 clips payload cannot silently destroy the new lanes', () => {
  it('refuses a clips-only save against a project holding stills', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [{ clipId: CLIP_A, inSec: 0, outSec: 2 }],
      segments: [
        { type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 2 },
        { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 3 },
      ],
      overlays: [], audio: { clipVolume: 1, tracks: [] },
    }]);

    // A rolled-back v1 editor reads only the `clips` mirror, so writing it back
    // would drop the still it never saw.
    await expect(updateProject('p1', { clips: [{ clipId: CLIP_A, inSec: 0, outSec: 2 }] }))
      .rejects.toMatchObject({ code: 'SCHEMA_TOO_NEW' });

    expect(onDisk()[0].segments).toHaveLength(2);
    expect(onDisk()[0].updatedAt).toBe('u1');
  });

  it('still accepts a clips-only save when the lane is all clips — nothing can be lost', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [{ clipId: CLIP_A, inSec: 0, outSec: 2 }],
      segments: [{ type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 2 }],
      overlays: [], audio: { clipVolume: 1, tracks: [] },
    }]);

    const updated = await updateProject('p1', { clips: [{ clipId: CLIP_B, inSec: 0, outSec: 5 }] });
    expect(updated.segments[0].clipId).toBe(CLIP_B);
  });

  it('lets a v2 client edit the same project through the segments lane', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [],
      segments: [{ type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 3 }],
      overlays: [], audio: { clipVolume: 1, tracks: [] },
    }]);

    const updated = await updateProject('p1', {
      segments: [{ type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 4 }],
    });
    expect(updated.segments[0].durationSec).toBe(4);
  });
});

describe('updateProject — a legacy save cannot silently reset clip effects', () => {
  it('refuses a clips-only save against a lane carrying fades', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }],
      segments: [{ type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4, fadeInSec: 1, fadeOutSec: 0, volume: 1 }],
      overlays: [], audio: { clipVolume: 1, tracks: [] },
    }]);

    // The v1 payload has no fade field, so rebuilding from it would reset the
    // fade to zero without telling anyone.
    await expect(updateProject('p1', { clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }] }))
      .rejects.toMatchObject({ code: 'SCHEMA_TOO_NEW' });
  });

  it('refuses a clips-only save against a lane carrying a non-default volume', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }],
      segments: [{ type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, volume: 0.4 }],
      overlays: [], audio: { clipVolume: 1, tracks: [] },
    }]);

    await expect(updateProject('p1', { clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }] }))
      .rejects.toMatchObject({ code: 'SCHEMA_TOO_NEW' });
  });

  it('accepts it when every clip is at its neutral defaults — nothing can be lost', async () => {
    seed([{
      id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }],
      segments: [{ type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, volume: 1 }],
      overlays: [], audio: { clipVolume: 1, tracks: [] },
    }]);

    const updated = await updateProject('p1', { clips: [{ clipId: CLIP_B, inSec: 1, outSec: 6 }] });
    expect(updated.segments[0]).toMatchObject({ clipId: CLIP_B, inSec: 1, outSec: 6 });
  });
});

describe('updateProject — a clips-only save cannot drop any optional clip field', () => {
  const plain = { clipId: CLIP_A, inSec: 0, outSec: 4 };
  const resave = () => updateProject('p1', { clips: [plain] });
  const seedLane = (extra) => seed([{
    id: 'p1', updatedAt: 'u1', schemaVersion: 2, clips: [plain],
    segments: [{ type: 'clip', ...plain, ...extra }], overlays: [], audio: { clipVolume: 1, tracks: [] },
  }]);

  it.each(Object.entries({
    holdSec: 1,
    speedFps: 12,
    reverse: true,
    fadeInSec: 1,
    fadeOutSec: 1,
    volume: 0.5,
    filmLook: { version: 2, preset: 'custom', vignette: 0.5 },
    textEffect: { text: 'Chapter One' },
    mirror: true,
    cutEffect: { style: 'dissolve' },
    transitionIn: 'vhs-glitch',
    transitionOut: 'vhs-tracking',
    wipeIn: { style: 'sync-roll' },
    wipeOut: { style: 'iris', color: '#123456' },
    glitches: [{ atSec: 1, style: 'shutter' }],
  }))('refuses it for a clip carrying %s, changing nothing', async (field, value) => {
    seedLane({ [field]: value });
    // The field must survive loading, or the refusal would prove nothing about it.
    expect((await getProject('p1')).segments[0]).toHaveProperty(field);
    const before = onDisk();

    await expect(resave()).rejects.toMatchObject({ status: 409, code: 'SCHEMA_TOO_NEW' });

    expect(onDisk()).toEqual(before);
  });

  it('accepts it for a plain clip', async () => {
    seedLane({});
    await expect(resave()).resolves.toMatchObject({ segments: [plain] });
  });
});

describe('listProjectSummaries', () => {
  it('projects clip, stills-only, still-first, legacy clips-only, and empty/malformed projects without lane payloads', async () => {
    seed([
      {
        id: 'clip-proj',
        name: 'Clip Project',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        schemaVersion: 2,
        segments: [
          { type: 'clip', clipId: CLIP_A, inSec: 1, outSec: 5, holdSec: 0.5, speedFps: 24, volume: 0.8 },
          { type: 'clip', clipId: CLIP_B, inSec: 0, outSec: 3 },
        ],
        overlays: [{ assetKind: 'images', assetFile: 'logo.png', startSec: 0, durationSec: 2 }],
        audio: { clipVolume: 0.7, tracks: [{ assetKind: 'music', assetFile: 'bed.mp3', startSec: 0, durationSec: 5 }] },
        clips: [{ clipId: CLIP_A, inSec: 1, outSec: 5 }, { clipId: CLIP_B, inSec: 0, outSec: 3 }],
      },
      {
        id: 'stills-only',
        name: 'Stills Only',
        createdAt: '2026-01-03T00:00:00Z',
        updatedAt: '2026-01-04T00:00:00Z',
        schemaVersion: 2,
        segments: [
          { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 4 },
        ],
        overlays: [],
        audio: { clipVolume: 1, tracks: [] },
        clips: [],
      },
      {
        id: 'still-first',
        name: 'Still First',
        createdAt: '2026-01-05T00:00:00Z',
        updatedAt: '2026-01-06T00:00:00Z',
        schemaVersion: 2,
        segments: [
          { type: 'still', assetKind: 'images', assetFile: 'cover.png', durationSec: 2 },
          { type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4 },
        ],
        clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }],
      },
      {
        id: 'legacy-v1',
        name: 'Legacy V1',
        updatedAt: '2026-01-07T00:00:00Z',
        clips: [{ clipId: CLIP_B, inSec: 1, outSec: 4 }],
      },
      {
        id: 'empty-malformed',
        name: 'Malformed',
        updatedAt: '2026-01-08T00:00:00Z',
        segments: [
          null,
          42,
          { type: 'unknown' },
          { type: 'clip', clipId: CLIP_A, inSec: 5, outSec: 2 },
          { type: 'still', assetKind: 'images', assetFile: 'bad.png', durationSec: -1 },
        ],
      },
      {
        id: 'non-array',
        name: 'Non-Array Lanes',
        updatedAt: '2026-01-09T00:00:00Z',
        segments: 'corrupt',
        clips: 'corrupt',
      },
    ]);

    const summaries = await listProjectSummaries();
    expect(summaries).toEqual([
      {
        id: 'clip-proj',
        name: 'Clip Project',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        blockCount: 2,
        // 4s / (48/24 = 2x) + 0.5s hold + 3s = 5.5s
        totalSec: 5.5,
        firstClipId: CLIP_A,
        firstStill: null,
      },
      {
        id: 'stills-only',
        name: 'Stills Only',
        createdAt: '2026-01-03T00:00:00Z',
        updatedAt: '2026-01-04T00:00:00Z',
        blockCount: 1,
        totalSec: 4,
        firstClipId: null,
        firstStill: { assetKind: 'images', assetFile: 'plate.png' },
      },
      {
        id: 'still-first',
        name: 'Still First',
        createdAt: '2026-01-05T00:00:00Z',
        updatedAt: '2026-01-06T00:00:00Z',
        blockCount: 2,
        totalSec: 6,
        firstClipId: null,
        firstStill: { assetKind: 'images', assetFile: 'cover.png' },
      },
      {
        id: 'legacy-v1',
        name: 'Legacy V1',
        updatedAt: '2026-01-07T00:00:00Z',
        blockCount: 1,
        totalSec: 3,
        firstClipId: CLIP_B,
        firstStill: null,
      },
      {
        id: 'empty-malformed',
        name: 'Malformed',
        updatedAt: '2026-01-08T00:00:00Z',
        blockCount: 0,
        totalSec: 0,
        firstClipId: null,
        firstStill: null,
      },
      {
        id: 'non-array',
        name: 'Non-Array Lanes',
        updatedAt: '2026-01-09T00:00:00Z',
        blockCount: 0,
        totalSec: 0,
        firstClipId: null,
        firstStill: null,
      },
    ]);

    for (const row of summaries) {
      expect(row).not.toHaveProperty('segments');
      expect(row).not.toHaveProperty('overlays');
      expect(row).not.toHaveProperty('audio');
      expect(row).not.toHaveProperty('clips');
    }
  });

  it('reconciles a diverged rollback-v1 clips mirror on clip-only lanes identically to listProjects', async () => {
    seed([
      {
        id: 'rollback-v1',
        name: 'Rollback V1 Edit',
        updatedAt: '2026-01-10T00:00:00Z',
        schemaVersion: 2,
        segments: [{ type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, volume: 1 }],
        overlays: [],
        audio: { clipVolume: 1, tracks: [] },
        clips: [
          { clipId: CLIP_B, inSec: 0, outSec: 9 },
          { clipId: CLIP_A, inSec: 1, outSec: 3 },
        ],
      },
      {
        id: 'rollback-v1-timing',
        name: 'Rollback V1 Preserves Timing',
        updatedAt: '2026-01-11T00:00:00Z',
        schemaVersion: 2,
        segments: [{ type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4, holdSec: 1, speedFps: 24 }],
        clips: [{ clipId: CLIP_A, inSec: 0, outSec: 2 }],
      },
    ]);

    const [full, summaries] = await Promise.all([listProjects(), listProjectSummaries()]);
    expect(full[0].segments.map((s) => [s.clipId, s.inSec, s.outSec])).toEqual([
      [CLIP_B, 0, 9],
      [CLIP_A, 1, 3],
    ]);
    expect(summaries).toEqual([
      {
        id: 'rollback-v1',
        name: 'Rollback V1 Edit',
        updatedAt: '2026-01-10T00:00:00Z',
        blockCount: 2,
        totalSec: 11,
        firstClipId: CLIP_B,
        firstStill: null,
      },
      {
        id: 'rollback-v1-timing',
        name: 'Rollback V1 Preserves Timing',
        updatedAt: '2026-01-11T00:00:00Z',
        blockCount: 1,
        // 2s / (48/24 = 2x) + 1s hold = 2s
        totalSec: 2,
        firstClipId: CLIP_A,
        firstStill: null,
      },
    ]);
  });

  it('preserves both firstClipId and fallback firstStill when a clip precedes a still', async () => {
    seed([
      {
        id: 'clip-then-still',
        name: 'Clip Then Still',
        updatedAt: '2026-01-12T00:00:00Z',
        schemaVersion: 2,
        segments: [
          { type: 'clip', clipId: CLIP_A, inSec: 0, outSec: 4 },
          { type: 'still', assetKind: 'images', assetFile: 'cover.jpg', durationSec: 3 },
          { type: 'still', assetKind: 'images', assetFile: 'later.jpg', durationSec: 2 },
        ],
        clips: [{ clipId: CLIP_A, inSec: 0, outSec: 4 }],
      },
    ]);

    const [summary] = await listProjectSummaries();
    expect(summary).toEqual({
      id: 'clip-then-still',
      name: 'Clip Then Still',
      updatedAt: '2026-01-12T00:00:00Z',
      blockCount: 3,
      totalSec: 9,
      firstClipId: CLIP_A,
      firstStill: { assetKind: 'images', assetFile: 'cover.jpg' },
    });
  });
});
