import { createElement, forwardRef } from 'react';

// Reproduces the markup lucide-react renders, attribute for attribute and in the
// same order, so swapping the package for this module changes no icon on screen
// and no `.lucide-<name>` selector a test or stylesheet relies on. The parity test
// next to this file pins that. Deliberately omitted (no PortOS call site uses
// them): lucide's context provider, `absoluteStrokeWidth`, `nonScalingStroke`.

const SVG_NS = 'http://www.w3.org/2000/svg';

// lucide treats an icon as accessible (so it drops `aria-hidden`) when it has
// children or any non-null `aria-*`, `role` or `title` prop.
const hasA11yProp = (props) =>
  Object.keys(props).some((prop) => (prop.startsWith('aria-') || prop === 'role' || prop === 'title') && props[prop] != null);

// Whitespace-separated class tokens, de-duplicated in first-seen order; a
// non-string `className` contributes nothing.
const mergeClasses = (base, className) => {
  const tokens = new Set(base);
  if (typeof className === 'string') {
    for (const token of className.split(/\s+/)) if (token) tokens.add(token);
  }
  return [...tokens].join(' ');
};

const toPascalCase = (name) => name.replace(/(?:^|-)([a-z0-9])/g, (_, ch) => ch.toUpperCase());

/** Builds a lucide-compatible icon component from one `iconNodes.js` entry. */
/* @__NO_SIDE_EFFECTS__ */
export function createIcon({ name, aliases = [], node }) {
  const iconClasses = ['lucide', `lucide-${name}`, ...aliases.map((alias) => `lucide-${alias}`)];
  const children = node.map(([tag, attrs]) => createElement(tag, attrs));
  const Icon = forwardRef(function IconSvg({ color, size, width, height, strokeWidth, className, children: extra, ...rest }, ref) {
    return createElement(
      'svg',
      {
        ref,
        xmlns: SVG_NS,
        width: width ?? size ?? 24,
        height: height ?? size ?? 24,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: color || 'currentColor',
        strokeWidth: strokeWidth ?? 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: mergeClasses(iconClasses, className),
        ...(extra || hasA11yProp(rest) ? {} : { 'aria-hidden': 'true' }),
        ...rest,
      },
      ...children,
      extra,
    );
  });
  Icon.displayName = toPascalCase(name);
  return Icon;
}
