/** Render a locally assigned, self-contained face rig on the call surface. */
import { useEffect, useState } from 'react';
import { LoadingManager } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { getVoiceRigModelUrl, inspectVoiceRigGlb, MAX_VOICE_RIG_BYTES } from '../../../../server/lib/voice/riggedAvatar.js';
import { WebGLCanvasGuard } from '../../lib/three/WebGLCanvasGuard.jsx';
import { isWebGLAvailable } from '../../lib/webglSupport.js';
import { bindVoiceRig } from './voiceRigModel.js';
import VoiceRigCanvas from './VoiceRigCanvas.jsx';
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
  for (const resource of resources) {
    if (resource.isTexture) resource.image?.close?.();
    resource.dispose();
  }
}

async function loadVoiceRig(url, signal) {
  const response = await fetch(url, { signal, credentials: 'same-origin', redirect: 'error' });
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
  signal.throwIfAborted();
  inspectVoiceRigGlb(buffer);
  const manager = new LoadingManager();
  // The verified binary has no URI references. Embedded image decoding in
  // GLTFLoader creates blob URLs; nothing else should leave this viewer.
  manager.setURLModifier(url => {
    if (url.startsWith('blob:')) return url;
    throw new Error('Rig model attempted an external resource request.');
  });
  const gltf = await new GLTFLoader(manager).parseAsync(buffer.buffer, '');
  try {
    return bindVoiceRig(gltf.scene, gltf.asset?.extras?.portraitCamera);
  } catch (error) {
    disposeScene(gltf.scene);
    throw error;
  }
}

export default function RiggedVoicePortrait({ avatarFilename, rig, idleEnabled = true, stage, lipSyncDriver }) {
  const reduced = usePrefersReducedMotion();
  const url = getVoiceRigModelUrl(rig);
  const supported = isWebGLAvailable();
  const [visible, setVisible] = useState(() => !document.hidden);
  const [model, setModel] = useState(null);
  const [painted, setPainted] = useState(false);
  const [failure, setFailure] = useState(null);
  const [retry, setRetry] = useState(0);
  useVisibilityEvent(() => setVisible(!document.hidden));
  useEffect(() => {
    if (reduced || !supported || !url) return undefined;
    const abort = new AbortController();
    let owned;
    setFailure(null);
    loadVoiceRig(url, abort.signal).then(loaded => {
      if (abort.signal.aborted) { disposeScene(loaded.scene); return; }
      owned = loaded;
      setModel(loaded);
    }).catch(error => {
      if (!abort.signal.aborted) setFailure(error.message);
    });
    return () => {
      abort.abort();
      if (owned) disposeScene(owned.scene);
      setModel(null);
      setPainted(false);
    };
  }, [reduced, supported, url, retry]);
  const showModel = model && !failure && visible && !reduced;
  return (
    <div className="w-full max-w-full" data-rig-ready={Boolean(painted && showModel)}>
      <div className="relative aspect-square overflow-hidden bg-port-card">
        <AvatarPortrait filename={avatarFilename} cover alt="Call avatar" className={`block size-full object-cover ${painted && showModel ? 'invisible' : ''}`} />
        {showModel && (
          <div className={`absolute inset-0 bg-radial from-port-border to-port-bg ${painted ? '' : 'invisible'}`}>
            <WebGLCanvasGuard errorFallback={null} onError={error => { setFailure(error.message); setPainted(false); }}>
              <VoiceRigCanvas model={model} framing={rig.camera ?? model.portrait?.camera ?? rig.portraitCamera} portraitLook={rig.portraitLook}
                onReady={() => setPainted(true)} idleEnabled={idleEnabled} stage={stage} lipSyncDriver={lipSyncDriver} />
            </WebGLCanvasGuard>
          </div>
        )}
        {!model && !failure && !reduced && supported && url && (
          <span role="status" className="port-media-overlay absolute inset-x-0 bottom-0 py-1 text-center text-xs">Loading 3D portrait…</span>
        )}
      </div>
      {failure && (
        <div role="status" className="px-2 py-1 text-center text-xs text-port-text-muted">
          Rig unavailable. Using still portrait. {failure}{' '}
          <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => setRetry(n => n + 1)}>Retry</button>
        </div>
      )}
    </div>
  );
}
