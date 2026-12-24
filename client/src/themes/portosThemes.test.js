// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_AVATAR_COLOR,
  DEFAULT_THEME_ID,
  LEGACY_THEME_ALIASES,
  THEME_EFFECTS,
  THEME_IDS,
  THEMES,
  getTheme,
  normalizeThemeId,
} from './portosThemes.js';
import { readBundledCss } from '../test/readBundledCss.js';

const THEMES_DIR = import.meta.dirname;
const INDEX_CSS = readBundledCss(join(THEMES_DIR, '..', 'index.css'));

// WCAG 2.x relative luminance + contrast ratio, computed straight from the
// stored "R G B" token strings so the assertion proves the on-disk theme
// values themselves clear AA — see #2626 (bg-port-warning / text-port-on-warning
// fell to ~2.94:1 on white in several day themes).
const parseRgb = (value) => value.trim().split(/\s+/).map(Number);

const relativeLuminance = ([r, g, b]) => {
  const channel = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};

const contrastRatio = (a, b) => {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

const AA_SMALL_TEXT = 4.5;
const MAX_COMFORTABLE_TEXT_CONTRAST = 15.5;
// WCAG 2.x 1.4.11 non-text contrast floor for UI components / focus
// indicators — lower than the 4.5:1 text floor above on purpose; a focus
// ring only needs to be locatable, not read as prose.
const NON_TEXT_CONTRAST = 3;

const REQUIRED_COLOR_TOKENS = [
  '--port-bg',
  '--port-card',
  '--port-border',
  '--port-accent',
  '--port-accent-text',
  '--port-accent-2',
  '--port-accent-2-text',
  '--port-success',
  '--port-success-text',
  '--port-warning',
  '--port-warning-text',
  '--port-error',
  '--port-error-text',
  '--port-text',
  '--port-text-muted',
  '--port-text-subtle',
  '--port-on-accent',
  '--port-on-accent-2',
  '--port-on-success',
  '--port-on-warning',
  '--port-on-error',
];

const SURFACE_TEXT_TOKENS = [
  '--port-text',
  '--port-text-muted',
  '--port-text-subtle',
  '--port-accent-text',
  '--port-accent-2-text',
  '--port-success-text',
  '--port-warning-text',
  '--port-error-text',
];

const FILLED_CONTROL_PAIRS = [
  ['--port-accent', '--port-on-accent'],
  ['--port-accent-2', '--port-on-accent-2'],
  ['--port-success', '--port-on-success'],
  ['--port-warning', '--port-on-warning'],
  ['--port-error', '--port-on-error'],
];

const TONAL_TEXT_PAIRS = [
  ['--port-accent', '--port-accent-text'],
  ['--port-accent-2', '--port-accent-2-text'],
  ['--port-success', '--port-success-text'],
  ['--port-warning', '--port-warning-text'],
  ['--port-error', '--port-error-text'],
];

const TONAL_ALPHA_STEPS = [0.05, 0.08, 0.1, 0.15, 0.2, 0.25, 0.3];

const INTERACTIVE_SURFACE_TOKENS = [
  '--port-control-bg',
  '--port-control-bg-hover',
  '--port-active-bg',
  '--port-hover-bg',
];

const INTERACTIVE_TEXT_TOKENS = [
  '--port-text',
  '--port-text-muted',
  '--port-text-subtle',
  '--port-accent-text',
];

// Linear alpha blend of a foreground color over a background color, both
// as [r, g, b] arrays — the shared math behind every "what does this
// translucent layer actually render as" surface below.
const blendOver = (fg, alpha, bg) => fg.map((channel, index) => alpha * channel + (1 - alpha) * bg[index]);

const minimumCardSurface = (theme) => {
  const bg = parseRgb(theme.colors['--port-bg']);
  const card = parseRgb(theme.colors['--port-card']);
  const floor = Number(theme.tokens['--port-card-min-alpha']);
  return blendOver(card, floor, bg);
};

// Expand `var(--port-*)` references against a theme's colors and tokens, then
// extract every `rgb(r g b [/ alpha])` color stop (covering both solid fills
// and multi-stop `linear-gradient(...)` interactive surfaces).
const resolveCssColorStops = (theme, tokenName) => {
  const raw = theme.tokens[tokenName];
  expect(raw, `${tokenName} missing in ${theme.id}`).toBeTruthy();
  let expanded = raw;
  for (let pass = 0; pass < 4 && expanded.includes('var('); pass += 1) {
    expanded = expanded.replace(
      /var\((--port-[a-z0-9-]+)\)/g,
      (_match, ref) => theme.colors[ref] ?? theme.tokens[ref] ?? '',
    );
  }
  const stops = [
    ...expanded.matchAll(/rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([\d.]+)(%?))?\s*\)/g),
  ].map((match) => {
    const [, r, g, b, alphaText, pct] = match;
    const alpha = alphaText === undefined
      ? 1
      : pct === '%'
        ? Number(alphaText) / 100
        : Number(alphaText);
    return { rgb: [Number(r), Number(g), Number(b)], alpha };
  });
  expect(stops.length, `${tokenName} not parseable in ${theme.id}: ${raw}`).toBeGreaterThan(0);
  return stops;
};

// `--port-input-bg` is a raw CSS color (not a bare "R G B" token like the
// others), either a same-value reference to the page background or a literal
// `rgb(r g b [/ alpha])`. Composite it over the page the way a real <input>
// renders, so the contrast check below matches what a user actually sees
// under the field, not the token's own (possibly translucent) color alone.
const inputSurface = (theme) => {
  const page = parseRgb(theme.colors['--port-bg']);
  const raw = theme.tokens['--port-input-bg'];
  if (raw.includes('var(--port-bg)')) return page;
  const match = raw.match(/rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([\d.]+))?\s*\)/);
  expect(match, `--port-input-bg not parseable: ${raw}`).toBeTruthy();
  const [, r, g, b, alphaText] = match;
  const alpha = alphaText === undefined ? 1 : Number(alphaText);
  return blendOver([r, g, b].map(Number), alpha, page);
};

