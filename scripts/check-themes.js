import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_THEME_ID,
  LEGACY_THEME_ALIASES,
  THEME_EFFECTS,
  THEME_IDS,
  THEMES,
  getTheme,
  normalizeThemeId,
} from '../client/src/themes/portosThemes.js';
import { isPlainObject } from '../server/lib/objects.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');

const REQUIRED_COLOR_VARS = [
  '--port-bg',
  '--port-card',
  '--port-border',
  '--port-accent',
  '--port-accent-2',
  '--port-accent-text',
  '--port-accent-2-text',
  '--port-success',
  '--port-success-text',
  '--port-warning',
  '--port-warning-text',
  '--port-error',
  '--port-error-text',
  '--port-on-accent',
  '--port-on-accent-2',
  '--port-on-success',
  '--port-on-warning',
  '--port-on-error',
  '--port-text',
  '--port-text-muted',
  '--port-text-subtle',
  '--port-control-text',
  '--port-focus-ring',
];

const REQUIRED_TOKEN_VARS = [
  '--port-radius-sm',
  '--port-radius-md',
  '--port-radius-lg',
  '--port-radius-xl',
  '--port-radius-pill',
  '--port-font-ui',
  '--port-font-display',
  '--port-font-mono',
  '--port-shadow-card',
  '--port-shadow-elevated',
  '--port-shadow-interactive',
  '--port-backdrop-filter',
  '--port-body-gradient',
  '--port-body-texture',
  '--port-body-size',
  '--port-body-overlay-opacity',
  '--port-app-backdrop',
  '--port-sidebar-bg',
  '--port-input-bg',
  '--port-control-bg',
  '--port-control-bg-hover',
  '--port-control-border',
  '--port-active-bg',
  '--port-hover-bg',
  '--port-terminal-bg',
  '--port-terminal-text',
  '--port-chart-1',
  '--port-chart-2',
  '--port-chart-3',
  '--port-chart-4',
  '--port-chart-grid',
  '--port-bg-alpha',
  '--port-card-alpha',
  '--port-border-alpha',
  '--port-border-style',
  '--port-motion-fast',
  '--port-motion-medium',
  '--port-motion-slow',
];

// --port-fx-* token prefix → the effect(s) that read it.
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

function assertRgbChannels(value, themeId, varName) {
  assert(typeof value === 'string', `${themeId} ${varName} must be a string`);
  assert(/^\d{1,3} \d{1,3} \d{1,3}$/.test(value), `${themeId} ${varName} must be RGB channels`);
  for (const channel of value.split(' ').map(Number)) {
    assert(channel >= 0 && channel <= 255, `${themeId} ${varName} has out-of-range channel ${channel}`);
  }
}

async function main() {
  assert(THEME_IDS.includes(DEFAULT_THEME_ID), 'DEFAULT_THEME_ID is not registered');
  assert(THEME_IDS.length >= 4, 'Expected classic plus at least three concept themes');

  const labels = new Set();
  for (const id of THEME_IDS) {
    const theme = THEMES[id];
    assert(theme.id === id, `${id} manifest id mismatch`);
    assert(!labels.has(theme.label), `${id} label is duplicated`);
    labels.add(theme.label);
    assert(theme.concept?.length > 20, `${id} needs a concept statement`);
    assert(theme.family, `${id} needs a family`);
    assert(theme.density, `${id} needs a density`);
    assert(theme.accent?.startsWith('#'), `${id} needs a hex accent`);
    assert(Array.isArray(theme.swatches) && theme.swatches.length >= 4, `${id} needs at least four swatches`);

    const effects = theme.effects ?? [];
    for (const effect of effects) {
      assert(THEME_EFFECTS.includes(effect), `${id} lists unknown effect ${effect}`);
    }
    // `aurora` and `grid-floor` are both below-content full-screen layers at the
    // same depth, so listing both stacks them and washes the grid out. Documented
    // in index.css and asserted here so it can't drift.
    assert(
      !(effects.includes('aurora') && effects.includes('grid-floor')),
      `${id} lists both aurora and grid-floor — they occupy the same below-content depth`,
    );
    // A --port-fx-* token tunes exactly one effect (the overlay tokens tune the
    // two overlay effects); declaring one for an effect the theme does not list
    // would silently paint nothing.
    for (const token of Object.keys(theme.tokens ?? {})) {
      const owner = FX_TOKEN_OWNERS.find(([prefix]) => token.startsWith(prefix));
      if (!token.startsWith('--port-fx-')) continue;
      assert(owner, `${id} declares ${token}, which no effect reads`);
      assert(owner[1].some((effect) => effects.includes(effect)), `${id} declares ${token} without listing ${owner[1].join(' or ')}`);
    }

    assert(isPlainObject(theme.colors), `${id} colors must be a plain object`);
    assert(isPlainObject(theme.tokens), `${id} tokens must be a plain object`);

    for (const varName of REQUIRED_COLOR_VARS) {
      assertRgbChannels(theme.colors[varName], id, varName);
    }
    for (const varName of REQUIRED_TOKEN_VARS) {
      assert(theme.tokens[varName], `${id} is missing token ${varName}`);
    }
  }

  for (const [legacyId, nextId] of Object.entries(LEGACY_THEME_ALIASES)) {
    assert(THEMES[nextId], `Legacy alias ${legacyId} points to unknown theme ${nextId}`);
    assert(normalizeThemeId(legacyId) === nextId, `Legacy alias ${legacyId} did not normalize`);
    assert(getTheme(legacyId).id === nextId, `getTheme(${legacyId}) did not return alias target`);
  }

  const css = await readFile(join(repoRoot, 'client/src/index.css'), 'utf8');
  assert(css.includes('data-port-theme'), 'index.css must include the theme runtime layer');
  for (const effect of THEME_EFFECTS) {
    assert(css.includes(`data-port-theme-effects~="${effect}"`), `index.css has no shared block for effect ${effect}`);
  }

  const stylesDir = join(repoRoot, 'client/src/styles/themes');
  const lazySheets = await readdir(stylesDir);
  const families = new Set(Object.values(THEMES).map(theme => theme.family));
  // Classic uses the shared rules; the Kestrel night fallback is eager and
  // Kestrel Dawn's extra rule belongs to the day sheet.
  families.delete('classic');
  families.delete(THEMES[DEFAULT_THEME_ID].family);
  const sheetNames = [...families, 'day'];
  assert.deepEqual(lazySheets.sort(), sheetNames.map(name => `${name}.css`).sort(), 'Unexpected lazy theme sheets');
  for (const name of sheetNames) {
    const sheet = await readFile(join(stylesDir, `${name}.css`), 'utf8');
    const scopedSelectors = name === 'day'
      ? ['data-port-theme-mode="day"']
      : [
          `data-port-theme-family="${name}"`,
          ...Object.values(THEMES).filter(theme => theme.family === name).map(theme => `data-port-theme="${theme.id}"`),
        ];
    assert(scopedSelectors.some(selector => sheet.includes(selector)), `${name}.css has no rules scoped to its themes`);
  }
  assert(!css.includes('data-port-theme-mode="day"'), 'Day overrides must stay out of index.css');

  console.log(`Theme contract OK: ${THEME_IDS.join(', ')}`);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
