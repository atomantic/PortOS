/**
 * Accessibility conventions:
 * 1. Form validation errors must be programmatically bound to their inputs via
 *    `FormField`'s `error` prop, `aria-invalid`, or `aria-describedby`
 *    (WCAG 2.2 SC 3.3.1 Error Identification & SC 1.3.1 Info and Relationships).
 * 2. Radio button sets (`<input type="radio">`) must be grouped inside a native
 *    `<fieldset>` or an element with `role="radiogroup"` (WCAG 2.2 SC 1.3.1).
 * 3. Interactive controls (`<button>`, `<a>`) must not be nested inside `<label>`
 *    (HTML content model / WCAG 2.2 SC 4.1.2).
 * Shared scanner: `src/test/a11yScan*.js`; rule overview in `a11yScanCore.js`.
 */
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { trackedJsxFiles, maskedSourceOf, forEachOpeningTag, lineOf } from '../../a11yScanCore.js';
import { maskComments, attributeValue, normalizedAttributeValue } from '../../a11yScanNames.js';
import {
  ERROR_TEXT_HOST_TAGS,
  guardExpressionBefore,
  guardsOnError,
  tagAttributes,
} from '../../a11yScanRules.js';

const FORM_CONTAINER_TAGS = new Set(['form', 'fieldset']);
const FORM_CONTROL_TAGS = new Set(['input', 'select', 'textarea', 'LimitedTextarea']);
const INTERACTIVE_LABEL_CHILD_TAGS = new Set(['button', 'a']);

function isFormValidationGuard(expression) {
  if (!expression) return false;
  return guardsOnError(expression) || /^!\s*valid[A-Z_]/i.test(expression) || /\binvalid\b/i.test(expression);
}

function hasFormErrorBinding(nodes) {
  for (const node of nodes) {
    if (!node.tag) continue;
    const { names } = tagAttributes(node.tag);
    if (node.name === 'FormField' && names.has('error')) return true;
    if (names.has('aria-invalid') || names.has('aria-describedby')) return true;
  }
  return false;
}

function unboundFormErrorNodes(src) {
  if (!src.includes('<form') && !src.includes('<fieldset')) return [];
  const nodes = [...forEachOpeningTag(src)];
  if (!nodes.some((node) => FORM_CONTROL_TAGS.has(node.name))) return [];
  if (hasFormErrorBinding(nodes)) return [];

  const unbound = [];
  for (const node of nodes) {
    if (!ERROR_TEXT_HOST_TAGS.has(node.name) && node.name !== 'Banner' && node.name !== 'FormAlert') continue;
    const expression = guardExpressionBefore(src, node.index);
    if (!isFormValidationGuard(expression)) continue;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (FORM_CONTAINER_TAGS.has(parent.name)) {
        unbound.push(node);
        break;
      }
    }
  }
  return unbound;
}

function hasRadioGroupAncestor(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === 'fieldset') return true;
    if (parent.tag && normalizedAttributeValue(attributeValue(parent.tag, 'role')) === 'radiogroup') return true;
  }
  return false;
}

function ungroupedRadioNodes(src) {
  if (!src.includes('radio')) return [];
  const ungrouped = [];
  for (const node of forEachOpeningTag(src)) {
    if (node.name !== 'input') continue;
    if (normalizedAttributeValue(attributeValue(node.tag, 'type')) !== 'radio') continue;
    if (!hasRadioGroupAncestor(node)) ungrouped.push(node);
  }
  return ungrouped;
}

function isGroupedAtAllCallSites(componentName, files) {
  if (!/^[A-Z]/.test(componentName)) return false;
  let callSiteCount = 0;
  for (const file of files) {
    const src = maskedSourceOf(file);
    if (!src.includes(`<${componentName}`)) continue;
    for (const node of forEachOpeningTag(src)) {
      if (node.name !== componentName) continue;
      callSiteCount += 1;
      if (!hasRadioGroupAncestor(node)) return false;
    }
  }
  return callSiteCount > 0;
}

function interactiveInsideLabelNodes(src) {
  if (!src.includes('<label')) return [];
  const nested = [];
  for (const node of forEachOpeningTag(src)) {
    if (!INTERACTIVE_LABEL_CHILD_TAGS.has(node.name)) continue;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.name === 'label') {
        nested.push(node);
        break;
      }
    }
  }
  return nested;
}

