import { describe, it, expect, vi } from 'vitest';

// The autonomous anchor step writes through the project record; capture the transform and apply it to a fixture.
let stored = null;
vi.mock('../projects/projects.js', async (importOriginal) => ({
  ...(await importOriginal()),
  mutateProjectRecord: async (_id, transform) => { stored = transform(stored).project; return { project: stored }; },
}));

const { anchorStoryboardLyrics } = await import('./autonomousOrchestration.js');

// The line spans 3.5–7 and its words are sung at 5 and 6. A shot over 3.6–4.8 overlaps the span but sings none of its words.
const cue = { id: 'c2', text: 'if you think this is slop', startSec: 3.5, endSec: 7, words: [{ w: 'if', startSec: 5, endSec: 5.4 }, { w: 'slop', startSec: 6, endSec: 6.8 }] };
const shot = (sceneId, lyricCueIds) => ({ sceneId, lyricCueIds, action: 'a', staging: 'b', camera: 'c', transition: 'Cut' });

describe('autonomous storyboard lyric anchors', () => {
  it('does not anchor a shot that overlaps a line span but none of its sung words', async () => {
    stored = {
      id: 'p1',
      lyricCues: [cue],
      scenes: [
        { sceneId: 'gap', startSec: 3.6, endSec: 4.8, label: 'Gap' },
        { sceneId: 'sung', startSec: 4.9, endSec: 8, label: 'Singer' },
      ],
      productionReview: { draft: { storyboard: [shot('gap', ['c2']), shot('sung', [])] } },
    };
    await anchorStoryboardLyrics('p1');
    const storyboard = stored.productionReview.draft.storyboard;
    expect(storyboard.find((s) => s.sceneId === 'gap').lyricCueIds).toEqual([]);
    expect(storyboard.find((s) => s.sceneId === 'sung').lyricCueIds).toEqual(['c2']);
  });
});
