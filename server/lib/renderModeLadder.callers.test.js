/**
 * Every unpinned image-backend caller against every settings shape (#23018), checked cell by
 * cell against what `main` did before this change (`renderModeLadder.callers.main.json`,
 * produced by running `renderModeLadder.callers.test.fixture.js` on main's resolvers). A cell
 * may differ from main only when it is listed in INTENTIONAL below, with its reason; anything
 * else that moves fails here. No metered provider may appear in a changed cell.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { METERED_IMAGE_GEN_MODES } from './generationModes.js';
import { resolveDefaultImageMode } from './imageGenCapabilities.js';
import { imageModeCandidates, pickUsableMode, resolveQueueImageMode, resolveRenderTargetPins } from './renderModeLadder.js';
import { FAMILIES, SHAPES, callerTable } from './renderModeLadder.callers.test.fixture.js';

const MAIN = JSON.parse(readFileSync(new URL('./renderModeLadder.callers.main.json', import.meta.url), 'utf8'));

const REASON = {
  'install-default': 'Issue decision: the install default (resolveDefaultImageMode) is the unpinned rung on every surface. '
    + 'Here it is local (a python path) or codex (#21639 order codex/grok/agy, on the user plan, not metered).',
  'self-managed': 'Accepted in review: a stored self-managed local model is a configured local runtime, so the install default is local.',
  'sd-url': 'Issue decision (row "only an external SD URL"): with an SD URL stored the install default is External for a '
    + 'text-only render. Image-input requests keep main\'s ladder. No metered provider is reached; SD URL plus fal stops billing fal.',
};

// [family, settings shape, main, now, reason]
const INTENTIONAL = [
  ["Image Gen page, untagged generate", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["Image Gen page, untagged generate with an input image", "only a self-managed local model", "refuse: EXTERNAL_IMAGE_INPUT_UNSUPPORTED", "local", REASON["self-managed"]],
  ["tagged generate", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["tagged generate", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["tagged generate", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["tagged generate with an input image", "only a self-managed local model", "refuse: EXTERNAL_IMAGE_INPUT_UNSUPPORTED", "local", REASON["self-managed"]],
  ["deck", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["deck", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["deck", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["tabletop", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["tabletop", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["tabletop", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["universe builder", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["universe builder", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["universe builder", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["universe character sheet", "only codex enabled", "local", "codex", REASON["install-default"]],
  ["catalog reference refinement and the code-animation sheet tool", "only codex enabled", "local", "codex", REASON["install-default"]],
  ["sprite reference without an init image", "only an SD URL", "local", "external", REASON["sd-url"]],
  ["sprite reference without an init image", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["sprite reference without an init image", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["Creative Director first pass", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["Creative Director first pass", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["Creative Director first pass", "only codex enabled", "refuse: IMAGE_GEN_NOT_CONFIGURED", "codex", REASON["install-default"]],
  ["music-video cast and sets", "only an SD URL", "refuse: no backend", "external", REASON["sd-url"]],
  ["music-video cast and sets", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["music-video cast and sets", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
  ["music-video cast and sets", "SD URL plus fal", "refuse: no backend", "external", REASON["sd-url"]],
  ["cover art", "only an SD URL", "refuse: not set up", "external", REASON["sd-url"]],
  ["cover art", "only a python path", "refuse: not set up", "local", REASON["install-default"]],
  ["cover art", "only a self-managed local model", "refuse: not set up", "local", REASON["self-managed"]],
  ["cover art", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["cover art", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["cover art or thumbnail with a reference image", "only a python path", "refuse: not set up", "local", REASON["install-default"]],
  ["cover art or thumbnail with a reference image", "only a self-managed local model", "refuse: not set up", "local", REASON["self-managed"]],
  ["music-video auto-review", "only a python path", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["install-default"]],
  ["music-video auto-review", "only a self-managed local model", "refuse: IMAGE_GEN_NOT_CONFIGURED", "local", REASON["self-managed"]],
  ["music-video auto-review", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["music-video auto-review", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["storyboard panel and mood board note", "only an SD URL", "refuse: no backend", "external", REASON["sd-url"]],
  ["storyboard panel and mood board note", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["storyboard panel and mood board note", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
  ["storyboard panel and mood board note", "SD URL plus codex", "codex", "external", REASON["sd-url"]],
  ["storyboard panel and mood board note", "SD URL plus fal", "fal", "external", REASON["sd-url"]],
  ["storyboard panel with references", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["storyboard panel with references", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
  ["concept explorer", "only a python path", "refuse: no backend", "local", REASON["install-default"]],
  ["concept explorer", "only a self-managed local model", "refuse: no backend", "local", REASON["self-managed"]],
];

const LIB = { resolveDefaultImageMode, resolveRenderTargetPins, imageModeCandidates, pickUsableMode, resolveQueueImageMode };
const NOW = callerTable(LIB);
const changed = new Map(INTENTIONAL.map(([family, shape, was, now, reason]) => [`${family} | ${shape}`, { was, now, reason }]));

describe('unpinned image backend: every caller matches main except the listed cells (#23018)', () => {
  it('covers every family and settings shape main was measured on', () => {
    expect(Object.keys(MAIN).sort()).toEqual(Object.keys(FAMILIES).sort());
    for (const family of Object.keys(FAMILIES)) expect(Object.keys(MAIN[family]).sort()).toEqual(Object.keys(SHAPES).sort());
  });

  it.each(Object.keys(FAMILIES))('%s', (family) => {
    const expected = Object.fromEntries(Object.keys(SHAPES).map((shape) => {
      const intent = changed.get(`${family} | ${shape}`);
      if (intent) expect({ shape, main: MAIN[family][shape] }).toEqual({ shape, main: intent.was });
      return [shape, intent ? intent.now : MAIN[family][shape]];
    }));
    expect(NOW[family]).toEqual(expected);
  });

  it('lists only real differences, each with a reason, and none moves onto a metered provider', () => {
    for (const [key, { was, now, reason }] of changed) {
      expect({ key, differs: was !== now, reason: typeof reason }).toEqual({ key, differs: true, reason: 'string' });
      expect({ key, metered: METERED_IMAGE_GEN_MODES.includes(now) }).toEqual({ key, metered: false });
    }
  });
});