describe('portosThemes warning token contrast', () => {
  const entries = Object.values(THEMES);

  it('has at least one day theme (guards the loop below from vacuously passing)', () => {
    expect(entries.some((t) => t.mode === 'day')).toBe(true);
  });

  it.each(entries.map((t) => [t.id, t]))(
    '%s: bg-port-warning / text-port-on-warning meets WCAG AA (>=4.5:1)',
    (_id, theme) => {
      const warning = parseRgb(theme.colors['--port-warning']);
      const onWarning = parseRgb(theme.colors['--port-on-warning']);
      const ratio = contrastRatio(warning, onWarning);
      expect(ratio).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
    },
  );
});

describe('shared twelve-theme color contract', () => {
  const entries = Object.values(THEMES);

  it('keeps six day/night variants on the same token surface', () => {
    expect(entries).toHaveLength(12);
    expect(entries.filter((theme) => theme.mode === 'day')).toHaveLength(6);
    expect(entries.filter((theme) => theme.mode === 'night')).toHaveLength(6);
    expect(new Set(entries.map((theme) => theme.family))).toEqual(new Set(['classic', 'glass', 'terminal', 'blueprint', 'kestrel', 'wizardry']));
  });

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: defines valid RGB values for every shared color token',
    (_id, theme) => {
      for (const token of REQUIRED_COLOR_TOKENS) {
        const value = parseRgb(theme.colors[token]);
        expect(value, token).toHaveLength(3);
        expect(value.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255), token).toBe(true);
      }
    },
  );

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: keeps surface text readable without extreme contrast',
    (_id, theme) => {
      const surfaces = [
        parseRgb(theme.colors['--port-bg']),
        parseRgb(theme.colors['--port-card']),
        minimumCardSurface(theme),
      ];
      for (const token of SURFACE_TEXT_TOKENS) {
        for (const surface of surfaces) {
          const ratio = contrastRatio(parseRgb(theme.colors[token]), surface);
          expect(ratio, `${token} on ${surface.join(' ')}`).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
          expect(ratio, `${token} on ${surface.join(' ')}`).toBeLessThanOrEqual(MAX_COMFORTABLE_TEXT_CONTRAST);
        }
      }
    },
  );

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: keeps ink readable inside every filled semantic control',
    (_id, theme) => {
      for (const [fillToken, inkToken] of FILLED_CONTROL_PAIRS) {
        const ratio = contrastRatio(
          parseRgb(theme.colors[fillToken]),
          parseRgb(theme.colors[inkToken]),
        );
        expect(ratio, `${inkToken} on ${fillToken}`).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
        expect(ratio, `${inkToken} on ${fillToken}`).toBeLessThanOrEqual(MAX_COMFORTABLE_TEXT_CONTRAST);
      }
    },
  );

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: keeps semantic text readable on tonal fills through 30% opacity',
    (_id, theme) => {
      const page = parseRgb(theme.colors['--port-bg']);
      const card = parseRgb(theme.colors['--port-card']);
      const minimumCard = minimumCardSurface(theme);
      for (const [fillToken, textToken] of TONAL_TEXT_PAIRS) {
        const fill = parseRgb(theme.colors[fillToken]);
        const ink = parseRgb(theme.colors[textToken]);
        for (const surface of [page, card, minimumCard]) {
          for (const alpha of TONAL_ALPHA_STEPS) {
            const tonalSurface = fill.map((channel, index) => (
              alpha * channel + (1 - alpha) * surface[index]
            ));
            const ratio = contrastRatio(ink, tonalSurface);
            expect(ratio, `${textToken} on ${fillToken}/${alpha} over ${surface.join(' ')}`)
              .toBeGreaterThanOrEqual(AA_SMALL_TEXT);
            expect(ratio, `${textToken} on ${fillToken}/${alpha} over ${surface.join(' ')}`)
              .toBeLessThanOrEqual(MAX_COMFORTABLE_TEXT_CONTRAST);
          }
        }
      }
    },
  );

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: preserves text luminance hierarchy (--port-text, --port-text-muted, --port-text-subtle)',
    (_id, theme) => {
      const textLum = relativeLuminance(parseRgb(theme.colors['--port-text']));
      const mutedLum = relativeLuminance(parseRgb(theme.colors['--port-text-muted']));
      const subtleLum = relativeLuminance(parseRgb(theme.colors['--port-text-subtle']));
      if (theme.mode === 'night') {
        expect(textLum).toBeGreaterThan(mutedLum);
        expect(mutedLum).toBeGreaterThan(subtleLum);
      } else {
        expect(textLum).toBeLessThan(mutedLum);
        expect(mutedLum).toBeLessThan(subtleLum);
      }
    },
  );

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: keeps text readable on every stop of interactive surfaces (control, active, hover)',
    (_id, theme) => {
      const baseSurfaces = [
        ['page', parseRgb(theme.colors['--port-bg'])],
        ['card', parseRgb(theme.colors['--port-card'])],
        ['minCard', minimumCardSurface(theme)],
      ];
      for (const surfaceToken of INTERACTIVE_SURFACE_TOKENS) {
        const stops = resolveCssColorStops(theme, surfaceToken);
        for (const textToken of INTERACTIVE_TEXT_TOKENS) {
          const ink = parseRgb(theme.colors[textToken]);
          for (const [baseLabel, baseSurface] of baseSurfaces) {
            for (const [stopIndex, stop] of stops.entries()) {
              const composited = blendOver(stop.rgb, stop.alpha, baseSurface);
              const ratio = contrastRatio(ink, composited);
              expect(
                ratio,
                `${textToken} on ${surfaceToken}[${stopIndex}] over ${baseLabel} in ${theme.id}`,
              ).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
            }
          }
        }
      }
    },
  );
});

