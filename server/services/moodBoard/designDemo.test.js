import { describe, expect, it } from 'vitest';
import { assembleDesignDemo, isDesignDemoResponse, sanitizeFragment, scopeCss, snapHex } from './designDemo.js';

const palette = [{ hex: '#112211', share: 0.7 }, { hex: '#c6f5b0', share: 0.2 }];

describe('snapHex', () => {
  it('keeps a measured hex and pulls an invented one to the nearest swatch', () => {
    expect(snapHex('#112211', palette)).toBe('#112211');
    expect(snapHex('#00ff00', palette)).toBe('#112211');
    expect(snapHex('#abcdef', [])).toBe('#abcdef');
  });
});

describe('scopeCss', () => {
  it('scopes selectors, renames keyframes, and drops remote loads', () => {
    const css = scopeCss(`
      @import url(https://evil.example/x.css);
      button { color: #fff; }
      @media (prefers-reduced-motion: reduce) { .lamp { animation: none; } }
      @keyframes blink { from { opacity: 1 } to { opacity: .2 } }
      .lamp { animation: blink 1.2s linear infinite; }
    `);
    expect(css).toContain('.taste-root button');
    expect(css).toContain('@media (prefers-reduced-motion: reduce){.taste-root .lamp');
    expect(css).toContain('@keyframes taste-blink-0');
    expect(css).toContain('animation:taste-blink-0');
    expect(css).not.toContain('evil.example');
    expect(css).not.toContain('@import');
  });

  it('keeps keyframe names stable when a refined demo sends them back', () => {
    const once = scopeCss('@keyframes blink { to { opacity: .2 } } .lamp { animation: blink 1s infinite; }');
    const twice = scopeCss(once);
    expect(twice).toContain('@keyframes taste-blink-0');
    expect(twice).toContain('animation:taste-blink-0');
  });
});

describe('sanitizeFragment', () => {
  it('drops scripts, handlers, and remote images and keeps drawn markup', () => {
    const html = sanitizeFragment(`
      <style>.x{color:red}</style>
      <script>alert(1)</script>
      <div class="shell" onclick="alert(1)">
        <svg viewBox="0 0 10 10"><rect x="0" y="0" width="10" height="4" fill="#112211" /></svg>
        <button type="button">Open</button>
      </div>
      <img src="https://evil.example/a.png" onerror="alert(1)">
    `, 'core');
    expect(html).toContain('class="shell"');
    expect(html).toContain('viewBox="0 0 10 10"');
    expect(html).toContain('<rect');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('<style');
  });
});

describe('isDesignDemoResponse', () => {
  it('requires the reference pieces and a real application', () => {
    const value = {
      feels: 'dense', signature: 'bezel', application: 'CORE desk', css: '.shell{}',
      tokens: { font: 'mono' },
      rules: ['70% ground', '2px radius', '14/20 type'],
      regions: [
        { name: 'Palette · x', html: '<div>p</div>' },
        { name: 'Fonts · x', html: '<div>f</div>' },
        { name: 'Type scale · x', html: '<div>t</div>' },
        { name: 'Signature · x', html: '<div>s</div>' },
        { name: 'Widget · lamp', html: '<div>w</div>' },
        { name: 'Application · CORE', html: '<div class="shell"><nav>CORE</nav><main>phosphor ready on the desk, with a command row</main></div>' },
      ],
    };
    expect(isDesignDemoResponse(value)).toBe(true);
    expect(isDesignDemoResponse({ ...value, regions: value.regions.slice(0, 5) })).toBe(false);
  });

  it('takes plain-language rules and up to sixteen pieces', () => {
    const base = {
      feels: 'dense', signature: 'bezel', application: 'CORE desk', css: '', tokens: {},
      rules: ['edges stay hard', 'light comes from the screen', 'type is set tight'],
      regions: [
        { name: 'Palette · x', html: '' }, { name: 'Fonts · x', html: '' }, { name: 'Type · x', html: '' },
        { name: 'Signature · x', html: '' },
        { name: 'Application · CORE', html: '<div class="shell"><nav>CORE</nav><main>phosphor ready on the desk, with a command row</main></div>' },
      ],
    };
    const pieces = (n) => Array.from({ length: n }, (_, i) => ({ name: `Motion · sweep ${i}`, html: '<div></div>' }));
    expect(isDesignDemoResponse({ ...base, regions: [...base.regions, ...pieces(11)] })).toBe(true);
    expect(isDesignDemoResponse({ ...base, regions: [...base.regions, ...pieces(12)] })).toBe(false);
  });
});

