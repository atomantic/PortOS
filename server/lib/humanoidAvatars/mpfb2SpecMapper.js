/**
 * Pure mapper from PortOS `HumanoidAvatarSpec` to the MakeHuman / MPFB2
 * headless Blender worker job payload.
 *
 * Kept pure and dependency-free on Blender so every macro detail, target weight,
 * asset keyword, material parameter, 17-bone Mixamo armature spec, and 19 OpenXR
 * face morph name is unit-testable in Node.
 */

import { buildHumanoidArmatureSpec } from '../rigging/skeletonMapping.js';
import { RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const round4 = (value) => Math.round(value * 10000) / 10000;

/**
 * Convert a #rrggbb hex string into linear RGBA floats [0..1] for Blender Principled BSDF.
 */
export function hexToLinearRgba(hex, fallback = [0.6, 0.5, 0.45, 1.0]) {
  if (typeof hex !== 'string') return [...fallback];
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [...fallback];
  const n = Number.parseInt(m[1], 16);
  const toLinear = (c) => {
    const s = c / 255;
    return round4(s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  };
  return [toLinear((n >> 16) & 255), toLinear((n >> 8) & 255), toLinear(n & 255), 1.0];
}

const PRESENTATION_TO_GENDER = Object.freeze({
  feminine: 0.0,
  neutral: 0.5,
  masculine: 1.0,
});

const HAIR_ASSET_KEYWORDS = Object.freeze({
  short: ['short', 'pixie', 'crop', 'male01', 'male02'],
  medium: ['medium', 'shoulder', 'shaggy', 'wavy'],
  long: ['long', 'straight', 'flowing'],
  bob: ['bob', 'bang'],
  buzz: ['buzz', 'short01', 'crew'],
  afro: ['afro', 'curly'],
  ponytail: ['ponytail', 'braid', 'updo'],
  bald: [],
});

const TOP_ASSET_KEYWORDS = Object.freeze({
  jacket: ['jacket', 'coat', 'blazer', 'shirt'],
  leather_jacket: ['leather', 'jacket', 'biker', 'coat'],
  tee: ['t-shirt', 'tshirt', 'tee', 'shirt'],
  hoodie: ['hoodie', 'sweatshirt', 'sweater', 'shirt'],
  suit: ['suit', 'blazer', 'jacket', 'shirt'],
  dress: ['dress', 'gown', 'tunic'],
  jumpsuit: ['jumpsuit', 'suit', 'overall', 'shirt'],
});

const BOTTOM_ASSET_KEYWORDS = Object.freeze({
  jeans: ['jeans', 'denim', 'pants', 'trousers'],
  trousers: ['trousers', 'pants', 'slacks'],
  skirt: ['skirt'],
  shorts: ['shorts'],
  none: [],
});

const FOOTWEAR_ASSET_KEYWORDS = Object.freeze({
  boots: ['boot', 'boots', 'shoe'],
  sneakers: ['sneaker', 'trainer', 'running', 'shoe'],
  shoes: ['shoe', 'shoes', 'loafer', 'heel'],
});

/**
 * Map a normalized HumanoidAvatarSpec into MPFB2 macro details (0..1 scale).
 */
export function mapSpecToMpfb2MacroDetails(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const { body } = spec;

  const gender = PRESENTATION_TO_GENDER[body.presentation] ?? 0.5;
  // MakeHuman age: 0.0 = infant, 0.5 = ~25 yrs, 1.0 = ~85 yrs.
  // PortOS spec age is 18..85, mapped smoothly onto 0.42..1.0.
  const age = round4(clamp(0.42 + ((body.age - 18) / (85 - 18)) * 0.58, 0.42, 1.0));
  // PortOS heightCm is 135..215, mapped onto MakeHuman height 0.0..1.0.
  const height = round4(clamp((body.heightCm - 135) / (215 - 135), 0.0, 1.0));
  // Build drives weight and muscle balance.
  const weight = round4(clamp(0.18 + body.build * 0.68, 0.1, 0.95));
  const muscle = round4(clamp(0.2 + body.build * 0.35 + body.shoulders * 0.35, 0.1, 0.95));
  const proportions = round4(clamp(0.15 + body.limbLength * 0.7, 0.0, 1.0));

  return {
    gender,
    age,
    muscle,
    weight,
    height,
    proportions,
    african: 0.33,
    asian: 0.33,
    caucasian: 0.34,
  };
}

/**
 * Map body & face slider values into MakeHuman detail target names and signed weights.
 * Positive values apply the `-incr` target; negative values apply the `-decr` target.
 */
export function mapSpecToMpfb2DetailTargets(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const { body, face } = spec;
  const centered = (v, scale = 0.85) => round4(clamp((v - 0.5) * 2 * scale, -1, 1));

  return [
    { name: 'torso/torso-vshape', value: centered(body.shoulders, 0.8) },
    { name: 'torso/torso-scale-horiz', value: centered(body.waist, 0.75) },
    { name: 'pelvis/pelvis-scale-horiz', value: centered(body.hips, 0.75) },
    { name: 'armslegs/armslegs-height', value: centered(body.limbLength, 0.6) },
    { name: 'chin/chin-width', value: centered(face.jawWidth, 0.8) },
    { name: 'cheek/cheek-bones', value: centered(face.cheekbones, 0.8) },
    { name: 'eyebrows/eyebrows-trans-vert', value: centered(1 - face.browDepth, 0.6) },
    { name: 'nose/nose-scale-vert', value: centered(face.noseLength, 0.75) },
    { name: 'eyes/r-eye-scale', value: centered(face.eyeSize, 0.65) },
    { name: 'eyes/l-eye-scale', value: centered(face.eyeSize, 0.65) },
  ].filter((t) => Math.abs(t.value) >= 0.01);
}

/**
 * Build the complete JSON job specification passed to `mpfb2Worker.py`.
 */
export function buildMpfb2JobSpec(rawSpec, { addonDir, userDataDir, outputGlbPath, reportPath }) {
  const spec = normalizeAvatarSpec(rawSpec);
  const isStylized = spec.style === 'stylized';

  return {
    version: 1,
    addonDir,
    userDataDir,
    outputGlbPath,
    reportPath,
    spec: {
      name: spec.name,
      style: spec.style,
      heightCm: spec.body.heightCm,
      presentation: spec.body.presentation,
    },
    macroDetails: mapSpecToMpfb2MacroDetails(spec),
    detailTargets: mapSpecToMpfb2DetailTargets(spec),
    materials: {
      style: spec.style,
      skin: {
        baseColor: hexToLinearRgba(spec.skin.tone),
        roughness: round4(isStylized ? clamp(spec.skin.roughness + 0.12, 0.35, 0.95) : spec.skin.roughness),
        subsurfaceWeight: isStylized ? 0.0 : 0.12,
      },
      eyes: {
        baseColor: hexToLinearRgba(spec.face.eyeColor),
        roughness: 0.14,
      },
      hair: {
        style: spec.hair.style,
        baseColor: hexToLinearRgba(spec.hair.color),
        roughness: isStylized ? 0.78 : 0.58,
        volume: spec.hair.volume,
        keywords: HAIR_ASSET_KEYWORDS[spec.hair.style] || [],
      },
      outfit: {
        top: {
          style: spec.outfit.top,
          baseColor: hexToLinearRgba(spec.outfit.topColor),
          roughness: spec.outfit.top === 'leather_jacket' ? 0.35 : 0.72,
          keywords: TOP_ASSET_KEYWORDS[spec.outfit.top] || [],
        },
        bottom: {
          style: spec.outfit.bottom,
          baseColor: hexToLinearRgba(spec.outfit.bottomColor),
          roughness: 0.74,
          keywords: BOTTOM_ASSET_KEYWORDS[spec.outfit.bottom] || [],
        },
        footwear: {
          style: spec.outfit.footwear,
          baseColor: hexToLinearRgba(spec.outfit.footwearColor),
          roughness: spec.outfit.footwear === 'boots' ? 0.42 : 0.62,
          keywords: FOOTWEAR_ASSET_KEYWORDS[spec.outfit.footwear] || [],
        },
      },
    },
    armature: buildHumanoidArmatureSpec({ skeletonHint: 'mixamo' }),
    openXrMorphTargets: [...RIG_MOUTH_TARGETS],
  };
}