it('matches legacy foreground utilities at token boundaries, not inside state variants', () => {
  const css = INDEX_CSS;
  expect(css).not.toMatch(/\[class\s*\*=\s*["']text-/);
});

describe('themed input placeholder contrast', () => {
  const entries = Object.values(THEMES);
  const css = INDEX_CSS;

  it('uses the full muted ink token for themed placeholders', () => {
    expect(css).toMatch(/input::placeholder,[\s\S]*?textarea::placeholder\s*\{\s*color:\s*rgb\(var\(--port-text-muted\)\);/);
  });

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: keeps placeholder text readable on its input surface',
    (_id, theme) => {
      const ratio = contrastRatio(
        parseRgb(theme.colors['--port-text-muted']),
        inputSurface(theme),
      );
      expect(ratio).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
    },
  );
});

describe('content cards read as raised surfaces in every theme', () => {
  const entries = Object.values(THEMES);

  // A content card's fill has to differ from the page behind it by enough to be
  // SEEN, in both day and night themes. Several themes shipped card/bg pairs
  // separated by ~1.04:1 — indistinguishable — and the common `bg-port-card/40`
  // spelling then faded even that toward the page, leaving a bordered outline
  // around nothing (the Quota Burn family cards were the report).
  //
  // 1.12:1 is not a WCAG threshold (WCAG has nothing to say about surface
  // separation); it is the empirical floor at which a filled panel reads as
  // raised on this app's palettes without turning into a hard edge.
  const SURFACE_SEPARATION = 1.12;

  it('has both day and night themes (guards the loops below from vacuously passing)', () => {
    expect(entries.some((theme) => theme.mode === 'day')).toBe(true);
    expect(entries.some((theme) => theme.mode === 'night')).toBe(true);
  });

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: defines a card fill floor no higher than its own card alpha',
    (_id, theme) => {
      const alpha = Number(theme.tokens['--port-card-alpha']);
      const floor = Number(theme.tokens['--port-card-min-alpha']);
      expect(Number.isFinite(floor)).toBe(true);
      expect(floor).toBeGreaterThan(0);
      // A floor ABOVE the theme's own card alpha would make `bg-port-card/40`
      // render more opaque than plain `bg-port-card` — the elevation scale
      // inverted.
      expect(floor).toBeLessThanOrEqual(alpha);
    },
  );

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: a card at its minimum fill still separates from the page background',
    (_id, theme) => {
      const bg = parseRgb(theme.colors['--port-bg']);
      const card = parseRgb(theme.colors['--port-card']);
      const floor = Number(theme.tokens['--port-card-min-alpha']);
      // The worst case a card can render at: the floor alpha composited over
      // the page background.
      const composited = card.map((channel, index) => floor * channel + (1 - floor) * bg[index]);
      expect(contrastRatio(bg, composited)).toBeGreaterThanOrEqual(SURFACE_SEPARATION);
    },
  );

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: body text still clears AA on that minimum card fill',
    (_id, theme) => {
      // Separating the card from the page must not be paid for out of text
      // legibility — lifting a night theme's card toward its text color would
      // trade one problem for a worse one.
      const bg = parseRgb(theme.colors['--port-bg']);
      const card = parseRgb(theme.colors['--port-card']);
      const floor = Number(theme.tokens['--port-card-min-alpha']);
      const composited = card.map((channel, index) => floor * channel + (1 - floor) * bg[index]);
      expect(contrastRatio(parseRgb(theme.colors['--port-text']), composited)).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
      expect(contrastRatio(parseRgb(theme.colors['--port-text-muted']), composited)).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
    },
  );
});

describe('theme effects', () => {
  const css = INDEX_CSS;

  it('every effect a theme lists is a shared effect with a CSS block keyed on the effects attribute', () => {
    for (const theme of Object.values(THEMES)) {
      for (const effect of theme.effects ?? []) {
        expect(THEME_EFFECTS, `${theme.id} lists ${effect}`).toContain(effect);
      }
    }
    for (const effect of THEME_EFFECTS) {
      expect(css).toContain(`[data-port-theme-effects~="${effect}"]`);
    }
  });

  it('is exercised by at least one theme (guards the loop above from vacuously passing)', () => {
    expect(Object.values(THEMES).some((theme) => theme.effects?.length)).toBe(true);
  });

  // #24283: screen overlays must paint under lightboxes, modals and drawers so
  // media under review is never striped, darkened or noised.
  it('layers every screen overlay below the z-50 dialog surfaces', () => {
    const componentsDir = join(import.meta.dirname, '..', 'components');
    for (const file of ['media/MediaLightbox.jsx', 'ui/Modal.jsx', 'Drawer.jsx']) {
      expect(readFileSync(join(componentsDir, file), 'utf8'), file).toContain('z-50');
    }
    const overlayZ = Number(/--port-fx-overlay-z:\s*(\d+)\s*;/.exec(css)?.[1]);
    expect(overlayZ).toBeGreaterThan(0);
    expect(overlayZ).toBeLessThan(40);
    for (const selector of ['.port-fx-layer::after', '.port-fx-sweep', '.port-fx-grain']) {
      const rule = css.split('}').find((block) => block.includes(`${selector} {`) && block.includes('position: fixed'));
      expect(rule, selector).toContain('z-index: var(--port-fx-overlay-z)');
    }
  });

  it('pauses the ambient animated layers while a WebGL surface is mounted', () => {
    const guard = 'body:has([data-port-graphics-surface="webgl"])';
    const rule = css.split('}').find((block) => block.includes(`${guard} .port-fx-aurora`));
    expect(rule).toBeTruthy();
    for (const target of ['.port-fx-aurora', '.port-fx-sweep', '.port-fx-layer::before']) {
      expect(rule, target).toContain(`${guard} ${target}`);
    }
    expect(rule).toContain('animation-play-state: paused');
  });
});

