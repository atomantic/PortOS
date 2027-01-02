import { describe, expect, it } from 'vitest';
import { filmTakeItems } from './filmTakeItems.js';

describe('filmTakeItems', () => {
  it('marks a local file, the take in the cut and a take just rendered', () => {
    const local = { name: 'local.mp4', file: {}, video: true };
    const current = { name: 'Current', src: '/a.mp4', filename: 'a.mp4', video: true };
    const rendered = { name: 'New', src: '/b.mp4', filename: 'b.mp4', video: true };
    const args = {
      choices: [local, current, rendered], activeTake: current, previewing: local,
      frameRoles: { start: null, end: null }, posterFile: '', takeModels: new Map([['b.mp4', 'Model']]),
      inlineRender: { clipJobs: { recentCompleted: { shotId: 's1', filename: 'b.mp4' } } }, shotId: 's1',
    };

    const items = filmTakeItems({ ...args, durationOf: (src) => (src === '/a.mp4' ? 3 : undefined) });

    expect(items[0]).toMatchObject({ local: true, previewing: true, active: false, newlyRendered: false, durationSec: null });
    expect(items[1]).toMatchObject({ local: false, active: true, newlyRendered: false, durationSec: 3 });
    expect(items[2]).toMatchObject({ active: false, newlyRendered: true, rendererLabel: 'Model', durationSec: null });
    expect(filmTakeItems(args)[1].durationSec).toBeNull();
  });
});
