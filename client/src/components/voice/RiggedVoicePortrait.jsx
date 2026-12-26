/** Render a locally assigned, self-contained face rig on the call surface. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Box3, DirectionalLight, HemisphereLight, LoadingManager, NoToneMapping, OrthographicCamera, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { getVoiceRigModelUrl, inspectVoiceRigGlb, isRigCamera, MAX_VOICE_RIG_BYTES, RIG_MOUTH_TARGETS } from '../../../../server/lib/voice/riggedAvatar.js';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { WebGLCanvasGuard } from '../../lib/three/WebGLCanvasGuard.jsx';
import { useFrame } from '../../lib/three/sceneContext.jsx';
import { useSceneAttachment, useSceneObject } from '../../lib/three/sceneObject.js';
import { interpolateVoiceRigPose, NEUTRAL_RIG_POSE } from '../../lib/voiceRigMotion.js';
import { subscribeVoiceRigSpeech } from '../../services/voiceRigAudio.js';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion.js';
import { useVisibilityEvent } from '../../hooks/useVisibilityEvent.js';
import AvatarPortrait from './AvatarPortrait.jsx';

function disposeScene(scene) {
  const resources = new Set();
  scene.traverse(node => {
    if (node.geometry) resources.add(node.geometry);
    if (node.skeleton) resources.add(node.skeleton);
    for (const material of [node.material].flat().filter(Boolean)) {
      resources.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) resources.add(value);
    }
  });
  for (const resource of resources) resource.dispose();
}

async function loadVoiceRig(url, signal) {
  const response = await fetch(url, { signal, credentials: 'same-origin' });
  if (!response.ok) throw new Error('Rig model is unavailable on this instance.');
  if (Number(response.headers.get('Content-Length')) > MAX_VOICE_RIG_BYTES) throw new Error('Rig model exceeds 128 MiB.');
  // Bound untrusted chunked responses too; content-length is not a byte limit.
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Rig download failed.');
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_VOICE_RIG_BYTES) throw new Error('Rig model exceeds 128 MiB.');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const buffer = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.byteLength; }
  inspectVoiceRigGlb(buffer);
  const manager = new LoadingManager();
  // The verified binary has no URI references. Embedded image decoding in
  // GLTFLoader creates blob URLs; nothing else should leave this viewer.
  manager.setURLModifier(url => {
    if (url.startsWith('blob:')) return url;
    throw new Error('Rig model attempted an external resource request.');
  });
  const gltf = await new GLTFLoader(manager).parseAsync(buffer.buffer, '');
  let face;
  gltf.scene.traverse(node => {
    if (!face && node.morphTargetDictionary && RIG_MOUTH_TARGETS.every(name => Object.hasOwn(node.morphTargetDictionary, name))) face = node;
    if (node.isMesh) node.frustumCulled = false;
  });
  if (!face || !face.morphTargetInfluences) {
    disposeScene(gltf.scene);
    throw new Error('Rig face is missing required mouth and eyelid controls.');
  }
  const { scene } = gltf;
  const head = scene.getObjectByName('head') ?? scene.getObjectByName('mixamorigHead');
  const camera = gltf.asset?.extras?.portraitCamera;
  return { scene, face, head, portraitCamera: isRigCamera(camera) ? camera : null };
}

function frameCamera(model, config) {
  const bounds = new Box3().setFromObject(model.scene);
  const center = bounds.getCenter(new Vector3());
  const size = bounds.getSize(new Vector3());
  const height = config?.height ?? Math.max(size.y, size.x) * 1.05;
  const target = config?.target ? new Vector3(...config.target) : center;
  if (!Number.isFinite(height) || height <= 0 || ![target.x, target.y, target.z].every(Number.isFinite)) throw new Error('Rig geometry has invalid bounds.');
  const half = height / 2;
  const distance = Math.max(size.z * 2, height * 2, .01);
  const camera = new OrthographicCamera(-half, half, half, -half, distance * .001, distance * 10);
  camera.position.set(target.x, target.y, target.z + distance);
  camera.lookAt(target);
  return camera;
}

function RigScene({ model, onReady, idleEnabled }) {
  const pose = useRef(NEUTRAL_RIG_POSE);
  const lastPose = useRef(0);
  const started = useRef(false);
  const headBase = useMemo(() => model.head?.rotation.y ?? 0, [model]);
  useSceneAttachment(model.scene);
  useSceneObject(() => new HemisphereLight(0xffffff, 0x695d67, 2.2), []);
  useSceneObject(() => {
    const light = new DirectionalLight(0xffffff, 2);
    light.position.set(.4, .8, 1);
    return light;
  }, []);
  useEffect(() => {
    const off = subscribeVoiceRigSpeech(value => {
      pose.current = value;
      lastPose.current = performance.now();
      if (value === NEUTRAL_RIG_POSE) model.face.morphTargetInfluences.fill(0);
    });
    return () => { off(); model.face.morphTargetInfluences.fill(0); };
  }, [model]);
  useFrame(({ clock }, dt) => {
    // Don't hold a last phoneme indefinitely if the tap or browser pauses.
    const speech = performance.now() - lastPose.current < 200 ? pose.current : NEUTRAL_RIG_POSE;
    const elapsed = clock.elapsedTime;
    const blink = idleEnabled ? Math.max(0, 1 - Math.abs((elapsed % 5.1) - 4.7) / .11) : 0;
    interpolateVoiceRigPose(model.face.morphTargetInfluences, model.face.morphTargetDictionary, {
      ...speech, eyes_closed_l: blink, eyes_closed_r: blink,
    }, dt);
    // Limit the unreconstructed back/side surface to a small natural turn.
    if (model.head) model.head.rotation.y = headBase + (idleEnabled ? Math.sin(elapsed * .7) * .10 : 0);
    if (!started.current) { started.current = true; onReady(); }
  });
  return null;
}

export default function RiggedVoicePortrait({ avatarFilename, rig, idleEnabled = true }) {
  const reduced = usePrefersReducedMotion();
  const url = getVoiceRigModelUrl(rig);
  const cameraKey = JSON.stringify(rig.camera ?? null);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [model, setModel] = useState(null);
  const [painted, setPainted] = useState(false);
  const [failure, setFailure] = useState(null);
  useVisibilityEvent(() => setVisible(!document.hidden));
  useEffect(() => {
    if (reduced || !visible || !url) return undefined;
    const abort = new AbortController();
    let owned;
    setPainted(false);
    setFailure(null);
    loadVoiceRig(url, abort.signal).then(loaded => {
      if (abort.signal.aborted) { disposeScene(loaded.scene); return; }
      owned = loaded;
      const camera = frameCamera(loaded, JSON.parse(cameraKey) ?? loaded.portraitCamera);
      setModel({ ...loaded, camera });
    }).catch(error => {
      if (owned) { disposeScene(owned.scene); owned = undefined; }
      if (!abort.signal.aborted) setFailure(error.message);
    });
    return () => {
      abort.abort();
      if (owned) disposeScene(owned.scene);
      setModel(null);
      setPainted(false);
    };
  }, [reduced, visible, url, cameraKey]);
  const showModel = model && model.camera && !failure && visible && !reduced;
  return (
    <div className="w-full max-w-full" data-rig-ready={Boolean(painted && showModel)}>
      <div className="relative aspect-square overflow-hidden bg-port-card">
        <AvatarPortrait filename={avatarFilename} cover alt="Call avatar" className={`block size-full object-cover ${painted && showModel ? 'invisible' : ''}`} />
        {showModel && (
          <WebGLCanvasGuard
            unsupportedFallback={null}
            errorFallback={null}
            onError={error => { setFailure(error.message); setPainted(false); }}
          >
            <ThreeCanvas key={url} className="absolute inset-0 size-full" camera={model.camera} gl={{ toneMapping: NoToneMapping }} dpr={[1, 1.5]} decorative
              style={{ visibility: painted ? 'visible' : 'hidden' }}>
              <RigScene model={model} onReady={() => setPainted(true)} idleEnabled={idleEnabled} />
            </ThreeCanvas>
          </WebGLCanvasGuard>
        )}
      </div>
      {failure && <p role="status" className="px-2 pt-1 text-center text-xs text-port-text-muted">Rig unavailable. Using still portrait. {failure}</p>}
    </div>
  );
}