// index.css scopes the stronger focus glow to an opt-in theme list, partly by
// FAMILY. `--port-focus-glow` defaults to `none`, and the rule out-specificities
// `.bg-port-accent`'s interactive shadow — so a theme that the selector matches
// without declaring the token loses its accent button's focus indicator to
// nothing. Adding a variant to a listed family is enough to trip that silently,
// which is why this is a test and not a comment.
describe('the theme-scoped focus glow only matches themes that declare it', () => {
  const css = INDEX_CSS;
  // The selector prelude of the one rule whose body is `box-shadow:
  // var(--port-focus-glow)` — everything between the previous `}` and the `{`
  // that opens it. Anchored on the declaration rather than on the selector text
  // so rewording the scope list doesn't quietly stop matching.
  const rule = css.slice(0, css.indexOf('box-shadow: var(--port-focus-glow)'));
  const selector = rule.slice(rule.lastIndexOf('}') + 1, rule.lastIndexOf('{'));

  const matched = Object.values(THEMES).filter((theme) => (
    selector.includes(`[data-port-theme="${theme.id}"]`)
    || selector.includes(`[data-port-theme-family="${theme.family}"]`)
  ));

  it('finds the rule and matches at least one theme', () => {
    expect(css, 'focus-glow declaration not found in index.css').toContain('box-shadow: var(--port-focus-glow)');
    expect(matched.length).toBeGreaterThan(0);
  });

  it.each(matched.map((theme) => [theme.id, theme]))(
    '%s: declares --port-focus-glow',
    (_id, theme) => {
      expect(theme.tokens['--port-focus-glow']).toBeTruthy();
    },
  );
});

// #7524: a `:focus-visible` exception dropped the keyboard indicator on
// input/textarea/select/contenteditable to a 1px outline at 35% alpha —
// composited over a themed field background that measured ~1.7-1.8:1,
// well under the 3:1 WCAG non-text contrast floor, so keyboard users lost
// their ONLY focus cue on every form field in every theme (text fields fire
// `:focus-visible` on pointer focus too, so the low-alpha ring was not a
// mouse-only fallback with a stronger keyboard variant elsewhere — it was
// the whole indicator). Fixed by removing the exception so form fields fall
// through to the same solid, opaque `*:focus-visible` ring as everything
// else. These tests would have failed against the pre-fix CSS and guard
// both the specific regression (the low-alpha carve-out returning) and the
// general contract (a future theme shipping a --port-focus-ring too weak to
// clear 3:1 once the CSS applies it to a real field).
describe('keyboard focus indicator on form fields (#7524)', () => {
  const entries = Object.values(THEMES);
  const css = INDEX_CSS;

  it('does not reintroduce a translucent :focus-visible outline for form fields', () => {
    // Matches any selector list that both targets a form-field element type
    // and :focus-visible, whose rule body puts an alpha channel on
    // --port-focus-ring — regardless of :is()-wrapping or the exact alpha
    // spelling (0.35, .35, 35%), so a differently-worded reintroduction of
    // the pre-fix rule still trips this.
    expect(css).not.toMatch(
      /(?:input|textarea|select|\[contenteditable[^\]]*\])[^{]*:focus-visible[^{]*{[^}]*--port-focus-ring\)\s*\/\s*[\d.]+%?\)/,
    );
  });

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: --port-focus-ring clears the 3:1 non-text floor against page, card, and input surfaces',
    (_id, theme) => {
      const ring = parseRgb(theme.colors['--port-focus-ring']);
      const surfaces = {
        page: parseRgb(theme.colors['--port-bg']),
        card: parseRgb(theme.colors['--port-card']),
        minCard: minimumCardSurface(theme),
        input: inputSurface(theme),
      };
      for (const [label, surface] of Object.entries(surfaces)) {
        const ratio = contrastRatio(ring, surface);
        expect(ratio, `--port-focus-ring vs ${label} in ${theme.id}`).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST);
      }
    },
  );
});

