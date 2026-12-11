/**
 * Concept Explorer vocabulary: explorable kinds (cast, environment, object), round limits and the `explore` lineage tag on gallery images.
 *
 * An explored image's gallery sidecar carries `explore: { kind, parent, round,
 * index, idea, note, variation }`; `parent` is the gallery filename the round
 * branched from, or null for a starting point. Media history therefore holds
 * the whole tree, and any gallery image can become a starting point. Pure
 * helpers only, shared by the server service and the Explorer page.
 */

export const EXPLORE_TAG = 'conceptExplore';
export const EXPLORE_ROUND_DEFAULT = 3;
export const EXPLORE_ROUND_MAX = 6;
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
