/**
 * Portable contract for a self-contained glTF face rig and its optional camera.
 *
 * The browser checks the same bytes before GLTFLoader can resolve resources.
 * The face must expose concrete OpenXR morph targets for the speech driver.
 */
import { isHumanoidAvatarId } from '../humanoidAvatars/humanoidAvatarSpec.js';
import { normalizePortraitLook } from '../humanoidAvatars/portraitLook.js';

export const VOICE_AVATAR_RENDERERS = Object.freeze(['auto', 'still', 'rigged']);
export const VOICE_RIG_LIP_SYNC_DRIVERS = Object.freeze(['baseline', 'callable-tiny']);
export const MAX_VOICE_RIG_BYTES = 128 * 1024 * 1024;
export const RIG_MOUTH_TARGETS = Object.freeze([
  'jaw_drop', 'lip_pressor_l', 'lip_pressor_r', 'lip_pucker_l', 'lip_pucker_r',
  'lip_stretcher_l', 'lip_stretcher_r', 'lip_funneler_lb', 'lip_funneler_rb',
  'lip_funneler_lt', 'lip_funneler_rt', 'lip_corner_puller_l', 'lip_corner_puller_r',
  'lip_suck_lb', 'lip_suck_rb', 'tongue_out', 'tongue_up', 'eyes_closed_l', 'eyes_closed_r',
]);

export const isRigMediaKey = (value) => typeof value === 'string' && value.length <= 255
  && /^[^/\\\0]+\.glb$/i.test(value) && !value.startsWith('.');

export const isRigCamera = (camera) => camera && Number.isFinite(camera.height)
  && camera.height > 0 && Array.isArray(camera.target) && camera.target.length === 3
  && camera.target.every(Number.isFinite);

export const sameRigCamera = (a, b) => a === b || (!a && !b)
  || Boolean(isRigCamera(a) && isRigCamera(b) && a.height === b.height && a.target.every((v, i) => v === b.target[i]));

const copyCamera = ({ height, target }) => ({ height, target: [...target] });

// Cast attachments are snapshots. An explicit crop wins, then the renderer's
// face fit, with the saved portraitCamera as a fallback.
export function snapshotRigPortrait({ portraitCamera, portraitLook }) {
  const hasLook = portraitLook && typeof portraitLook === 'object' && !Array.isArray(portraitLook);
  return {
    ...(isRigCamera(portraitCamera) && { portraitCamera: copyCamera(portraitCamera) }),
    ...(hasLook && { portraitLook: normalizePortraitLook(portraitLook) }),
  };
}

// Imported models can have all 19 target names padded with inert shapes.
// Generated rigs predate the importer’s readiness flag and still undergo byte validation.
export const isHumanoidVoiceReady = (build) => Boolean(build)
  && build.lipSyncStatus !== 'partial' && build.lipSyncStatus !== 'none'
  && (build.voiceLipSyncReady === true || (build.backend !== 'metahuman' && build.voiceLipSyncReady === undefined));

// A rename or Cast link leaves the geometry (and any loaded model) intact.
export const humanoidModelRevision = (record) => record.build?.builtAt || record.updatedAt || record.createdAt || '1';

export function normalizeVoiceRig(value) {
  if (!value) return null;
  const { mediaKey, humanoidAvatarId } = value;
  if (mediaKey !== undefined ? (humanoidAvatarId !== undefined || !isRigMediaKey(mediaKey)) : !isHumanoidAvatarId(humanoidAvatarId)) return null;
  const rig = mediaKey !== undefined ? { mediaKey, ...snapshotRigPortrait(value) } : { humanoidAvatarId };
  if (Object.hasOwn(value, 'sourceAvatar')) rig.sourceAvatar = value.sourceAvatar;
  if (isRigCamera(value.camera)) {
    rig.camera = copyCamera(value.camera);
    if (humanoidAvatarId && isRigCamera(value.cameraBase)) rig.cameraBase = copyCamera(value.cameraBase);
  }
  return rig;
}

export function getVoiceRigModelUrl(rig) {
  if (rig?.unavailable) return null;
  if (isHumanoidAvatarId(rig?.humanoidAvatarId)) {
    const version = rig.revision ? `?v=${encodeURIComponent(rig.revision)}` : '';
    return `/api/humanoid-avatars/${encodeURIComponent(rig.humanoidAvatarId)}/model.glb${version}`;
  }
  return isRigMediaKey(rig?.mediaKey) ? `/data/models/${encodeURIComponent(rig.mediaKey)}` : null;
}

