/**
 * Concept Explorer vocabulary: explorable kinds (cast, environment, object), round limits and the `explore` lineage tag on gallery images.
 *
 * An explored image's gallery sidecar carries `explore: { kind, parent, round,
 * index, idea, note, variation, castSheet?, castFeatures? }`; `parent` is the gallery filename the round
 * branched from, or null for a starting point. Media history therefore holds
 * the whole tree, and any gallery image can become a starting point. Pure
 * helpers only, shared by the server service and the Explorer page.
 */

import { castFeatureSubject } from './castFeatures.js';
import { BIBLE_LIMITS } from '../bibleLimits.js';

export const EXPLORE_TAG = 'conceptExplore';
export const EXPLORE_ROUND_DEFAULT = 3;
export const EXPLORE_ROUND_MAX = 6;
export const VARIATION_LEVELS = Object.freeze(['Subtle', 'Moderate', 'Distinct', 'Bold', 'Radical']);
export const DEFAULT_VARIATION = 4;
export const validVariation = (level) => Number.isInteger(level) && level >= 1 && level <= VARIATION_LEVELS.length;
export const EXPLORE_TEXT_MAX = 2000;
export const EXPLORE_LINE_MAX = 600;
export const EXPLORE_MAX_REFERENCES = 3;
export const EXPLORE_TREE_MAX_NODES = 500;
export const EXPLORE_TREE_MAX_DEPTH = 40;

// `type` is the catalog ingredient type a kept option is saved as.
export const EXPLORE_KINDS = Object.freeze({
  character: Object.freeze({
    label: 'Cast', noun: 'character', type: 'character', size: Object.freeze({ width: 768, height: 1024 }),
    instructions: 'Concept image of one character. Show the design clearly: face, hair, build and clothing. One person only, believable and unretouched. No text or watermark.',
  }),
  place: Object.freeze({
    label: 'Environment', noun: 'environment', type: 'place', size: Object.freeze({ width: 1024, height: 576 }),
    instructions: 'Concept image of one environment, shown clearly as a location reference. No people unless the idea asks for them. No text or watermark.',
  }),
  object: Object.freeze({
    label: 'Object', noun: 'object', type: 'object', size: Object.freeze({ width: 1024, height: 1024 }),
    instructions: 'Concept image of one object. Show the whole object clearly in a plain setting. No text or watermark.',
  }),
});
export const EXPLORE_KIND_IDS = Object.freeze(Object.keys(EXPLORE_KINDS));
export const DEFAULT_EXPLORE_KIND = 'character';

const text = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

/** The validated lineage tag of a gallery record, or null when it was never explored. */
export function exploreLineage(record) {
  const tag = record?.explore;
  if (!tag || typeof tag !== 'object' || !EXPLORE_KIND_IDS.includes(tag.kind)) return null;
  return {
    kind: tag.kind,
    ...(validVariation(tag.variationLevel) && { variationLevel: tag.variationLevel }),
    ...castFeatureSubject(tag.kind, tag.castFeatures),
    ...(tag.kind === 'character' && tag.castSheet && typeof tag.castSheet === 'object' && !Array.isArray(tag.castSheet)
      ? { castSheet: { name: text(tag.castSheet.name, BIBLE_LIMITS.NAME_MAX) || undefined } } : {}),
    parent: text(tag.parent, 512),
    round: text(tag.round, 64),
    index: Number.isInteger(tag.index) ? tag.index : 0,
    idea: text(tag.idea, EXPLORE_TEXT_MAX),
    note: text(tag.note, EXPLORE_TEXT_MAX),
    variation: text(tag.variation, EXPLORE_LINE_MAX),
  };
}

/**
 * Index a flat node list (`[{ filename, parent }]`) as a tree: children per
 * filename in the given order, and the path from the root to `focus`.
 */
export function exploreTreeIndex(nodes, focus) {
  const byName = new Map(nodes.map((node) => [node.filename, node]));
  const children = new Map();
  for (const node of nodes) {
    if (!node.parent || !byName.has(node.parent)) continue;
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent).push(node);
  }
  const path = [];
  const seen = new Set();
  for (let node = byName.get(focus); node && !seen.has(node.filename); node = byName.get(node.parent)) {
    seen.add(node.filename);
    path.unshift(node);
  }
  return { byName, children, path };
}

/**
 * Tidy top-down layout of a whole exploration: each leaf takes one column, and
 * a parent sits centred over its children. `{ cells, edges, columns, rows }`,
 * with `cells` as `{ node, x, y }` in column and row units.
 */
export function exploreTreeLayout(nodes) {
  const { byName, children } = exploreTreeIndex(nodes, null);
  const cells = [];
  const edges = [];
  let columns = 0;
  let rows = 0;
  const place = (node, y, seen) => {
    const kids = (children.get(node.filename) || []).filter((kid) => !seen.has(kid.filename));
    for (const kid of kids) seen.add(kid.filename);
    const xs = kids.map((kid) => place(kid, y + 1, seen));
    const x = xs.length ? (xs[0] + xs[xs.length - 1]) / 2 : columns++;
    cells.push({ node, x, y });
    xs.forEach((kidX, index) => edges.push({ from: node.filename, to: kids[index].filename, x1: x, y1: y, x2: kidX, y2: y + 1 }));
    rows = Math.max(rows, y + 1);
    return x;
  };
  for (const node of nodes) {
    if (!node.parent || !byName.has(node.parent)) place(node, 0, new Set([node.filename]));
  }
  return { cells, edges, columns, rows };
}

/** The neighbour an arrow key moves to from `focus`: up to the parent, down to the first child, left and right across siblings. */
export function exploreTreeNeighbor(nodes, focus, direction) {
  const { byName, children } = exploreTreeIndex(nodes, focus);
  const node = byName.get(focus);
  if (!node) return null;
  if (direction === 'up') return byName.get(node.parent) || null;
  if (direction === 'down') return (children.get(focus) || [])[0] || null;
  const siblings = node.parent && byName.has(node.parent) ? children.get(node.parent) : nodes.filter((n) => !n.parent || !byName.has(n.parent));
  const index = siblings.findIndex((n) => n.filename === focus);
  return siblings[index + (direction === 'left' ? -1 : 1)] || null;
}
