/**
 * Pure mapper from PortOS `HumanoidAvatarSpec` to the MakeHuman / MPFB2
 * headless Blender worker job payload.
 *
 * Aligned with MPFB2 v2.0.18 (`TargetService.get_default_macro_info_dict()`
 * and `TargetService.target_full_path()` exact basename stems).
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
 * Map a normalized HumanoidAvatarSpec into MPFB2's exact `TargetService.get_default_macro_info_dict()`
 * structure, including `cupsize`, `firmness`, and nested `race`.
 */
export function mapSpecToMpfb2MacroDetails(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const { body } = spec;

  const gender = PRESENTATION_TO_GENDER[body.presentation] ?? 0.5;
  // MakeHuman age: 0.0 = infant, 0.5 = ~25 yrs, 1.0 = ~85 yrs.
  const age = round4(clamp(0.42 + ((body.age - 18) / (85 - 18)) * 0.58, 0.42, 1.0));
  // PortOS heightCm is 135..215, mapped onto MakeHuman height 0.0..1.0.
  const height = round4(clamp((body.heightCm - 135) / (215 - 135), 0.0, 1.0));
  const weight = round4(clamp(0.18 + body.build * 0.68, 0.1, 0.95));
  const muscle = round4(clamp(0.2 + body.build * 0.35 + body.shoulders * 0.35, 0.1, 0.95));
  const proportions = round4(clamp(0.15 + body.limbLength * 0.7, 0.0, 1.0));

  return {
    gender,
    age,
    muscle,
    weight,
    proportions,
    height,
    cupsize: 0.5,
    firmness: 0.5,
    race: {
      asian: 0.33,
      caucasian: 0.34,
      african: 0.33,
    },
  };
}

/**
 * Verified MPFB2 v2.0.18 target file basenames (stems without `.target.gz` and without
 * directory prefixes, matching `TargetService.target_full_path()`).
 */
const DETAIL_TARGET_PAIRS = Object.freeze([
  { read: (s) => s.body.shoulders, pos: 'measure-shoulder-dist-incr', neg: 'measure-shoulder-dist-decr', scale: 0.8 },
  { read: (s) => s.body.shoulders, pos: 'torso-vshape-incr', neg: 'torso-vshape-decr', scale: 0.65 },
  { read: (s) => s.body.waist, pos: 'measure-waist-circ-incr', neg: 'measure-waist-circ-decr', scale: 0.75 },
  { read: (s) => s.body.hips, pos: 'hip-scale-horiz-incr', neg: 'hip-scale-horiz-decr', scale: 0.75 },
  { read: (s) => s.face.jawWidth, pos: 'chin-width-incr', neg: 'chin-width-decr', scale: 0.8 },
  { read: (s) => s.face.cheekbones, pos: 'l-cheek-bones-incr', neg: 'l-cheek-bones-decr', scale: 0.8 },
  { read: (s) => s.face.cheekbones, pos: 'r-cheek-bones-incr', neg: 'r-cheek-bones-decr', scale: 0.8 },
  { read: (s) => s.face.browDepth, pos: 'eyebrows-trans-forward', neg: 'eyebrows-trans-backward', scale: 0.6 },
  { read: (s) => s.face.noseLength, pos: 'nose-scale-vert-incr', neg: 'nose-scale-vert-decr', scale: 0.75 },
  { read: (s) => s.face.eyeSize, pos: 'l-eye-scale-incr', neg: 'l-eye-scale-decr', scale: 0.65 },
  { read: (s) => s.face.eyeSize, pos: 'r-eye-scale-incr', neg: 'r-eye-scale-decr', scale: 0.65 },
]);

/**
 * Map body & face slider values into exact MPFB2 v2.0.18 target basenames with
 * non-negative weights in (0, 1].
 */
export function mapSpecToMpfb2DetailTargets(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const resolved = [];

  for (const pair of DETAIL_TARGET_PAIRS) {
    const signed = round4(clamp((pair.read(spec) - 0.5) * 2 * pair.scale, -1, 1));
    if (Math.abs(signed) < 0.01) continue;
    resolved.push({
      name: signed > 0 ? pair.pos : pair.neg,
      weight: round4(Math.abs(signed)),
    });
  }

  return resolved;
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