const reject = (message) => { throw new Error(message); };

export function inspectVoiceRigGlb(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 20 || bytes.byteLength > MAX_VOICE_RIG_BYTES) reject('Rig file is empty or exceeds 128 MiB.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2
    || view.getUint32(8, true) !== bytes.length) reject('Expected a complete binary glTF 2 model.');
  const jsonLength = view.getUint32(12, true);
  const jsonEnd = 20 + jsonLength;
  if (view.getUint32(16, true) !== 0x4e4f534a || jsonEnd + 8 > bytes.length || jsonLength % 4) reject('Invalid GLB JSON chunk.');
  const binaryLength = view.getUint32(jsonEnd, true);
  if (view.getUint32(jsonEnd + 4, true) !== 0x004e4942 || jsonEnd + 8 + binaryLength !== bytes.length || binaryLength % 4) reject('Expected one embedded binary chunk.');
  let doc;
  try { doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, jsonEnd)).trimEnd()); }
  catch { reject('Invalid GLB JSON.'); }
  if (!doc || doc.asset?.version !== '2.0' || !Array.isArray(doc.buffers) || doc.buffers.length !== 1
    || !Number.isSafeInteger(doc.buffers[0]?.byteLength) || doc.buffers[0].byteLength <= 0
    || doc.buffers[0].byteLength > binaryLength || binaryLength - doc.buffers[0].byteLength > 3) reject('Rig must contain one embedded glTF buffer.');
  // GLTFLoader must not retrieve a URL from a user-selected asset. Check even
  // optional extensions; no data/blob URI in the JSON is needed for binary glTF.
  const queue = [doc];
  while (queue.length) {
    const item = queue.pop();
    if (!item || typeof item !== 'object') continue;
    if (Object.hasOwn(item, 'uri')) reject('Rig must embed all buffers and images, with no URI references.');
    for (const value of Object.values(item)) if (value && typeof value === 'object') queue.push(value);
  }
  if (!Array.isArray(doc.bufferViews) || !Array.isArray(doc.accessors) || !Array.isArray(doc.meshes)
    || !Array.isArray(doc.nodes)) reject('Rig has no mesh data.');
  for (const b of doc.bufferViews) {
    const offset = b?.byteOffset ?? 0;
    if (b?.buffer !== 0 || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(b.byteLength) || b.byteLength <= 0 || offset + b.byteLength > doc.buffers[0].byteLength) reject('Invalid embedded buffer view.');
  }
  // A tiny file must not request huge allocations through accessor counts,
  // omitted buffer views or offsets. This pilot accepts dense GLB accessors.
  const componentBytes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  const shapes = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
  for (const a of doc.accessors) {
    const component = componentBytes[a?.componentType];
    const shape = shapes[a?.type];
    const b = doc.bufferViews[a?.bufferView];
    if (!component || !shape || !b || a.sparse || !Number.isSafeInteger(a.count) || a.count <= 0) reject('Rig requires dense, bounded accessors.');
    const element = a.type.startsWith('MAT') ? Math.ceil(Math.sqrt(shape) * component / 4) * 4 * Math.sqrt(shape) : component * shape;
    const stride = b.byteStride ?? element;
    const offset = a.byteOffset ?? 0;
    if (!Number.isSafeInteger(stride) || stride < element || !Number.isSafeInteger(offset) || offset < 0
      || offset + stride * (a.count - 1) + element > b.byteLength) reject('Rig accessor exceeds its embedded buffer.');
  }
  const face = doc.meshes.find(mesh => {
    const names = mesh?.extras?.targetNames;
    if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && /^[a-z0-9_]{1,128}$/i.test(name)) || !RIG_MOUTH_TARGETS.every(name => names.includes(name))
      || new Set(names).size !== names.length || !Array.isArray(mesh.primitives)) return false;
    return mesh.primitives.some(p => Array.isArray(p?.targets) && p.targets.length === names.length
      && RIG_MOUTH_TARGETS.every(name => {
        const accessor = doc.accessors[p.targets[names.indexOf(name)]?.POSITION];
        return accessor?.type === 'VEC3' && accessor.componentType === 5126 && accessor.count > 0;
      }));
  });
  if (!face) reject('Rig needs the named OpenXR mouth, tongue and blink morph targets.');
  return { morphCount: face.extras.targetNames.length };
}