describe('DEFAULT_AVATAR_COLOR', () => {
  it('is a literal #rrggbb hex — a native <input type="color"> rejects anything else', () => {
    expect(DEFAULT_AVATAR_COLOR).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('matches the default theme accent, in both hex and token form', () => {
    const theme = THEMES[DEFAULT_THEME_ID];
    expect(DEFAULT_AVATAR_COLOR).toBe(theme.accent);
    const hex = parseRgb(theme.colors['--port-accent'])
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('');
    expect(DEFAULT_AVATAR_COLOR).toBe(`#${hex}`);
  });
});

describe('button compositor layer isolation and animation stabilization', () => {
  const css = INDEX_CSS;

  it('isolates buttons to their own GPU compositing layer to prevent WebKit backing-sharing ghosting', () => {
    expect(css).toMatch(/:where\(button,\s*\[role="button"\]:not\(svg \*\)\)\s*\{[^}]*isolation:\s*isolate/);
    expect(css).toMatch(/:where\(button,\s*\[role="button"\]:not\(svg \*\)\)\s*\{[^}]*backface-visibility:\s*hidden/);
    expect(css).toMatch(/:where\(button,\s*\[role="button"\]:not\(svg \*\)\)\s*\{[^}]*transform:\s*translateZ\(0\)/);
  });

  it('stabilizes .animate-spin on its own compositor layer with will-change and backface-visibility', () => {
    expect(css).toMatch(/\.animate-spin\s*\{[^}]*backface-visibility:\s*hidden/);
    expect(css).toMatch(/\.animate-spin\s*\{[^}]*transform:\s*translateZ\(0\)/);
    expect(css).toMatch(/\.animate-spin\s*\{[^}]*will-change:\s*transform/);
  });

  it('does not transition opacity on themed buttons to avoid intermediate compositor fading artifacts', () => {
    // html[data-port-theme] button transition must not include opacity
    const match = css.match(/html\[data-port-theme\]\s+button,[^{]*\{[^}]*transition:[^;]+;/);
    expect(match).toBeTruthy();
    expect(match[0]).not.toContain('opacity');
  });
});

describe('button vocabulary (.port-btn*) contrast across all themes', () => {
  const entries = Object.values(THEMES);
  const css = INDEX_CSS;

  it('defines .port-btn with its four variants, .port-studio-btn alias, and 2.75rem coarse-pointer target', () => {
    expect(css).toMatch(/\.port-btn,\s*\.port-studio-btn\s*\{/);
    expect(css).toMatch(/\.port-btn-primary,\s*\.port-studio-btn-primary\s*\{[^}]*color:\s*rgb\(var\(--port-on-accent\)\)/);
    expect(css).toMatch(/\.port-btn-secondary\s*\{[^}]*color:\s*rgb\(var\(--port-text\)\)/);
    expect(css).toMatch(/\.port-btn-secondary:hover[^{]*\{[^}]*background-color:\s*var\(--port-hover-bg\)/);
    expect(css).toMatch(/\.port-btn-tint\s*\{[^}]*color:\s*rgb\(var\(--port-accent-text\)\)/);
    expect(css).toMatch(/\.port-btn-danger\s*\{[^}]*color:\s*rgb\(var\(--port-error-text\)\)/);
    expect(css).toMatch(/@media\s*\(pointer:\s*coarse\)\s*\{\s*\.port-btn,\s*\.port-studio-btn\s*\{[^}]*min-height:\s*2\.75rem/);
  });

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: defines --port-on-accent and clears WCAG AA (>=4.5:1) on primary, secondary, tint and danger buttons',
    (_id, theme) => {
      expect(theme.colors['--port-on-accent']).toBeTruthy();

      const page = parseRgb(theme.colors['--port-bg']);
      const card = parseRgb(theme.colors['--port-card']);
      const minCard = minimumCardSurface(theme);
      const surfaces = [
        ['page', page],
        ['card', card],
        ['minCard', minCard],
      ];

      const accent = parseRgb(theme.colors['--port-accent']);
      const onAccent = parseRgb(theme.colors['--port-on-accent']);
      const accentText = parseRgb(theme.colors['--port-accent-text']);
      const error = parseRgb(theme.colors['--port-error']);
      const errorText = parseRgb(theme.colors['--port-error-text']);
      const text = parseRgb(theme.colors['--port-text']);

      // Primary at rest (solid accent) and hover (88% accent mixed with black so day themes stay AA)
      expect(contrastRatio(onAccent, accent), 'primary rest').toBeGreaterThanOrEqual(AA_SMALL_TEXT);
      expect(
        contrastRatio(onAccent, blendOver(accent, 0.88, [0, 0, 0])),
        'primary hover',
      ).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
      for (const [label, surface] of surfaces) {

        // Secondary: --port-text on rgb(--port-bg / 0.55) at rest and --port-hover-bg on hover
        expect(
          contrastRatio(text, blendOver(page, 0.55, surface)),
          `secondary on ${label}`,
        ).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
        for (const [stopIndex, stop] of resolveCssColorStops(theme, '--port-hover-bg').entries()) {
          expect(
            contrastRatio(text, blendOver(stop.rgb, stop.alpha, surface)),
            `secondary hover (--port-hover-bg[${stopIndex}]) on ${label}`,
          ).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
        }

        // Tint: --port-accent-text on rgb(--port-accent / 0.15) and hover (0.24)
        for (const alpha of [0.15, 0.24]) {
          expect(
            contrastRatio(accentText, blendOver(accent, alpha, surface)),
            `tint (${alpha}) on ${label}`,
          ).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
        }

        // Danger: --port-error-text on rgb(--port-error / 0.16) and hover (0.26)
        for (const alpha of [0.16, 0.26]) {
          expect(
            contrastRatio(errorText, blendOver(error, alpha, surface)),
            `danger (${alpha}) on ${label}`,
          ).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
        }
      }
    },
  );
});

describe('default kestrel-neon CSS fallback in index.css', () => {
  const css = INDEX_CSS;

  it('declares every kestrel-neon color and token identically so fresh cold boot has zero flash', () => {
    const match = css.match(/html\[data-port-theme="kestrel-neon"\]\s*\{([^}]+)\}/);
    expect(match).toBeTruthy();
    const cssVars = Object.fromEntries(
      [...match[1].matchAll(/(--port-[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
    );
    const kestrel = THEMES[DEFAULT_THEME_ID];
    for (const [prop, value] of Object.entries({ ...kestrel.colors, ...kestrel.tokens })) {
      expect(cssVars[prop], prop).toBe(value);
    }
  });
});

describe('theme manifest, token ownership, and lazy sheets', () => {
  const stylesDir = join(THEMES_DIR, '..', 'styles', 'themes');
  const REQUIRED_TOKEN_VARS = [
    '--port-radius-sm', '--port-radius-md', '--port-radius-lg', '--port-radius-xl', '--port-radius-pill',
    '--port-font-ui', '--port-font-display', '--port-font-mono',
    '--port-shadow-card', '--port-shadow-elevated', '--port-shadow-interactive',
    '--port-backdrop-filter', '--port-body-gradient', '--port-body-texture', '--port-body-size',
    '--port-body-overlay-opacity', '--port-app-backdrop', '--port-sidebar-bg', '--port-input-bg',
    '--port-control-bg', '--port-control-bg-hover', '--port-control-border', '--port-active-bg',
    '--port-hover-bg', '--port-terminal-bg', '--port-terminal-text',
    '--port-chart-1', '--port-chart-2', '--port-chart-3', '--port-chart-4', '--port-chart-grid',
    '--port-bg-alpha', '--port-card-alpha', '--port-border-alpha', '--port-border-style',
    '--port-motion-fast', '--port-motion-medium', '--port-motion-slow',
  ];
  const FX_TOKEN_OWNERS = [
    ['--port-fx-scanline-', ['scanlines']],
    ['--port-fx-overlay-', ['scanlines', 'vignette']],
    ['--port-fx-vignette-', ['vignette']],
    ['--port-fx-sweep-', ['sweep']],
    ['--port-fx-grid-floor-', ['grid-floor']],
    ['--port-fx-glitch-', ['glitch']],
    ['--port-fx-aurora-', ['aurora']],
    ['--port-fx-grain-', ['grain']],
  ];

  it('validates manifest metadata, required tokens, and fx token ownership', () => {
    expect(THEME_IDS).toContain(DEFAULT_THEME_ID);
    const labels = new Set();
    for (const id of THEME_IDS) {
      const theme = THEMES[id];
      expect(theme.id).toBe(id);
      expect(labels.has(theme.label), `${id} label is duplicated`).toBe(false);
      labels.add(theme.label);
      expect(theme.concept?.length).toBeGreaterThan(20);
      expect(theme.family).toBeTruthy();
      expect(theme.density).toBeTruthy();
      expect(theme.accent?.startsWith('#')).toBe(true);
      expect(theme.swatches?.length).toBeGreaterThanOrEqual(4);

      const effects = theme.effects ?? [];
      expect(effects.includes('aurora') && effects.includes('grid-floor'), id).toBe(false);
      for (const token of Object.keys(theme.tokens ?? {})) {
        if (!token.startsWith('--port-fx-')) continue;
        const owner = FX_TOKEN_OWNERS.find(([prefix]) => token.startsWith(prefix));
        expect(owner, `${id} declares ${token}, which no effect reads`).toBeTruthy();
        expect(owner[1].some((effect) => effects.includes(effect)), `${id} declares ${token} without listing ${owner[1].join(' or ')}`).toBe(true);
      }
      for (const varName of REQUIRED_TOKEN_VARS) {
        expect(theme.tokens[varName], `${id} is missing token ${varName}`).toBeTruthy();
      }
    }
  });

  it('resolves legacy aliases to registered themes', () => {
    for (const [legacyId, nextId] of Object.entries(LEGACY_THEME_ALIASES)) {
      expect(THEMES[nextId]).toBeTruthy();
      expect(normalizeThemeId(legacyId)).toBe(nextId);
      expect(getTheme(legacyId).id).toBe(nextId);
    }
  });

  it('keeps lazy theme sheets in sync with non-classic, non-default families', () => {
    const lazySheets = readdirSync(stylesDir);
    const families = new Set(Object.values(THEMES).map((theme) => theme.family));
    families.delete('classic');
    families.delete(THEMES[DEFAULT_THEME_ID].family);
    const sheetNames = [...families, 'day'];
    expect([...lazySheets].sort()).toEqual(sheetNames.map((name) => `${name}.css`).sort());
    // Iterating entries returned by readdirSync lets testMemo prove every read stays inside stylesDir.
    for (const filename of lazySheets) {
      const name = filename.replace(/\.css$/, '');
      const sheet = readFileSync(join(stylesDir, filename), 'utf8');
      const scopedSelectors = name === 'day'
        ? ['data-port-theme-mode="day"']
        : [
            `data-port-theme-family="${name}"`,
            ...Object.values(THEMES).filter((theme) => theme.family === name).map((theme) => `data-port-theme="${theme.id}"`),
          ];
      expect(scopedSelectors.some((selector) => sheet.includes(selector)), filename).toBe(true);
    }
    expect(INDEX_CSS).not.toContain('data-port-theme-mode="day"');
  });
});

// #24279: shell radius/hover-wash rules must stay scoped to the app shell's own
// landmarks; a bare `header`/`aside nav` selector wipes the solid fill of
// primary buttons in every page `<header>` on hover and flattens pill controls.
describe('shell nav hover/radius scoping in index.css', () => {
  const css = INDEX_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*(?:--port-hover-bg|--port-radius-lg)[^{}]*\}/g)]
    // Split on top-level commas only: `:is(a, button)` carries its own comma.
    .flatMap((match) => match[1].split(/,(?![^(]*\))/))
    .map((selector) => selector.trim().replace(/^html\[data-port-theme\]\s+/, ''));

  it('declares no bare header/aside-nav button hover or radius rule', () => {
    const bare = selectors.filter((selector) => /^(?:header|aside nav)\b/.test(selector));
    expect(bare).toEqual([]);
  });

  it('still themes the shell topbar and sidebar nav controls', () => {
    expect(selectors).toContain('.port-app-topbar :is(a, button):hover');
    expect(selectors).toContain('.port-app-sidebar nav :is(a, button):hover');
  });
});

describe('form control border contrast and cascade', () => {
  const entries = Object.values(THEMES);
  const css = INDEX_CSS;
  const rawIndexCss = readFileSync(join(THEMES_DIR, '..', 'index.css'), 'utf8');

  const parseControlBorder = (theme) => {
    const raw = theme.tokens['--port-control-border'];
    const resolved = raw.replace(
      /var\((--port-[a-z0-9-]+)\)/g,
      (_match, token) => theme.colors[token] ?? theme.tokens[token] ?? '',
    );
    const match = resolved.match(/rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([\d.]+))?\s*\)/);
    expect(match, `--port-control-border not parseable in ${theme.id}: ${raw}`).toBeTruthy();
    const [, r, g, b, alphaText] = match;
    return {
      rgb: [r, g, b].map(Number),
      alpha: alphaText === undefined ? 1 : Number(alphaText),
    };
  };

  it('has both day and night themes (guards the contrast loop from vacuously passing)', () => {
    expect(entries).toHaveLength(12);
    expect(entries.some((theme) => theme.mode === 'day')).toBe(true);
    expect(entries.some((theme) => theme.mode === 'night')).toBe(true);
  });

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: --port-control-border clears 3:1 non-text contrast against page, card, minimum card, and input surfaces',
    (_id, theme) => {
      const { rgb, alpha } = parseControlBorder(theme);
      const surfaces = {
        page: parseRgb(theme.colors['--port-bg']),
        card: parseRgb(theme.colors['--port-card']),
        minCard: minimumCardSurface(theme),
        input: inputSurface(theme),
      };
      for (const [label, surface] of Object.entries(surfaces)) {
        const composited = blendOver(rgb, alpha, surface);
        const ratio = contrastRatio(composited, surface);
        expect(ratio, `--port-control-border vs ${label} in ${theme.id}`).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST);
      }
    },
  );

  it('does not force border-color with !important on themed form controls in index.css', () => {
    expect(rawIndexCss).not.toMatch(
      /html\[data-port-theme\]\s+input,\s*html\[data-port-theme\]\s+textarea,\s*html\[data-port-theme\]\s+select\s*\{[^}]*border-color:[^;]*!important/,
    );
    expect(rawIndexCss).toMatch(
      /@layer\s+base\s*\{\s*html\[data-port-theme\]\s+:where\(input,\s*textarea,\s*select\)\s*\{\s*border-color:\s*var\(--port-control-border\);/,
    );
  });

  it('preserves the transparent overlay exception for textarea.port-code-overlay', () => {
    const match = css.match(/textarea\.port-code-overlay\s*\{([^}]+)\}/);
    expect(match).toBeTruthy();
    expect(match[1]).toContain('background: transparent !important');
    expect(match[1]).toContain('border: 0 !important');
  });

  it('excludes form controls from the unlayered !important .border-port-border alias', () => {
    expect(css).toContain('html[data-port-theme] .border-port-border:not(input, textarea, select)');
  });
});

describe('black-ice-terminal heading color rule', () => {
  it('does not override .text-lg through .text-3xl so text-port-on-accent stays readable', () => {
    const terminalCss = readFileSync(
      join(import.meta.dirname, '..', 'styles', 'themes', 'terminal.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = terminalCss.match(/html\[data-port-theme="black-ice-terminal"\]\s*:is\(([^)]+)\)\s*\{[^}]*color:\s*rgb\(var\(--port-text\)\)/);
    expect(rule).toBeTruthy();
    for (const cls of ['.text-lg', '.text-xl', '.text-2xl', '.text-3xl']) {
      expect(rule[1]).not.toContain(cls);
    }
  });
});

describe('dock splitter contrast and forced-colors coverage', () => {
  const dockCss = readFileSync(
    join(THEMES_DIR, '..', 'styles', 'dock.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');

  const extractForcedColorsBlocks = (source) => {
    const clean = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const blocks = [];
    const mediaRe = /@media\s*\(\s*forced-colors\s*:\s*active\s*\)\s*\{/g;
    for (const match of clean.matchAll(mediaRe)) {
      let depth = 1;
      let cursor = match.index + match[0].length;
      const start = cursor;
      while (cursor < clean.length && depth > 0) {
        if (clean[cursor] === '{') depth += 1;
        else if (clean[cursor] === '}') depth -= 1;
        cursor += 1;
      }
      blocks.push(clean.slice(start, cursor - 1));
    }
    return blocks.join('\n');
  };

  it('styles .port-dock-splitter-grip with --port-control-border and no sub-1 opacity', () => {
    const gripMatch = dockCss.match(/\.port-dock-splitter-grip\s*\{([^}]+)\}/);
    expect(gripMatch, '.port-dock-splitter-grip rule not found in dock.css').toBeTruthy();
    const body = gripMatch[1];
    expect(body).toContain('background-color: var(--port-control-border)');
    const opacityMatch = body.match(/opacity\s*:\s*([\d.]+)/);
    if (opacityMatch) {
      expect(Number(opacityMatch[1])).toBeGreaterThanOrEqual(1);
    }
    expect(body).not.toMatch(/opacity\s*:\s*0?\.\d+/);
  });

  it('covers dock splitters, active tabs, tab indicators, and toggle switches in @media (forced-colors: active)', () => {
    const forcedColorsCss = extractForcedColorsBlocks(INDEX_CSS);
    expect(forcedColorsCss).toBeTruthy();

    // Dock splitter grip at rest and on hover/focus/drag
    expect(forcedColorsCss).toMatch(/\.port-dock-splitter-grip\s*\{[^}]*background-color:\s*ButtonText/s);
    expect(forcedColorsCss).toMatch(/\.port-dock-splitter-grip\s*\{[^}]*border:\s*1px\s+solid\s+ButtonText/s);
    expect(forcedColorsCss).toMatch(
      /\.port-dock-splitter:hover\s+\.port-dock-splitter-grip,\s*\.port-dock-splitter:focus-visible\s+\.port-dock-splitter-grip,\s*\.port-dock-splitter\[data-dragging="true"\]\s+\.port-dock-splitter-grip\s*\{[^}]*background-color:\s*Highlight[^}]*border-color:\s*Highlight/s,
    );

    // Active dock tab bar and drag insertion indicator
    expect(forcedColorsCss).toMatch(/\.port-dock-tab\[aria-selected="true"\]::after\s*\{[^}]*border-bottom:\s*2px\s+solid\s+Highlight/s);
    expect(forcedColorsCss).toMatch(/\.port-dock-tab-indicator\s*\{[^}]*border-left:\s*2px\s+solid\s+Highlight/s);

    // ToggleSwitch track and knob off/on states
    expect(forcedColorsCss).toMatch(/\.port-toggle-track\s*\{[^}]*border:\s*2px\s+solid\s+ButtonText/s);
    expect(forcedColorsCss).toMatch(/\.port-toggle-track\[data-checked="true"\]\s*\{[^}]*border-color:\s*Highlight[^}]*background-color:\s*Highlight/s);
    expect(forcedColorsCss).toMatch(/\.port-toggle-knob\s*\{[^}]*border:\s*2px\s+solid\s+ButtonText[^}]*background-color:\s*ButtonText/s);
    expect(forcedColorsCss).toMatch(/\.port-toggle-knob\[data-checked="true"\]\s*\{[^}]*border-color:\s*HighlightText[^}]*background-color:\s*HighlightText/s);
  });
});

describe('toggle switch non-text contrast and forced-colors contract', () => {
  const entries = Object.values(THEMES);
  const rawIndexCss = readFileSync(join(THEMES_DIR, '..', 'index.css'), 'utf8');
  const toggleSwitchSource = readFileSync(join(THEMES_DIR, '..', 'components', 'ToggleSwitch.jsx'), 'utf8');
  const NIGHT_OFF_TRACK = [75, 85, 99];
  const WHITE = [255, 255, 255];

  const parseControlBorder = (theme) => {
    const raw = theme.tokens['--port-control-border'];
    const resolved = raw.replace(
      /var\((--port-[a-z0-9-]+)\)/g,
      (_match, token) => theme.colors[token] ?? theme.tokens[token] ?? '',
    );
    const match = resolved.match(/rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([\d.]+))?\s*\)/);
    expect(match, `--port-control-border not parseable in ${theme.id}: ${raw}`).toBeTruthy();
    const [, r, g, b, alphaText] = match;
    return {
      rgb: [r, g, b].map(Number),
      alpha: alphaText === undefined ? 1 : Number(alphaText),
    };
  };

  it.each(entries.map((theme) => [theme.id, theme]))(
    '%s: toggle on-state knob, off-state knob, and off-track border clear 3:1 non-text contrast',
    (_id, theme) => {
      const page = parseRgb(theme.colors['--port-bg']);
      const card = parseRgb(theme.colors['--port-card']);
      const minCard = minimumCardSurface(theme);

      // 1. On-state knob (--port-on-*) vs filled semantic track
      for (const [fillToken, inkToken] of FILLED_CONTROL_PAIRS) {
        const ratio = contrastRatio(parseRgb(theme.colors[inkToken]), parseRgb(theme.colors[fillToken]));
        expect(ratio, `on knob ${inkToken} vs ${fillToken} in ${theme.id}`).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST);
      }

      // 2. Off-state knob vs off-state track over card, minCard, and page surfaces
      const offKnob = theme.mode === 'day' ? card : WHITE;
      const muted = parseRgb(theme.colors['--port-text-muted']);
      const offTracks = theme.mode === 'day'
        ? {
            card: blendOver(muted, 0.7, card),
            minCard: blendOver(muted, 0.7, minCard),
            page: blendOver(muted, 0.7, page),
          }
        : { night: NIGHT_OFF_TRACK };
      for (const [surfaceLabel, track] of Object.entries(offTracks)) {
        const ratio = contrastRatio(offKnob, track);
        expect(ratio, `off knob vs off track (${surfaceLabel}) in ${theme.id}`).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST);
      }

      // 3. Off-state track border (--port-control-border) vs card, minCard, and page surfaces
      const { rgb, alpha } = parseControlBorder(theme);
      for (const [label, surface] of Object.entries({ card, minCard, page })) {
        const composited = blendOver(rgb, alpha, surface);
        const ratio = contrastRatio(composited, surface);
        expect(ratio, `off track border vs ${label} in ${theme.id}`).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST);
      }
    },
  );

  it('wires ToggleSwitch to .port-toggle-track and .port-toggle-knob with forced-colors outlines', () => {
    const dayCss = readFileSync(join(THEMES_DIR, '..', 'styles', 'themes', 'day.css'), 'utf8');
    expect(toggleSwitchSource).toContain('port-toggle-track');
    expect(toggleSwitchSource).toContain('port-toggle-knob');
    expect(toggleSwitchSource).not.toContain('bg-white');
    expect(toggleSwitchSource).not.toContain('border-port-border/60');

    expect(rawIndexCss).toMatch(/\.port-toggle-track\s*\{[^}]*border-color:\s*var\(--port-control-border\)/);
    expect(rawIndexCss).toMatch(/\.port-toggle-knob\s*\{[^}]*border:\s*1px solid transparent/);
    expect(dayCss).toMatch(
      /html\[data-port-theme-mode="day"\]\s+\.port-toggle-track-off\s+\.port-toggle-knob\s*\{[^}]*background-color:\s*rgb\(var\(--port-card\)\)/,
    );
    for (const suffix of ['accent', 'accent-2', 'success', 'warning', 'error']) {
      expect(rawIndexCss).toMatch(
        new RegExp(`\\.bg-port-${suffix}\\s*>\\s*\\.port-toggle-knob\\s*\\{[^}]*background-color:\\s*rgb\\(var\\(--port-on-${suffix}\\)\\)`),
      );
    }
    expect(rawIndexCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.port-toggle-track\s*\{[^}]*border:\s*2px\s+solid\s+ButtonText/,
    );
    expect(rawIndexCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.port-toggle-knob\s*\{[^}]*border:\s*2px\s+solid\s+ButtonText/,
    );
  });
});
