/**
 * The fixed operations of a native Blender check: its camera views, its expression poses and the findings read from a report.
 *
 * Callers choose from these names and nothing else. The Blender side is
 * services/blenderChecks/py/portos_check_driver.py.
 */
import { OPENXR_MORPH_ALIASES } from './humanoidAvatars/metahumanImport.js';

export const BLENDER_CHECK_VIEWS = Object.freeze(['front', 'side', 'back', 'face']);
/** How a view is lit and shaded: as authored, in plain clay, or in clay under light that skims the surface and shows every dent. */
export const BLENDER_CHECK_LOOKS = Object.freeze(['textured', 'clay', 'grazing']);
/** The picture of one view and look. The driver writes the same names. */
export const blenderCheckViewFile = (view, look) => look === 'textured' ? `${view}.png` : `${view}-${look}.png`;

const EXPRESSIONS = Object.freeze({
  'jaw-open': ['jaw_drop'],
  blink: ['eyes_closed_l', 'eyes_closed_r'],
  smile: ['lip_corner_puller_l', 'lip_corner_puller_r'],
  pucker: ['lip_pucker_l', 'lip_pucker_r'],
  'tongue-out': ['tongue_out'],
});
export const BLENDER_CHECK_EXPRESSIONS = Object.freeze(Object.keys(EXPRESSIONS));

/** An expression as the driver reads it: each control at full strength, under every name a known exporter gives it. */
export const blenderCheckExpression = (id) => ({
  id, controls: EXPRESSIONS[id].map((control) => ({ id: control, value: 1, names: OPENXR_MORPH_ALIASES[control] })),
});

const names = (list) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;

/** What a person should look at in a validated report: `[{ severity: 'error'|'warning'|'note', code, message }]`. */
export function blenderCheckFindings(report) {
  const findings = [];
  const add = (severity, code, message) => findings.push({ severity, code, message });
  const skinned = report.meshes.filter((mesh) => mesh.skin);
  if (!report.armatures.length) add('note', 'no-armature', 'The file has no skeleton.');
  else if (!skinned.length) add('error', 'not-skinned', 'The file has a skeleton, but no mesh is bound to it.');
  const loose = skinned.filter((mesh) => mesh.skin.unweightedVertices > 0);
  if (loose.length) add('warning', 'unweighted-vertices', `Vertices with no bone weight will not follow the skeleton: ${names(loose.map((mesh) => `${mesh.name} (${mesh.skin.unweightedVertices})`))}.`);
  const uneven = skinned.filter((mesh) => mesh.skin.unevenVertices > 0);
  if (uneven.length) add('warning', 'weights-not-normalized', `Bone weights do not add up to 1: ${names(uneven.map((mesh) => `${mesh.name} (${mesh.skin.unevenVertices})`))}.`);
  const absent = [...new Set(report.materials.flatMap((material) => material.images.filter((image) => !image.embedded).map((image) => image.name)))];
  if (absent.length) add('warning', 'texture-not-embedded', `Textures that are not inside the file were not read: ${names(absent)}.`);
  for (const expression of report.expressions) {
    if (!expression.shapes.length) add('warning', 'expression-missing', `No shape for the ${expression.id} expression was found.`);
    else if (!expression.moves) add('error', 'expression-still', `The ${expression.id} shapes do not move any vertex.`);
    else if (expression.missing.length) add('warning', 'expression-partial', `The ${expression.id} expression has no shape for: ${names(expression.missing)}.`);
  }
  if (report.truncated) add('note', 'truncated', 'The file has more meshes, materials or skeletons than this report lists. The totals count all of them.');
  return findings;
}
