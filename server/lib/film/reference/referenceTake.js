/**
 * What a motion-reference take tells the model about each input: roles, prompt tags, the reference legend and what was left out.
 *
 * The motion clip supplies blocking only and every image supplies one named thing, so a rehearsal's stand-in
 * faces are never presented as identity.
 */
import { promptAddition } from '../../modelInput.js';

export const REFERENCE_ROLES = Object.freeze(['cast', 'set', 'still', 'continuity']);

const PURPOSE = {
  cast: (name) => `the face, hair and wardrobe of ${name}`,
  set: (name) => `the set, surfaces and light of ${name}`,
  still: (name) => `the approved look of ${name}`,
  continuity: (name) => `how ${name} must look`,
};

/** Name each image for the prompt: 3–16 lowercase characters from its own name, unique within the request. */
export function tagReferences(images) {
  const used = new Set();
  return images.map((item) => {
    const slug = String(item.name || item.role).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '');
    const base = (slug.length >= 3 ? slug : `${slug || 'ref'}_ref`).slice(0, 13);
    let tag = base;
    for (let n = 2; used.has(tag); n++) tag = `${base}_${n}`;
    used.add(tag);
    return { ...item, tag };
  });
}

/** The labelled text that keeps motion and identity apart. `tagged` is whether the live tool accepts image tags. */
export function referenceLegend(images, { tagged = true } = {}) {
  const lines = [
    'Use the reference video only for blocking: who is where, which mark each person holds, the action and its timing, screen direction, eyelines and camera. Do not copy its faces, wardrobe, surfaces or rendering style.',
    ...images.map((item, index) => `${tagged ? `@${item.tag}` : `Reference image ${index + 1}`} shows ${PURPOSE[item.role](item.name)}.`),
    'Keep the number of people and the marks they occupy exactly as in the reference video.',
  ];
  return promptAddition('reference-roles', 'What each reference is for', lines.join('\n'));
}

/**
 * What this request leaves out, so nothing is dropped unseen. `cast` and `sets` are the people and places the shot
 * names, each with the guide files it has; `facts` are the continuity facts in effect.
 */
export function referenceOmissions({ cast, sets, facts, sent }) {
  const files = new Set(sent);
  const missing = (kind) => ({ name, guides }) => (guides.some((file) => files.has(file)) ? []
    : [{ kind, name, reason: guides.length ? `${name} has a guide that is not selected.` : `${name} has no linked guide on this machine.` }]);
  return [
    ...cast.flatMap(missing('cast')),
    ...sets.flatMap(missing('set')),
    ...facts.flatMap((fact) => fact.referenceImages.filter((file) => !files.has(file))
      .map((file) => ({ kind: 'continuity', name: fact.label, reason: `${fact.label} is sent as text only; its still ${file} is not selected.` }))),
  ];
}
