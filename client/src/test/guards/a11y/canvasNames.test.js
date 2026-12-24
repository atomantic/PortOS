/** Every <canvas> and <ThreeCanvas> must expose an accessible name + role or be explicitly hidden from assistive technology (WCAG 2.2 SC 1.1.1). */
import { describe, it, expect } from 'vitest';
import { trackedJsxFiles, maskedSourceOf, rawSourceOf, forEachOpeningTag, lineOf } from '../../a11yScanCore.js';
import {
  attributeValue,
  normalizedAttributeValue,
  isHiddenFromAccessibility,
  hasUsableAccessibleNameAttribute,
  isUsableLabelAttributeValue,
} from '../../a11yScanNames.js';

// Canvas primitives and the ThreeCanvas test stand-in own and spread their own
// computed accessibility prop objects onto their inner <canvas>.
const CANVAS_PRIMITIVE_FILES = new Set([
  'src/lib/three/canvas.jsx',
  'src/components/greebles/GreebleCanvas.jsx',
  'src/test/sceneHostCanvas.jsx',
]);

const BARE_DECORATIVE_PROP = /(?:^|\s)decorative(?=\s|\/|>)/;

const isDecorativeProp = (tag) => {
  if (BARE_DECORATIVE_PROP.test(tag)) return true;
  const raw = attributeValue(tag, 'decorative');
  if (raw === null) return false;
  const norm = normalizedAttributeValue(raw);
  return Boolean(norm) && !/^(?:false|null|undefined|0)$/i.test(norm);
};

const hasHiddenAncestor = (node) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.tag && isHiddenFromAccessibility(parent.tag)) return true;
  }
  return false;
};

const canvasOffenders = (src) => {
  const out = [];

  for (const node of forEachOpeningTag(src, 'canvas')) {
    if (isHiddenFromAccessibility(node.tag) || hasHiddenAncestor(node)) continue;
    const role = normalizedAttributeValue(attributeValue(node.tag, 'role'))?.toLowerCase() ?? null;
    if (role === 'presentation' || role === 'none') continue;
    const hasName = hasUsableAccessibleNameAttribute(node.tag, 'aria-label')
      || hasUsableAccessibleNameAttribute(node.tag, 'aria-labelledby');
    const hasRole = isUsableLabelAttributeValue(role);
    if (!hasRole) out.push(`${lineOf(src, node.index)}: <canvas> has no role=`);
    if (!hasName) out.push(`${lineOf(src, node.index)}: <canvas> has no accessible name (aria-label/aria-labelledby) or aria-hidden="true"`);
  }

  for (const node of forEachOpeningTag(src, 'ThreeCanvas')) {
    if (isHiddenFromAccessibility(node.tag) || isDecorativeProp(node.tag) || hasHiddenAncestor(node)) continue;
    const canvasRoleAttr = attributeValue(node.tag, 'canvasRole');
    if (canvasRoleAttr !== null && !isUsableLabelAttributeValue(normalizedAttributeValue(canvasRoleAttr))) {
      out.push(`${lineOf(src, node.index)}: <ThreeCanvas> has an empty or invalid canvasRole=`);
    }
    const hasName = hasUsableAccessibleNameAttribute(node.tag, 'ariaLabel')
      || hasUsableAccessibleNameAttribute(node.tag, 'ariaLabelledBy')
      || hasUsableAccessibleNameAttribute(node.tag, 'aria-label')
      || hasUsableAccessibleNameAttribute(node.tag, 'aria-labelledby');
    if (!hasName) {
      out.push(`${lineOf(src, node.index)}: <ThreeCanvas> has no accessible name (ariaLabel/ariaLabelledBy) or decorative prop`);
    }
  }

  return out;
};

describe('a11y conventions: canvas and ThreeCanvas names', () => {
  it('probe: rejects unnamed or role-less <canvas> and unnamed <ThreeCanvas>, accepts named and hidden elements', () => {
    expect(canvasOffenders('<canvas ref={ref} />')).toHaveLength(2);
    expect(canvasOffenders('<canvas aria-label="Chart" />')).toHaveLength(1);
    expect(canvasOffenders('<canvas role="img" />')).toHaveLength(1);
    expect(canvasOffenders('<canvas role="img" aria-label="Sprite preview" />')).toEqual([]);
    expect(canvasOffenders('<canvas role="application" aria-labelledby="graph-title" />')).toEqual([]);
    expect(canvasOffenders('<canvas aria-hidden="true" />')).toEqual([]);
    expect(canvasOffenders('<canvas role="presentation" />')).toEqual([]);
    expect(canvasOffenders('<div aria-hidden="true"><canvas ref={ref} /></div>')).toEqual([]);

    expect(canvasOffenders('<ThreeCanvas />')).toHaveLength(1);
    expect(canvasOffenders('<ThreeCanvas decorative={false} />')).toHaveLength(1);
    expect(canvasOffenders('<ThreeCanvas ariaLabel="3D viewer" canvasRole="" />')).toHaveLength(1);
    expect(canvasOffenders('<ThreeCanvas decorative />')).toEqual([]);
    expect(canvasOffenders('<ThreeCanvas decorative={true} />')).toEqual([]);
    expect(canvasOffenders('<ThreeCanvas ariaLabel="3D model viewer" />')).toEqual([]);
    expect(canvasOffenders('<ThreeCanvas ariaLabelledBy="viewer-heading" />')).toEqual([]);
    expect(canvasOffenders('<ThreeCanvas aria-hidden="true" />')).toEqual([]);
  });

  it('names or explicitly hides every <canvas> and <ThreeCanvas> in client markup', () => {
    const offenders = [];
    for (const file of trackedJsxFiles()) {
      if (CANVAS_PRIMITIVE_FILES.has(file)) continue;
      const raw = rawSourceOf(file);
      if (!raw.includes('<canvas') && !raw.includes('<ThreeCanvas')) continue;
      for (const o of canvasOffenders(maskedSourceOf(file))) offenders.push(`${file}:${o}`);
    }
    expect(offenders, 'Provide role + aria-label/aria-labelledby (or ariaLabel/decorative on ThreeCanvas) or aria-hidden="true" for decorative canvases').toEqual([]);
  });
});
