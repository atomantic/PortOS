/**
 * License-clean (MIT) procedural parametric humanoid GLB generator.
 *
 * Produces a self-contained binary glTF 2.0 (.glb) with:
 * - Canonical 17-bone Mixamo humanoid skeleton matching
 *   `server/lib/rigging/skeletonMapping.js` (`SKELETON_BONE_MAPPINGS.mixamo`
 *   and `HUMANOID_JOINT_PARENTS`), with valid inverseBindMatrices and
 *   per-vertex JOINTS_0 / WEIGHTS_0 skinning.
 * - All 19 OpenXR face morph targets (`RIG_MOUTH_TARGETS` from
 *   `server/lib/voice/riggedAvatar.js`) across the face meshes so generated avatars
 *   pass `inspectVoiceRigGlb` out of the box for voice-call rendering.
 * - Parametric body proportions, face structure, hair styles, outfits, skin &
 *   eye materials, and realistic vs. stylized shading.
 */

import { RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { buildProceduralFace } from './proceduralFace.js';
import {
  hexToLinearRgb,
  HumanoidMeshBuilder,
  MIXAMO_JOINT_INDEX,
  MIXAMO_JOINT_ORDER,
  packHumanoidGlb,
} from './humanoidGlbBuilder.js';

/**
 * Compute world-space 3D positions for the 17 Mixamo joints in meters,
 * scaled to the spec's height, shoulder/hip width, limb length, and style.
 */
function computeJointPositions(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const scale = spec.body.heightCm / 172;
  const stylized = spec.style === 'stylized';
  const legBoost = 0.94 + spec.body.limbLength * 0.12 + (stylized ? 0.03 : 0);
  const armBoost = 0.92 + spec.body.limbLength * 0.16;
  const shoulderHalf = (0.145 + spec.body.shoulders * 0.048) * scale;
  const hipHalf = (0.082 + spec.body.hips * 0.034) * scale;

  const hipsY = 0.93 * scale * legBoost;
  const spineY = hipsY + 0.14 * scale;
  const chestY = hipsY + 0.34 * scale;
  const neckY = hipsY + 0.49 * scale;
  const headY = hipsY + 0.59 * scale;
  const shoulderY = chestY + 0.09 * scale;

  const upperArmLen = 0.27 * scale * armBoost;
  const lowerArmLen = 0.24 * scale * armBoost;
  const kneeY = hipsY * 0.52;
  const footY = 0.06 * scale;

  // A-pose: arms angled down ~32 degrees for clean deformation & natural silhouette.
  const cosA = 0.85;
  const sinA = 0.52;

  return {
    hips: [0, hipsY, 0],
    spine: [0, spineY, 0],
    chest: [0, chestY, 0],
    neck: [0, neckY, 0],
    head: [0, headY, 0],
    leftUpperArm: [shoulderHalf, shoulderY, 0],
    leftLowerArm: [shoulderHalf + upperArmLen * cosA, shoulderY - upperArmLen * sinA, 0],
    leftHand: [shoulderHalf + (upperArmLen + lowerArmLen) * cosA, shoulderY - (upperArmLen + lowerArmLen) * sinA, 0],
    rightUpperArm: [-shoulderHalf, shoulderY, 0],
    rightLowerArm: [-(shoulderHalf + upperArmLen * cosA), shoulderY - upperArmLen * sinA, 0],
    rightHand: [-(shoulderHalf + (upperArmLen + lowerArmLen) * cosA), shoulderY - (upperArmLen + lowerArmLen) * sinA, 0],
    leftUpperLeg: [hipHalf, hipsY - 0.04 * scale, 0],
    leftLowerLeg: [hipHalf * 0.94, kneeY, 0.01 * scale],
    leftFoot: [hipHalf * 0.92, footY, 0.03 * scale],
    rightUpperLeg: [-hipHalf, hipsY - 0.04 * scale, 0],
    rightLowerLeg: [-hipHalf * 0.94, kneeY, 0.01 * scale],
    rightFoot: [-hipHalf * 0.92, footY, 0.03 * scale],
  };
}

function buildAvatarGeometry(spec) {
  const joints = computeJointPositions(spec);
  const scale = spec.body.heightCm / 172;
  const stylized = spec.style === 'stylized';
  const buildFactor = 0.78 + spec.body.build * 0.44;
  const headScale = (stylized ? 1.12 : 1.0) * scale;

  const skinMesh = new HumanoidMeshBuilder();
  const topMesh = new HumanoidMeshBuilder();
  const bottomMesh = new HumanoidMeshBuilder();
  const footwearMesh = new HumanoidMeshBuilder();
  const headCenter = [joints.head[0], joints.head[1] + 0.065 * headScale, joints.head[2] + 0.005 * headScale];

  // --- Neck & Hands (skin) ---
  skinMesh.addTaperedSegment(joints.neck, joints.head, 0.046 * scale * buildFactor, 0.047 * scale * buildFactor, 0.041 * scale * buildFactor, 0.044 * scale * buildFactor, MIXAMO_JOINT_INDEX.neck, MIXAMO_JOINT_INDEX.head);

  // --- Torso / Top outfit ---
  const hipRx = (0.125 + spec.body.hips * 0.05) * scale * buildFactor;
  const hipRz = (0.092 + spec.body.hips * 0.028) * scale * buildFactor;
  const waistRx = (0.105 + spec.body.waist * 0.055) * scale * buildFactor;
  const waistRz = (0.082 + spec.body.waist * 0.032) * scale * buildFactor;
  const chestRx = (0.155 + spec.body.shoulders * 0.058) * scale * buildFactor;
  const chestRz = (0.098 + spec.body.build * 0.035) * scale * buildFactor;

  const isOuterwear = spec.outfit.top === 'leather_jacket' || spec.outfit.top === 'jacket' || spec.outfit.top === 'suit' || spec.outfit.top === 'hoodie';
  const topPad = isOuterwear ? 1.1 : 1.02;

  // Waist pinch and chest swell, stronger on a feminine presentation.
  const feminine = spec.body.presentation === 'feminine' ? 1 : spec.body.presentation === 'masculine' ? 0 : 0.5;
  const waistPinch = 0.94 - feminine * 0.05;
  // For vertical segments the builder's first radius goes along Z.
  topMesh.addTaperedSegment(joints.hips, joints.spine, hipRz * topPad, hipRx * topPad, waistRz * topPad * waistPinch, waistRx * topPad * waistPinch, MIXAMO_JOINT_INDEX.hips, MIXAMO_JOINT_INDEX.spine, { segU: 24, profile: (t) => 1 - 0.04 * Math.sin(Math.PI * t) });
  topMesh.addTaperedSegment(joints.spine, joints.chest, waistRz * topPad * waistPinch, waistRx * topPad * waistPinch, chestRz * topPad * (1.02 + feminine * 0.06), chestRx * topPad, MIXAMO_JOINT_INDEX.spine, MIXAMO_JOINT_INDEX.chest, { segU: 24, segV: 8, profile: (t) => 1 + 0.05 * Math.sin(Math.PI * t) });
  // Flare just below the collar so the shoulders meet the sleeves in a close crop.
  const collar = [0, joints.neck[1] + .006 * scale, 0];
  topMesh.addTaperedSegment(joints.chest, collar,
    chestRz * topPad * (1.02 + feminine * .06), chestRx * topPad, .06 * scale, .065 * scale,
    MIXAMO_JOINT_INDEX.chest, MIXAMO_JOINT_INDEX.neck, { segU: 24, segV: 18, profile: (t) => 1 + .63 * Math.sin(Math.PI * t ** 5) });
  if (isOuterwear) {
    const hood = spec.outfit.top === 'hoodie';
    topMesh.addTaperedSegment(collar, [0, collar[1] + (hood ? .028 : .015) * scale, 0],
      .064 * scale, .07 * scale, .062 * scale, .066 * scale,
      MIXAMO_JOINT_INDEX.neck, MIXAMO_JOINT_INDEX.neck, { segU: 24, segV: 6, profile: (t) => 1 + (hood ? .35 : .04) * Math.sin(Math.PI * t) });
  }

  // Arms: short sleeves for tee/dress, full sleeves for jackets/hoodie/suit/jumpsuit
  const shortSleeves = spec.outfit.top === 'tee' || spec.outfit.top === 'dress';
  const armR = 0.048 * scale * buildFactor;
  const wristR = 0.032 * scale * buildFactor;
  for (const side of ['left', 'right']) {
    const uJoint = MIXAMO_JOINT_INDEX[`${side}UpperArm`];
    const lJoint = MIXAMO_JOINT_INDEX[`${side}LowerArm`];
    const hJoint = MIXAMO_JOINT_INDEX[`${side}Hand`];
    const pU = joints[`${side}UpperArm`];
    const pL = joints[`${side}LowerArm`];
    const pH = joints[`${side}Hand`];
    // Shoulder cap
    topMesh.addEllipsoid(pU[0] * .93, pU[1], pU[2], armR * 1.47 * topPad, armR * 1.03 * topPad, armR * 1.15 * topPad, uJoint, { segU: 16, segV: 10 });
    const upperTarget = shortSleeves ? skinMesh : topMesh;
    const lowerTarget = shortSleeves ? skinMesh : topMesh;
    const sleevePad = shortSleeves ? 1.0 : topPad;
    if (shortSleeves) {
      const mid = [(pU[0] + pL[0]) * 0.5, (pU[1] + pL[1]) * 0.5, (pU[2] + pL[2]) * 0.5];
      topMesh.addTaperedSegment(pU, mid, armR * 1.1, armR * 1.1, armR * 1.02, armR * 1.02, uJoint, uJoint, { segU: 10, segV: 3 });
      upperTarget.addTaperedSegment(mid, pL, armR * 0.9, armR * 0.9, armR * 0.78, armR * 0.78, uJoint, lJoint, { segU: 10, segV: 4 });
    } else {
      upperTarget.addTaperedSegment(pU, pL, armR * 1.04 * sleevePad, armR * 1.04 * sleevePad, armR * 0.8 * sleevePad, armR * 0.8 * sleevePad, uJoint, lJoint, { segU: 10, segV: 6, profile: (t) => 1 + 0.08 * Math.sin(Math.PI * Math.min(1, t * 1.6)) * (1 - t) });
    }
    lowerTarget.addTaperedSegment(pL, pH, armR * 0.84 * sleevePad, armR * 0.84 * sleevePad, wristR * sleevePad, wristR * sleevePad, lJoint, hJoint, { segU: 10, segV: 6, profile: (t) => 1 + 0.1 * Math.sin(Math.PI * t) * (1 - t * 0.6) });
    // Hand
    skinMesh.addEllipsoid(pH[0], pH[1] - 0.02 * scale, pH[2], wristR * 1.15, 0.048 * scale, wristR * 0.82, hJoint, { segU: 10, segV: 8 });
  }

  // --- Pelvis / Bottom outfit / Legs ---
  const useTopForBottom = spec.outfit.top === 'dress' || spec.outfit.top === 'jumpsuit';
  const legOutfitTarget = useTopForBottom ? topMesh : bottomMesh;
  const thighR = (0.072 + spec.body.hips * 0.024) * scale * buildFactor;
  const kneeR = 0.052 * scale * buildFactor;
  const ankleR = 0.038 * scale * buildFactor;

  if (spec.outfit.top === 'dress' || spec.outfit.bottom === 'skirt') {
    const skirtTarget = spec.outfit.top === 'dress' ? topMesh : bottomMesh;
    const skirtBottomY = joints.leftLowerLeg[1] + (spec.outfit.top === 'dress' ? -0.04 : 0.08) * scale;
    skirtTarget.addTaperedSegment(
      joints.hips,
      [0, skirtBottomY, 0],
      hipRz * 1.08, hipRx * 1.08, hipRz * 1.32, hipRx * 1.42,
      MIXAMO_JOINT_INDEX.hips, MIXAMO_JOINT_INDEX.leftUpperLeg, { segU: 16, segV: 6 },
    );
  } else {
    legOutfitTarget.addEllipsoid(joints.hips[0], joints.hips[1] - 0.02 * scale, joints.hips[2], hipRx * 1.04, 0.095 * scale, hipRz * 1.04, MIXAMO_JOINT_INDEX.hips, { segU: 14, segV: 8 });
  }

  const bareLowerLegs = spec.outfit.top === 'dress' || spec.outfit.bottom === 'skirt' || spec.outfit.bottom === 'shorts';
  for (const side of ['left', 'right']) {
    const uJoint = MIXAMO_JOINT_INDEX[`${side}UpperLeg`];
    const lJoint = MIXAMO_JOINT_INDEX[`${side}LowerLeg`];
    const fJoint = MIXAMO_JOINT_INDEX[`${side}Foot`];
    const pU = joints[`${side}UpperLeg`];
    const pL = joints[`${side}LowerLeg`];
    const pF = joints[`${side}Foot`];

    const upperLegTarget = (spec.outfit.top === 'dress' || spec.outfit.bottom === 'skirt') ? skinMesh : legOutfitTarget;
    upperLegTarget.addEllipsoid(...pU, thighR * 1.03, thighR * .85, thighR * 1.07, uJoint, { segU: 16, segV: 10 });
    upperLegTarget.addTaperedSegment(pU, pL, thighR * 1.06, thighR * 1.02, kneeR, kneeR * 0.96, uJoint, lJoint, { segU: 12, segV: 6, profile: (t) => 1 + 0.05 * Math.sin(Math.PI * t) });

    const lowerLegTarget = bareLowerLegs ? skinMesh : legOutfitTarget;
    const bootTop = [pF[0], pF[1] + (spec.outfit.footwear === 'boots' ? 0.16 : 0.06) * scale, pF[2] * 0.6];
    lowerLegTarget.addTaperedSegment(pL, bootTop, kneeR * 0.96, kneeR * 0.96, ankleR * 1.02, ankleR * 1.02, lJoint, fJoint, { segU: 12, segV: 7, profile: (t) => 1 + 0.16 * Math.sin(Math.PI * Math.min(1, t * 1.5)) * (1 - t * 0.5) });

    // Footwear
    footwearMesh.addTaperedSegment(bootTop, pF, ankleR * 1.16, ankleR * 1.16, ankleR * 1.22, ankleR * 1.22, lJoint, fJoint, { segU: 10, segV: 3 });
    footwearMesh.addEllipsoid(pF[0], pF[1] - 0.025 * scale, pF[2] + 0.045 * scale, 0.048 * scale, 0.036 * scale, 0.105 * scale, fJoint, { segU: 10, segV: 8 });
  }

  return {
    joints,
    portraitCamera: { height: .42 * scale, target: headCenter },
    parts: [
      ...buildProceduralFace(spec, headCenter, headScale),
      { name: 'BodySkin', builder: skinMesh, materialIndex: 0 },
      { name: 'TopOutfit', builder: topMesh, materialIndex: 1 },
      { name: 'BottomOutfit', builder: bottomMesh, materialIndex: 2 },
      { name: 'Footwear', builder: footwearMesh, materialIndex: 3 },
    ],
  };
}

/**
 * Pack geometry, 17-bone Mixamo skin, and 19 OpenXR face morph targets into a
 * single-buffer binary glTF 2.0 (.glb) Uint8Array.
 */
export function buildProceduralHumanoidGlb(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const { joints, portraitCamera, parts } = buildAvatarGeometry(spec);
  const stylized = spec.style === 'stylized';

  // Materials
  const isLeather = spec.outfit.top === 'leather_jacket';
  const materials = [
    {
      name: 'Skin',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.skin.tone),
        metallicFactor: 0,
        roughnessFactor: stylized ? Math.max(0.35, spec.skin.roughness - 0.1) : spec.skin.roughness,
      },
    },
    {
      name: 'TopOutfit',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.outfit.topColor),
        metallicFactor: isLeather ? 0.15 : 0.02,
        roughnessFactor: isLeather ? 0.36 : (stylized ? 0.65 : 0.8),
      },
    },
    {
      name: 'BottomOutfit',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.outfit.bottomColor),
        metallicFactor: 0.02,
        roughnessFactor: stylized ? 0.72 : 0.86,
      },
    },
    {
      name: 'Footwear',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.outfit.footwearColor),
        metallicFactor: 0.08,
        roughnessFactor: 0.48,
      },
    },
    {
      name: 'Hair',
      doubleSided: true,
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.hair.color),
        metallicFactor: 0.05,
        roughnessFactor: stylized ? 0.42 : 0.56,
      },
    },
    {
      name: 'EyeSclera',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb('#f4f4f2'),
        metallicFactor: 0,
        roughnessFactor: 0.18,
      },
    },
    {
      name: 'EyeIris',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.face.eyeColor),
        metallicFactor: 0.05,
        roughnessFactor: 0.16,
      },
    },
  ];

  const glb = packHumanoidGlb({
    spec,
    mixamoJoints: joints,
    portraitCamera,
    parts,
    materials,
    generator: 'PortOS Procedural Humanoid Avatar Builder (MIT)',
  });

  return {
    glb,
    backendUsed: 'procedural',
    license: 'MIT',
    skeleton: 'mixamo',
    boneCount: MIXAMO_JOINT_ORDER.length,
    morphCount: RIG_MOUTH_TARGETS.length,
    portraitCamera,
    byteLength: glb.byteLength,
  };
}
