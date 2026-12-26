/** Recognize the textured DCC face layout and frame its eyes independently of the shoulders in the head mesh. */
import { Box3, CanvasTexture, Color, DoubleSide, Vector3 } from 'three';
import { seededRandom } from '../../../../server/lib/seededRandom.js';

// These UVs apply to the standard DCC maps only. An arbitrary imported GLB
// (including one with its own baked eyebrows and irises) keeps its materials.
export function detectMetaHumanPortrait(scene) {
  const slots = {};
  scene.traverse(mesh => {
    if (!mesh.isMesh || !mesh.material?.isMeshStandardMaterial) return;
    const slot = mesh.material.name.split('_')[0].toLowerCase();
    if (/^(head|teeth|eyeleft|eyeright|eyelashes|cartilage|saliva)$/.test(slot)) slots[slot] = mesh;
  });
  const { head, eyeleft, eyeright } = slots;
  const usesMap = (mesh, name) => mesh?.geometry.attributes.uv && mesh.material.map?.name === name;
  if (!usesMap(head, 'Head_Basecolor') || !usesMap(eyeleft, 'Eyes_Color') || !usesMap(eyeright, 'Eyes_Color')) return null;
  const eyes = new Box3().setFromObject(eyeleft).expandByObject(eyeright);
  const center = eyes.getCenter(new Vector3());
  const crown = new Box3().setFromObject(head).max.y - center.y;
  // Reject inverted/up-axis mismatches and full bodies with atypical bounds.
  const span = eyes.max.x - eyes.min.x;
  if (!(span > 0 && crown > .65 * span && crown < 2 * span)) return null;
  center.y -= crown * .25;
  return { slots, camera: { target: center.toArray(), height: crown * 3.08 } };
}

// One small mask in the head's own UV space. The hairs follow skinned and
// morphed vertices, including during blinks. No per-frame drawing or readback.
function browTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 1536;
  canvas.height = 384;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const random = seededRandom(27);
  ctx.translate(768, 0);
  ctx.scale(3072, 3072);
  ctx.fillStyle = '#fff';
  for (const direction of [-1, 1]) {
    const ridge = t => .088 - .015 * Math.sin(t * Math.PI * .95) + direction * .0015;
    for (let i = 0; i < 500; i++) {
      const t = random();
      const x = .038 + t * .156;
      const y = ridge(t) + (random() - .28) * (.025 - .019 * t) + (random() - .5) * .005;
      const reach = (.008 + .02 * Math.min(1, t * 5)) * (.55 + random() * .6);
      const end = ridge(t + reach / .156) - .021 * (1 - t) * random() + (random() - .5) * .006;
      const arc = Math.min(y, end) - random() * .006;
      ctx.globalAlpha = .36 + random() * .6;
      ctx.beginPath();
      ctx.moveTo(direction * x, y);
      ctx.quadraticCurveTo(direction * (x + reach * .36), arc, direction * (x + reach), end);
      ctx.quadraticCurveTo(direction * (x + reach * .36), arc + .0014, direction * x, y + .0009);
      ctx.fill();
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.flipY = false;
  return texture;
}

const irisColors = {
  hazel: [.78, .51, .29], brown: [.48, .23, .12], blue: [.45, .92, 1.36], green: [.56, .86, .56],
};

// Retain the iris fibres and scleral veins. Darken the limbal ring, dilate
// the pupil slightly for indoor light and let the glossy cornea catch the key.
const irisShader = `
  vec2 eyeUV = vMapUv - 0.5;
  eyeUV *= mix(0.86, 1.0, smoothstep(0.18, 0.48, length(eyeUV)));
  diffuseColor *= texture2D(map, eyeUV + 0.5);
  float radius = length(eyeUV);
  float iris = 1.0 - smoothstep(0.14, 0.163, radius);
  float luminance = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  vec3 pigment = mix(diffuseColor.rgb, irisTint * luminance, irisStrength);
  pigment *= 1.0 - 0.78 * smoothstep(0.104, 0.15, radius);
  pigment *= smoothstep(0.058, 0.064, radius);
  diffuseColor.rgb = mix(diffuseColor.rgb, pigment, iris);
  diffuseColor.rgb *= 0.46 + 0.54 * smoothstep(-0.09, 0.04, eyeUV.y);
`;

function shade(material, key, uniforms, declarations, fragment, afterLighting = '') {
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = `${declarations}\n${shader.fragmentShader}`
      .replace('#include <map_fragment>', fragment)
      .replace('#include <opaque_fragment>', `${afterLighting}\n#include <opaque_fragment>`);
  };
}

