// @vitest-environment node
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as lucide from 'lucide-react';
import { describe, expect, it } from 'vitest';

import * as owned from './index.js';

// Every prop shape call sites pass, plus the edge cases lucide's own attribute
// rules branch on (null/empty overrides, the accessible-prop test, explicit
// width/height, duplicate and padded class tokens, children).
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

describe('owned icon module', () => {
  const names = Object.keys(owned);

  it('exports an icon for every name it was vendored for', () => {
    expect(names.length).toBeGreaterThan(400);
  });

  it.each(names)('%s renders the same markup as lucide-react', (name) => {
    expect(lucide[name], `${name} is not a lucide-react export`).toBeDefined();
    for (const props of PROP_CASES) {
      expect(render(owned[name], props)).toBe(render(lucide[name], props));
    }
  });
});
