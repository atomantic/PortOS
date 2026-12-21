import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/ffmpeg.js', () => ({
  findFfmpeg: async () => '/usr/bin/ffmpeg',
  findFfprobe: async () => '/usr/bin/ffprobe',
  hasAudioStream: async () => false,
  probeVideoDuration: async () => 0,
  probeVideoGeometry: async () => null,
  safeUnder: () => null,
}));
vi.mock('./masterAudioPath.js', () => ({ resolveMasterAudioPath: async () => null }));
vi.mock('./render/renderPlan.js', () => ({
  planMusicVideoRoughCut: async () => ({
    clips: [{ layer: 'gap', sceneId: 's1', inSec: 0, outSec: 4 }],
    coldOpen: null, aspect: '16:9', problems: [],
  }),
}));

const { inspectOtioPlan } = await import('./otioPlan.js');

const project = mode => ({ scenes: [{ sceneId: 's1', order: 0 }], composition: { mode } });

describe('inspectOtioPlan footage gate', () => {
  it.each(['blender', 'code', 'eidoverse'])('blocks a %s project with no packageable footage', async mode => {
    const { report } = await inspectOtioPlan(project(mode));
    expect(report.blocking.some(message => message.includes('footage and still board cuts'))).toBe(true);
  });

  it('points Blender films at the Cut tab', async () => {
    const { report } = await inspectOtioPlan(project('blender'));
    expect(report.blocking.join(' ')).toContain('Blender film');
  });

  it('does not add the footage block for a concat project', async () => {
    const { report } = await inspectOtioPlan(project('concat'));
    expect(report.blocking.some(message => message.includes('footage and still board cuts'))).toBe(false);
  });
});