/** Own only the additional mask and material copies. The GLB cache owns all source maps. */
export function createPortraitMaterials({ slots }) {
  const copies = [];
  const copy = mesh => {
    const source = mesh.material;
    const material = source.clone();
    copies.push({ mesh, source, material });
    mesh.material = material;
    return material;
  };
  const brow = browTexture();
  const strength = { value: 0 };
  const skin = copy(slots.head);
  if (brow) shade(skin, 'dcc-brows', { browMask: { value: brow }, browStrength: strength },
    'uniform sampler2D browMask; uniform float browStrength;', `
    #include <map_fragment>
    vec2 browUV = (vMapUv - vec2(0.25, 0.23)) * vec2(2.0, 8.0);
    float hairs = texture2D(browMask, browUV).a * browStrength;
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.017, .008, .005), min(1.0, hairs * 1.15));
  `, `
    // The export has no animated normal maps for the eyelid fold.
    vec2 lid = (vec2(abs(vMapUv.x - .5), vMapUv.y) - vec2(.127, .382)) / vec2(.076, .04);
    float fold = 1.0 - smoothstep(.55, 1.15, length(lid));
    outgoingLight -= totalSpecular * max(hairs, fold * .94);
  `);
  const irisTint = { value: new Color() };
  const irisStrength = { value: 0 };
  for (const mesh of [slots.eyeleft, slots.eyeright]) {
    const eye = copy(mesh);
    eye.normalScale.multiplyScalar(.05);
    eye.roughness = .18;
    shade(eye, 'dcc-iris', { irisTint, irisStrength }, 'uniform vec3 irisTint; uniform float irisStrength;', irisShader);
  }
  if (slots.eyelashes?.material.map?.name === 'Eyelashes_Color') {
    const lashes = copy(slots.eyelashes);
    lashes.side = DoubleSide;
    lashes.transparent = true;
    lashes.depthWrite = false;
    lashes.roughness = .8;
    // The baked lash cards are almost entirely transparent. Bias down one
    // mip level to keep the tapered tips from vanishing at call size.
    shade(lashes, 'dcc-lashes', {}, '', `
      diffuseColor *= texture2D(map, vMapUv, -1.0);
      diffuseColor.a = min(1.0, diffuseColor.a * 1.65);
    `, 'outgoingLight -= totalSpecular * .9;');
  }
  if (slots.teeth?.material.map?.name === 'Teeth_Color') {
    // Front teeth are at the centre of the upper UV strip. Attenuate the
    // molars and tongue inside the mouth instead of lighting them like skin.
    const mouth = copy(slots.teeth);
    mouth.roughness = .65;
    shade(mouth, 'dcc-mouth', {}, '', '#include <map_fragment>', `
      float front = 1.0 - smoothstep(.09, .31, abs(vMapUv.x - .5));
      float enamel = front * (1.0 - smoothstep(.31, .40, vMapUv.y));
      outgoingLight = (outgoingLight - .94 * totalSpecular) * mix(.065, .52, enamel);
    `);
  }
  // An empty black FBX substitute for translucent eye/mouth membranes
  // otherwise leaves opaque fragments across the lids during a blink.
  for (const mesh of [slots.cartilage, slots.saliva]) {
    if (mesh && !mesh.material.map && mesh.material.color.getHex() === 0) {
      copy(mesh).visible = false;
    }
  }
  return {
    update({ brows, iris, finish }) {
      strength.value = brows;
      skin.roughness = .38 + finish * .34;
      irisStrength.value = iris === 'original' ? 0 : 1;
      irisTint.value.fromArray(irisColors[iris] ?? irisColors.hazel);
    },
    dispose() {
      for (const { mesh, material, source } of copies) {
        mesh.material = source;
        material.dispose();
      }
      brow?.dispose();
    },
  };
}
