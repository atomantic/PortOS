import { characterIdentityPackReadiness } from '../../../../server/lib/story/storyBibleIdentityPack.js';
import { listSheetPointers } from '../../lib/sheetPointers.js';

/** What the pack still needs, in words, or null when it is ready. */
const identityPackIssue = ({ status, missing, ambiguous }) => (status === 'ready' ? null : [
  missing.length ? `Identity pack missing ${missing.join(', ')}` : null,
  ambiguous.length
    ? `More than one approved image for ${ambiguous.join(', ')}. Keep one${ambiguous.length > 1 ? ' for each' : ''}.`
    : null,
].filter(Boolean).join('. '));

export default function characterReferenceInfo(character) {
  const imageRefs = Array.isArray(character?.imageRefs) ? character.imageRefs.filter(Boolean) : [];
  const sheetRefs = listSheetPointers(character).map(({ filename }) => filename);
  const readiness = characterIdentityPackReadiness(character);
  return {
    hasVisualReference: imageRefs.length > 0 || sheetRefs.length > 0 || Boolean(character?.primaryImageRef),
    sheetCount: sheetRefs.length,
    missingIdentityRoles: readiness.missing,
    ambiguousIdentityRoles: readiness.ambiguous,
    identityPackIssue: identityPackIssue(readiness),
  };
}
