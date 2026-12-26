/** Download and decode self-contained Catalog avatar GLBs without resolving asset URLs. */
import { LoadingManager } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { parseGlb } from '../../../../server/lib/humanoidAvatars/metahumanImport.js';
import { isRigMediaKey, MAX_VOICE_RIG_BYTES } from '../../../../server/lib/voice/riggedAvatar.js';

export async function loadPrevizAvatar(mediaKey, signal) {
  if (!isRigMediaKey(mediaKey)) throw new Error('Invalid Catalog avatar model key.');
  const response = await fetch(`/data/models/${encodeURIComponent(mediaKey)}`, { signal, credentials: 'same-origin', redirect: 'error' });
  if (!response.ok || !response.body) throw new Error('Catalog avatar model is unavailable.');

  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    if (Number(response.headers.get('Content-Length')) > MAX_VOICE_RIG_BYTES) throw new Error('Catalog avatar exceeds 128 MiB.');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_VOICE_RIG_BYTES) throw new Error('Catalog avatar exceeds 128 MiB.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const buffer = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  parseGlb(buffer);
  signal.throwIfAborted();
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith('blob:')) return url;
    throw new Error('Catalog avatar attempted to load an external resource.');
  });
  return new GLTFLoader(manager).parseAsync(buffer.buffer, '');
}

export function disposePrevizAvatar(scene) {
  const resources = new Set();
  const images = new Set();
  scene.traverse((node) => {
    if (node.geometry) resources.add(node.geometry);
    if (node.skeleton) resources.add(node.skeleton);
    for (const material of [node.material].flat().filter(Boolean)) {
      resources.add(material);
      for (const value of Object.values(material)) {
        if (!value?.isTexture) continue;
        resources.add(value);
        if (typeof value.image?.close === 'function') images.add(value.image);
      }
    }
  });
  for (const resource of resources) resource.dispose();
  for (const image of images) image.close();
}
