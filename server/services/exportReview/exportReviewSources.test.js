import { describe, expect, it, vi } from 'vitest';

vi.mock('../videoGen/history.js', () => ({
  loadHistory: async () => [{ id: 'hist-a', filename: 'take-a.mp4' }],
}));
vi.mock('../musicVideo/projects/projects.js', () => ({
  getProject: async (id) => (id !== 'mv-1' ? null : {
    id: 'mv-1', name: 'Example song',
    scenes: [
      {
        sceneId: 'shot-1', startSec: 10, endSec: 14, videoHistoryId: 'hist-a',
        // The clip was generated against a performance edit starting 1.5 s into its take.
        performanceInstructions: [], direction: { actionContract: { version: 1, purpose: 'A handoff', actions: [{ startSec: 1, endSec: 2, subject: 'Ada', description: 'passes the key' }], reactions: [{ startSec: 2.5, endSec: 3, subject: 'Ben', description: 'smiles' }] } },
      },
      { sceneId: 'card-1', startSec: 14, endSec: 16, direction: { actionContract: { version: 1, purpose: 'Title', actions: [{ startSec: 0.5, endSec: 1, subject: 'Title', description: 'fades in' }] } } },
    ],
    voiceOverLines: [{ id: 'vo-1', text: 'Remember the door.', voice: 'catalog:v1', startSec: 20, gainDb: 0, duck: true }],
  }),
}));
vi.mock('../videoTimeline/local.js', () => ({
  getProject: async (id) => ({ id, name: 'Example cut', source: { kind: 'film', workId: 'work-1', chapterId: null } }),
}));
vi.mock('../writersRoom/local.js', () => ({
  getWorkWithBody: async () => ({
    body: '[[SHOT A1 4s | Keeper runs]]\n[[TAKE take-a.mp4 | Video Gen clip]]\nFootsteps.',
    manifest: { activeDraftVersionId: 'd1', drafts: [{ id: 'd1', finishing: { shots: { A1: { clipStartSec: 1, speedFps: 24 } } } }] },
  }),
}));
vi.mock('../../lib/musicVideo/musicVideoShotTiming.js', () => ({
  selectedPerformanceInstruction: (scene) => (scene.sceneId === 'shot-1' ? { edit: { inSec: 1.5, outSec: 6 } } : null),
}));

const { exportReviewSource } = await import('./exportReviewSources.js');

describe('exportReviewSource (Music Video)', () => {
  it('anchors action contract events on the take and voice-over on the song clock', async () => {
    const { subject, intents } = await exportReviewSource({ musicVideoProjectId: 'mv-1', exportEditMap: { leadSec: 2 } });
    expect(subject).toEqual({ kind: 'musicVideo', projectId: 'mv-1', label: 'Example song' });
    expect(intents.map((intent) => [intent.id, intent.source ?? intent.output])).toEqual([
      ['action:shot-1:action-0', { takeFile: 'take-a.mp4', startSec: 2.5, endSec: 3.5 }],
      ['action:shot-1:reaction-0', { takeFile: 'take-a.mp4', startSec: 4, endSec: 4.5 }],
      // A shot with no clip plays on the song clock, after the 2 s cold open.
      ['action:card-1:action-0', { startSec: 16.5, endSec: 17 }],
      ['cue:voice-over:vo-1', { startSec: 22, endSec: 23.2 }],
    ]);
    expect(intents[0].links).toEqual({ shot: '/music-video/mv-1/scene/shot-1', take: '/media/history?preview=video%3Ahist-a', edit: '/music-video/mv-1' });
  });

  it('spans the source seconds a sped-up Film shot plays', async () => {
    const { intents } = await exportReviewSource({ timelineProjectId: 'tl-1' });
    // 4 s of shot at 2x, from Start clip at 1 s.
    expect(intents[0].source).toEqual({ takeFile: 'take-a.mp4', startSec: 1, endSec: 9 });
  });

  it('refuses an export that is neither a timeline nor a Music Video final', async () => {
    await expect(exportReviewSource({ id: 'x' })).rejects.toMatchObject({ status: 422, code: 'EXPORT_REVIEW_UNSUPPORTED' });
  });
});