describe('assembleDesignDemo', () => {
  it('builds a dashboard page from the pieces and locks colors to the palette', () => {
    const { html, tokens } = assembleDesignDemo({
      feels: 'phosphor on a dark chassis',
      rules: ['ground covers 70% of the frame', 'type is 14/20', 'radius is 2px'],
      avoid: ['pure white text'],
      signature: 'a curved glass over a green readout',
      application: 'CORE, a terminal desk',
      tokens: { ground: '#00ff00', surface: '#112211', ink: '#c6f5b0', inkSoft: '#c6f5b0', line: '#112211', accent: '#c6f5b0', font: 'terminal', radius: '2px' },
      css: '.shell { min-height: 100%; } .screen { color: var(--taste-ink); }',
      regions: [
        { name: 'Palette · phosphor', html: '<div class="strip">#00ff00</div>' },
        { name: 'Fonts · mono', html: '<div>Aa</div>' },
        { name: 'Type scale · readout', html: '<p>Ready</p>' },
        { name: 'Signature · bezel', html: '<div class="bezel">glass</div>' },
        { name: 'Widget · command row', html: '<div class="prompt">ready</div>' },
        { name: 'Widget · status lamp', html: '<div class="lamp"></div>' },
        { name: 'Application · CORE', html: '<div class="shell"><nav>CORE</nav><main class="screen"><p>phosphor ready</p></main></div><script>alert(1)</script>' },
      ],
      palette,
    });
    expect(tokens.ground).toBe('#112211');
    expect(html).toContain('--taste-ground: #112211');
    expect(html).toContain('class="application taste-root"');
    expect(html).toContain('Widget · command row');
    expect(html).toContain('class="prompt"');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('#00ff00');
  });

  it('drops the last kit pieces that do not fit instead of failing the page', () => {
    const big = (label) => `<div class="${label}">${'x'.repeat(5900)}</div>`;
    const { html } = assembleDesignDemo({
      feels: 'f', rules: ['a', 'b', 'c'], avoid: [], signature: 's', application: 'A',
      tokens: {}, css: `.a { color: red; } ${'.b { color: blue; } '.repeat(900)}`,
      regions: [
        { name: 'Palette · p', html: big('p') }, { name: 'Fonts · f', html: big('f') },
        { name: 'Type · t', html: big('t') }, { name: 'Signature · s', html: big('s') },
        ...Array.from({ length: 11 }, (_, i) => ({ name: `Widget · w${i}`, html: big(`w${i}`) })),
        { name: 'Application · A', html: big('app') },
      ],
      palette: [],
    });
    expect(html.length).toBeLessThanOrEqual(100_000);
    expect(html).toContain('Signature · s');
    expect(html).toContain('Widget · w0');
    expect(html).not.toContain('Widget · w10');
  });

  it('escapes text slots and stringifies a non-string rule instead of blanking it', () => {
    const { html } = assembleDesignDemo({
      feels: `&<>"'`, rules: ['a', 'b', 'c', null], avoid: [], signature: 's', application: '<A>',
      tokens: {}, css: '',
      regions: [
        ...['Palette', 'Fonts', 'Type', 'Signature', 'Widget'].map((name) => ({ name, html: '<div>x</div>' })),
        { name: 'Application', html: '<div class="shell"><main>phosphor ready on the desk</main></div>' },
      ],
      palette: [],
    });
    expect(html).toContain('<p class="feel">&amp;&lt;&gt;&quot;&#39;</p>');
    expect(html).toContain('<title>&lt;A&gt;</title>');
    expect(html).toContain('<li>null</li>');
  });
});