describe('a11y conventions: formErrors', () => {
  it('flags form error renders without FormField error, aria-invalid, or aria-describedby', () => {
    const probe = (src) => unboundFormErrorNodes(src).map(({ index }) => lineOf(src, index));

    // Unlinked error inside <form> or <fieldset> is flagged.
    expect(probe('<form><input type="password" />{error && <div role="alert">{error}</div>}</form>')).toEqual([1]);
    expect(probe('<fieldset><input type="date" />{!validRange(s) && <p>Invalid range</p>}</fieldset>')).toEqual([1]);
    expect(probe('<form><textarea />{submitError && <Banner tone="error">{submitError}</Banner>}</form>')).toEqual([1]);
    expect(probe('<form><input />{error && <FormAlert>{error}</FormAlert>}</form>')).toEqual([1]);

    // Programmatic bindings via FormField `error`, `aria-invalid`, or `aria-describedby` pass.
    expect(probe('<form><FormField label="Password" error={error}><input type="password" /></FormField></form>')).toEqual([]);
    expect(probe('<form><input aria-invalid={Boolean(error)} />{error && <p role="alert">{error}</p>}</form>')).toEqual([]);
    expect(probe('<fieldset><input aria-describedby="err" />{!validRange(s) && <p id="err">Invalid</p>}</fieldset>')).toEqual([]);

    // Quoted attribute values cannot forge an exemption.
    expect(probe('<form><input placeholder="aria-invalid aria-describedby" />{error && <p role="alert">{error}</p>}</form>')).toEqual([1]);

    // Negated error guards (success path) and commented-out JSX are not flagged.
    expect(probe('<form><input />{!error && <p>All good</p>}</form>')).toEqual([]);
    expect(probe(maskComments('<form><input />{/* {error && <p>{error}</p>} */}</form>'))).toEqual([]);
    // A form with no controls is not a form-input error binding gap.
    expect(probe('<form>{error && <p role="alert">{error}</p>}</form>')).toEqual([]);

    const offenders = [];
    for (const file of trackedJsxFiles()) {
      const src = maskedSourceOf(file);
      const nodes = unboundFormErrorNodes(src);
      if (nodes.length > 0) {
        offenders.push(`${file}:${lineOf(src, nodes[0].index)}`);
      }
    }
    expect(
      offenders,
      'Form renders validation errors without FormField `error`, `aria-invalid`, or `aria-describedby` '
      + '(WCAG 2.2 SC 3.3.1 / SC 1.3.1) — use <FormField error={...}> or bind aria-invalid + aria-describedby:\n'
      + offenders.join('\n'),
    ).toEqual([]);
  });

  it('flags <input type="radio"> outside <fieldset> or role="radiogroup"', () => {
    const probe = (src) => ungroupedRadioNodes(src).map(({ index }) => lineOf(src, index));

    // Ungrouped radios are flagged.
    expect(probe('<div><input type="radio" name="a" /></div>')).toEqual([1]);
    expect(probe('<form><label><input type="radio" name="a" /> Option</label></form>')).toEqual([1]);

    // Radios inside <fieldset> or role="radiogroup" pass.
    expect(probe('<fieldset><legend>Pick one</legend><label><input type="radio" name="a" /> A</label></fieldset>')).toEqual([]);
    expect(probe('<div role="radiogroup" aria-label="Pick one"><input type="radio" name="a" /></div>')).toEqual([]);

    // Non-radio inputs are ignored.
    expect(probe('<div><input type="checkbox" /></div>')).toEqual([]);

    const files = trackedJsxFiles();
    const offenders = [];
    for (const file of files) {
      const src = maskedSourceOf(file);
      const nodes = ungroupedRadioNodes(src);
      if (nodes.length === 0) continue;
      const componentName = path.basename(file, path.extname(file));
      if (isGroupedAtAllCallSites(componentName, files)) continue;
      offenders.push(`${file}:${lineOf(src, nodes[0].index)}`);
    }
    expect(
      offenders,
      'Radio inputs must be grouped in a native <fieldset><legend> or role="radiogroup" container '
      + '(WCAG 2.2 SC 1.3.1):\n'
      + offenders.join('\n'),
    ).toEqual([]);
  });

  it('flags <button> or <a> elements nested inside <label>', () => {
    const probe = (src) => interactiveInsideLabelNodes(src).map(({ index }) => lineOf(src, index));

    // Interactive descendants inside <label> are flagged.
    expect(probe('<label><input type="radio" /><button type="button">Download</button></label>')).toEqual([1]);
    expect(probe('<label>Option <a href="/details">Details</a></label>')).toEqual([1]);

    // Sibling buttons/links outside <label> pass.
    expect(probe('<div><label htmlFor="x">Option</label><button type="button">Download</button></div>')).toEqual([]);
    expect(probe('<div><label htmlFor="x">Option</label><a href="/details">Details</a></div>')).toEqual([]);

    const offenders = [];
    for (const file of trackedJsxFiles()) {
      const src = maskedSourceOf(file);
      const nodes = interactiveInsideLabelNodes(src);
      if (nodes.length > 0) {
        offenders.push(`${file}:${lineOf(src, nodes[0].index)}`);
      }
    }
    expect(
      offenders,
      'Interactive controls (<button>, <a>) must not be nested inside <label> '
      + '(move them to a sibling outside <label> and bind with htmlFor):\n'
      + offenders.join('\n'),
    ).toEqual([]);
  });
});
