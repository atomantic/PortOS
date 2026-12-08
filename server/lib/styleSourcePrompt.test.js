import { describe, expect, it } from 'vitest';
import { moodBoardSection, moodBoardTasteKit, TASTE_KIT_MARKUP_MAX } from './styleSourcePrompt.js';

const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
<style>
:root { --canvas: #141416; }
body { margin: 0; }
</style>
<style>.taste-root .bezel{border:2px solid var(--taste-line);}.taste-root .lamp{color:var(--taste-accent);}</style>
</head>
<body>
<p class="feel">Amber phosphor terminal.</p>
<section class="application taste-root"><div class="bezel"><section class="nested"><span>READY</span></section></div></section>
<section class="sheet"><article class="card"><h2>Widget</h2></article></section>
</body>
</html>`;

const SAMPLE_TASTE = {
  feels: 'Warm amber phosphor on dark slate.',
  rules: ['Keep 2px solid borders on every panel.', 'Reserve 80% of the viewport for ground.', 'Use 12px monospace labels.'],
  avoid: ['drop shadows', 'rounded pills'],
  signature: 'A single blinking amber cursor next to a recessed bezel.',
  tokens: {
    ground: '#101210',
    surface: '#1a1e1a',
    ink: '#f4c668',
    inkSoft: '#9c7f44',
    line: '#2f382f',
    accent: '#ff9d2e',
    font: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    radius: '2px',
  },
  demoHtml: DEMO_HTML,
};

describe('moodBoardTasteKit', () => {
  it('returns empty string when taste is absent or empty', () => {
    expect(moodBoardTasteKit(null)).toBe('');
    expect(moodBoardTasteKit(undefined)).toBe('');
    expect(moodBoardTasteKit({})).toBe('');
  });

  it('renders rule sheet and tokens only by default, omitting demo CSS and markup', () => {
    const kit = moodBoardTasteKit(SAMPLE_TASTE);
    expect(kit).toContain('Board reference kit:');
    expect(kit).toContain('Feels: Warm amber phosphor on dark slate.');
    expect(kit).toContain('- Keep 2px solid borders on every panel.');
    expect(kit).toContain('Avoid: drop shadows; rounded pills');
    expect(kit).toContain('Signature: A single blinking amber cursor next to a recessed bezel.');
    expect(kit).toContain('Tokens: ground #101210, surface #1a1e1a, ink #f4c668, inkSoft #9c7f44, line #2f382f, accent #ff9d2e, font ui-monospace, SFMono-Regular, Menlo, Consolas, monospace, radius 2px');
    expect(kit).not.toContain('.taste-root .bezel');
    expect(kit).not.toContain('<div class="bezel">');
    expect(kit).not.toContain('--canvas');
  });

  it('extracts scoped CSS and nested Application markup when includeMarkup is true', () => {
    const kit = moodBoardTasteKit(SAMPLE_TASTE, { includeMarkup: true });
    expect(kit).toContain('.taste-root .bezel{border:2px solid var(--taste-line);}');
    expect(kit).toContain('<div class="bezel"><section class="nested"><span>READY</span></section></div>');
    // Harness styles and the separate card sheet stay out of the kit.
    expect(kit).not.toContain('--canvas: #141416');
    expect(kit).not.toContain('<article class="card">');
  });

  it('bounds kit CSS and markup to 12,000 characters cut on a tag boundary', () => {
    const hugeRow = '<div class="row"><span>status-item-ok</span></div>';
    const hugeMarkup = hugeRow.repeat(400);
    const oversized = {
      ...SAMPLE_TASTE,
      demoHtml: `<!doctype html><html><head><style>:root{}</style><style>.taste-root .row{padding:4px;}</style></head><body><section class="application taste-root">${hugeMarkup}</section></body></html>`,
    };
    const kit = moodBoardTasteKit(oversized, { includeMarkup: true });
    const markupStart = kit.indexOf('Kit markup (Application section):\n');
    expect(markupStart).toBeGreaterThan(-1);
    const extracted = kit.slice(markupStart + 'Kit markup (Application section):\n'.length);
    const cssLen = '.taste-root .row{padding:4px;}'.length;
    expect(cssLen + extracted.length).toBeLessThanOrEqual(TASTE_KIT_MARKUP_MAX);
    expect(extracted.endsWith('>')).toBe(true);
    expect(extracted.length).toBeGreaterThan(10_000);
  });
});

describe('moodBoardSection', () => {
  it('leads with the composite style prompt when the board has one', () => {
    const text = moodBoardSection({
      name: 'Foundry',
      description: 'Dusty.',
      stylePrompt: 'granular ink wash, dusty ochre light',
      styleNegative: 'gloss, neon',
      items: [{ analyzedPrompt: 'one pin' }],
    });
    expect(text.indexOf('Composite board style')).toBeLessThan(text.indexOf('one pin'));
    expect(text).toContain('granular ink wash');
    expect(text).toContain('gloss, neon');
  });

  it('appends the text-only kit by default and includes markup only when requested', () => {
    const board = { name: 'Terminal', taste: SAMPLE_TASTE, items: [{ note: 'amber CRT' }] };
    const textOnly = moodBoardSection(board);
    expect(textOnly).toContain('Board reference kit:');
    expect(textOnly).toContain('ground #101210');
    expect(textOnly).not.toContain('.taste-root .bezel');

    const withMarkup = moodBoardSection(board, { includeMarkup: true });
    expect(withMarkup).toContain('.taste-root .bezel');
    expect(withMarkup).toContain('<div class="bezel">');
  });

  it('drops kit markup before the rule sheet when over maxChars budget', () => {
    const board = { name: 'Terminal', taste: SAMPLE_TASTE, items: [{ note: 'amber CRT' }] };
    const textKit = moodBoardTasteKit(SAMPLE_TASTE);
    const tightBudget = textKit.length + 180;
    const result = moodBoardSection(board, { includeMarkup: true, maxChars: tightBudget });
    expect(result).toContain('Board reference kit:');
    expect(result).toContain('Feels: Warm amber phosphor on dark slate.');
    expect(result).not.toContain('<div class="bezel">');
  });
});
