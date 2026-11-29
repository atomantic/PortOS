// @vitest-environment node
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import * as owned from './index.js';
import fixture from './lucideMarkup.fixture.json';

// `lucideMarkup.fixture.json` holds, per icon, a SHA-256 prefix of the markup
// lucide-react rendered for it under every case below, recorded while that
// package was still installed. Changing a case or the factory's output fails
// every icon, so a missed default attribute cannot drift in. An icon vendored
// later has no entry; it is checked by review against lucide's source.
//
// The cases cover the prop shapes call sites pass and each branch of lucide's
// attribute rules: null and empty overrides, the accessible-prop test, explicit
// width over size, duplicate and padded class tokens, and children.
const PROP_CASES = [
  {},
  { size: 18, className: 'w-4 h-4 text-port-accent', strokeWidth: 1.5, color: '#ff0000', 'aria-label': 'Label' },
  { size: '1em', width: 10, className: '  lucide  shrink-0 shrink-0 ', style: { opacity: 0.5 } },
  { size: null, strokeWidth: null, color: '', className: undefined },
  { role: 'img' },
  { title: 'Tooltip' },
  { 'aria-hidden': false, 'data-testid': 'icon', fill: 'currentColor' },
  { 'aria-describedby': null, onClick: () => {} },
  { children: createElement('title', null, 'Inline title') },
];

const render = (Component, props) => renderToStaticMarkup(createElement(Component, props));
const markupHash = (Component) =>
  createHash('sha256').update(PROP_CASES.map((props) => render(Component, props)).join('\n')).digest('hex').slice(0, 16);

describe('owned icon module', () => {
  it('renders the exact lucide-react markup for default and caller props', () => {
    expect(render(owned.ChevronDown, {})).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-down" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>',
    );
    expect(render(owned.ChevronDown, PROP_CASES[1])).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ff0000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-down w-4 h-4 text-port-accent" aria-label="Label"><path d="m6 9 6 6 6-6"></path></svg>',
    );
    // Alias names render lucide's alias classes after the canonical one.
    expect(render(owned.AlertTriangle, { className: 'text-port-warning' })).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-triangle-exclamation-point lucide-alert-triangle lucide-triangle-alert text-port-warning" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"></path><path d="M12 9v4"></path><path d="M12 17h.01"></path></svg>',
    );
  });

  it.each(Object.entries(fixture.markupSha256))(`%s matches the markup lucide-react v${fixture.lucideReactVersion} rendered`, (name, expected) => {
    expect(owned[name], `${name} has a recorded lucide markup hash but is no longer exported; drop its entry`).toBeDefined();
    expect(markupHash(owned[name])).toBe(expected);
  });
});
