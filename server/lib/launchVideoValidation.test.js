import { describe, expect, it } from 'vitest';
import { launchVideoStoryboardSchema } from './htmlCompositionValidation.js';
import { validateLaunchVideoAssets } from './launchVideoValidation.js';

const scene = (durationSec, fields = {}) => ({ durationSec, lines: [], ...fields });
const storyboard = scenes => ({ posterSec: 5, scenes });
const validate = (scenes, options) => validateLaunchVideoAssets(new Map([
  ['/index.html', Buffer.from('<html></html>')],
  ['/plan.md', Buffer.from('A fictional product.')],
  ['/caption.txt', Buffer.from('Make a clear plan.')],
  ['/storyboard.json', Buffer.from(JSON.stringify(storyboard(scenes)))],
]), { targetDurationSec: 20 }, options);

describe('launch storyboard evidence schema', () => {
  it('accepts optional scene fields and repo-relative POSIX paths', () => {
    expect(launchVideoStoryboardSchema.parse(storyboard([
      scene(5), scene(13.5, { kind: 'ui', evidence: ['src/Project View.tsx', '.github/workflows/ci.yml'] }), scene(1.5, { kind: 'brand' }),
    ])).scenes).toHaveLength(3);
  });

  it.each(['/src/view.js', 'src/../view.js', './src/view.js', 'src//view.js', 'src/view.js/',
    'src\\view.js', 'C:src/view.js', 'view\0.js', 'x'.repeat(301)])('rejects invalid evidence path %j', path => {
    expect(launchVideoStoryboardSchema.safeParse(storyboard([scene(20, { evidence: [path] })])).success).toBe(false);
  });

  it('rejects an unknown kind and more than six evidence paths', () => {
    expect(launchVideoStoryboardSchema.safeParse(storyboard([scene(20, { kind: 'unknown' })])).success).toBe(false);
    expect(launchVideoStoryboardSchema.safeParse(storyboard([
      scene(20, { evidence: Array.from({ length: 7 }, (_, i) => `src/view-${i}.js`) }),
    ])).success).toBe(false);
  });
});

describe('strict launch storyboard validation', () => {
  const strictStoryboard = { strictStoryboard: true };

  it('keeps legacy scenes valid outside strict mode', () => {
    expect(validate([scene(20)]).durationSec).toBe(20);
  });

  it('requires scene kinds and evidence for UI scenes', () => {
    expect(() => validate([scene(20)], strictStoryboard)).toThrow('scene 1: kind is required');
    expect(() => validate([scene(18.5, { kind: 'ui', evidence: [] }), scene(1.5, { kind: 'brand' })], strictStoryboard))
      .toThrow('scene 1: UI scenes require evidence');
  });

  it.each([scene(1.5, { kind: 'type' }), scene(1.49, { kind: 'brand' })])('requires a held brand ending', last => {
    expect(() => validate([scene(20 - last.durationSec, { kind: 'type' }), last], strictStoryboard))
      .toThrow('scene 2: the final scene must be brand and last at least 1.5s');
  });

  it('returns the verified scene metadata with the render timeline', () => {
    expect(validate([
      scene(18.5, { kind: 'ui', evidence: ['src/view.js'] }), scene(1.5, { kind: 'brand' }),
    ], strictStoryboard).scenes).toEqual([
      { startSec: 0, endSec: 18.5, lines: [], kind: 'ui', evidence: ['src/view.js'] },
      { startSec: 18.5, endSec: 20, lines: [], kind: 'brand', evidence: undefined },
    ]);
  });
});
