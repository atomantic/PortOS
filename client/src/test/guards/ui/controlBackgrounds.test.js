import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

import { readBundledCss } from '../../readBundledCss.js';

it('maps each used control background opacity to the corresponding theme color', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const css = readBundledCss(join(src, 'index.css'));
  const usedClasses = new Set([
    'hover:bg-port-border/40',
    'focus:bg-port-border/40',
    'hover:bg-port-border/60',
    'focus:bg-port-border/60',
  ]);

  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:[jt]sx?|html)$/.test(entry.name)) continue;
    const source = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    for (const [utility] of source.matchAll(/(?<![\w-])(?:(?:hover|focus):)?bg-port-border\/\d+(?![\w./-])/g)) {
      usedClasses.add(utility);
    }
  }

  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const missing = [...usedClasses].filter(utility => {
    const [, state, opacity] = utility.match(/^(?:(hover|focus):)?bg-port-border\/(\d+)$/);
    const selector = `html[data-port-theme] [class~="${utility}"]${state ? `:${state}` : ''}`;
    const color = state ? '--port-control-bg-hover' : '--port-control-bg';
    const declaration = `background: color-mix(in srgb, var(${color}) ${opacity}%, transparent) !important;`;
    return !rules.some(([, selectors, body]) =>
      selectors.split(',').some(value => value.trim() === selector) && body.includes(declaration));
  });

  expect(missing.sort(), 'Missing themed control background rules').toEqual([]);
});
