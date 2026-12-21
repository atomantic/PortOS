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

describe('inspectOtioPlan ending and omitted extras (#24987)', () => {
  const base = project('concat');

  it('names the ending as a gap with a marker and lists the title card and ending as omitted', async () => {
    const withExtras = { ...base, creditsOutro: { enabled: true, durationSec: 20, title: 'Example Song' }, titleCard: { enabled: true, title: 'Example Song' } };
    const { report, markers } = await inspectOtioPlan(withExtras);
    const ending = report.segments.find(segment => segment.label.startsWith('Ending'));
    expect(ending).toMatchObject({ label: 'Ending: credits, 20 s', mode: 'gap', reasons: ['ending'] });
    expect(markers.some(marker => marker.label === ending.label)).toBe(true);
    expect(report.omitted.join(' | ')).toContain('Title card');
    expect(report.omitted.join(' | ')).toContain('Ending');
    expect(report.omitted.join(' | ')).not.toContain('Frame hold');
  });

  it('adds the frame hold on the stepped medium', async () => {
    const { report } = await inspectOtioPlan({ ...base, productionMedium: 'stepped' });
    expect(report.omitted).toContain('Frame hold');
  });

  it('leaves a project without them unchanged', async () => {
    const { report } = await inspectOtioPlan(base);
    expect(report.segments.some(segment => segment.label.startsWith('Ending'))).toBe(false);
    expect(report.omitted).toHaveLength(1);
  });
});
