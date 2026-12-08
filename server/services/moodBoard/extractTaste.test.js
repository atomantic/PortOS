import { describe, expect, it } from 'vitest';
import { quantizePalette, normalizeTaste, spreadSamples, buildTastePrompt, extractBoardTaste } from './extractTaste.js';
import { listActiveRenders } from '../renderActivity.js';

const shell = '<div class="shell"><nav class="nav"><span>CORE</span></nav><main class="screen"><p>phosphor ready</p><p>command row</p></main><script>alert(1)</script></div>';

function demoFields() {
  return {
    tokens: {
      ground: '#ff00ff', surface: '#1a1a1c', ink: '#c8c4b8', inkSoft: '#1a1a1c', line: '#1a1a1c', accent: '#c8c4b8', font: 'mono', radius: '2px',
    },
    css: '@import url(https://evil.example/x.css); .shell { display: grid; } button { color: red; }',
    regions: [
      { id: 'palette', name: 'Palette · phosphor', w: 640, html: '<div class="strip">ground</div>' },
      { id: 'fonts', name: 'Fonts · mono', w: 640, html: '<div>Aa</div>' },
      { id: 'type', name: 'Type scale · readout', w: 640, html: '<p>Ready</p>' },
      { id: 'signature', name: 'Signature · bezel', w: 880, html: '<div class="bezel">glass</div>' },
      { id: 'widget', name: 'Widget · command row', w: 420, html: '<div class="prompt">ready</div>' },
      { id: 'application', name: 'Application · CORE', w: 960, html: shell },
    ],
  };
}

describe('quantizePalette', () => {
  it('keeps the widest color band and reports its share', () => {
    const rgb = Buffer.alloc(12);
    rgb.set([255, 0, 0, 255, 0, 0, 0, 0, 255, 10, 10, 10]);
    const palette = quantizePalette(rgb, 2);
    expect(palette[0].hex).toBe('#ff0000');
    expect(palette[0].share).toBe(0.5);
    expect(palette).toHaveLength(2);
  });
});

describe('normalizeTaste', () => {
  it('keeps measured hex values and plain-language rules', () => {
    const taste = normalizeTaste({
      feels: 'dense dusk',
      rules: ['ground covers 60% of the frame', 'horizon sits in the lower 30%', 'grain stays under 8%', 'soft, no number here'],
      avoid: ['pure white'],
      signature: 'a low horizon',
      application: 'a desk called CORE',
      roles: ['ground', 'ink'],
      ...demoFields(),
    }, {
      palette: [{ hex: '#1a1a1c', share: 0.6 }, { hex: '#c8c4b8', share: 0.2 }],
      measured: true,
      sampledItemCount: 2,
      sourceItemIds: ['a', 'b'],
    }, { providerId: 'p', model: 'm' });
    expect(taste.palette.map((color) => color.hex)).toEqual(['#1a1a1c', '#c8c4b8']);
    expect(taste.palette[0].role).toBe('ground');
    expect(taste.rules).toEqual([
      'ground covers 60% of the frame',
      'horizon sits in the lower 30%',
      'grain stays under 8%',
      'soft, no number here',
    ]);
    expect(taste.measured).toBe(true);
    expect(taste.tokens.ground).toBe('#c8c4b8');
    expect(taste.tokens.font).toContain('ui-monospace');
    expect(taste.demoHtml).toContain('CORE');
    expect(taste.demoHtml).toContain('class="application taste-root"');
    expect(taste.demoHtml).not.toMatch(/<script/i);
    expect(taste.demoHtml).not.toContain('evil.example');
  });
});

describe('spreadSamples', () => {
  it('spreads a long board instead of keeping only the first pins', () => {
    const pins = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
    expect(spreadSamples(pins, 4)).toEqual(['b', 'd', 'g', 'i']);
    expect(spreadSamples(pins, 20)).toEqual(pins);
  });
});

describe('buildTastePrompt', () => {
  it('asks for a reference kit other agents build from, with pieces and one composition', () => {
    const prompt = buildTastePrompt({
      context: { name: 'Terminal core' },
      measurement: { palette: [{ hex: '#112211', share: 0.7 }], measured: true },
      imageCount: 4,
    });
    expect(prompt).toContain('#112211');
    expect(prompt).toContain('HTML animations');
    expect(prompt).toContain('Motion ·');
    expect(prompt).toContain('Application: one full composition');
    expect(prompt).not.toMatch(/each containing a number/);
    expect(prompt).toContain('4 reference images');
  });

  it('never feeds an existing taste kit back into a fresh extraction prompt', () => {
    const prompt = buildTastePrompt({
      context: {
        name: 'Terminals',
        description: 'Amber CRT',
        items: [{ kind: 'text', note: 'phosphor glow' }],
        taste: {
          feels: 'OLD_KIT_FEELS_SENTINEL',
          rules: ['OLD_KIT_RULE_1'],
          avoid: ['OLD_KIT_AVOID'],
          signature: 'OLD_KIT_SIGNATURE',
          tokens: { ground: '#abcdef' },
          demoHtml: '<section class="application taste-root">OLD_KIT_MARKUP</section>',
        },
      },
      measurement: { palette: [{ hex: '#112211', share: 0.7 }], measured: true },
    });
    expect(prompt).toContain('phosphor glow');
    expect(prompt).not.toContain('OLD_KIT_FEELS_SENTINEL');
    expect(prompt).not.toContain('OLD_KIT_RULE_1');
    expect(prompt).not.toContain('OLD_KIT_SIGNATURE');
    expect(prompt).not.toContain('OLD_KIT_MARKUP');
    expect(prompt).not.toContain('#abcdef');
  });
});

describe('extractBoardTaste live activity tracking', () => {
  it('registers an active render slot while running and clears it on failure', async () => {
    let seenDuringMeasure = [];
    const measure = async () => {
      seenDuringMeasure = listActiveRenders().filter((entry) => entry.kind === 'mood-board-taste');
      return { palette: [], sampledItemCount: 0, sourceItemIds: [], measured: false };
    };
    await expect(extractBoardTaste({ board: { id: 'board-123', items: [] }, measure })).rejects.toThrow(/Pin a local image/);
    expect(seenDuringMeasure).toEqual([
      expect.objectContaining({
        kind: 'mood-board-taste',
        noun: 'mood board taste extraction',
        to: '/mood-boards/board-123',
      }),
    ]);
    expect(listActiveRenders().filter((entry) => entry.kind === 'mood-board-taste')).toEqual([]);
  });
});
