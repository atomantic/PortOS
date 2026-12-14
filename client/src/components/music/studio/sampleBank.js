import { renderChimeraVoice } from '../../../services/apiTracks';

// Imported audio stays in the browser. Generated vocals travel as editable phrases.
function access(id, blob) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('portos-synth', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('samples');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('samples', blob ? 'readwrite' : 'readonly');
      const store = tx.objectStore('samples');
      const result = blob ? store.put(blob, id) : store.get(id);
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FRAMES = 48000 * 120;
async function decode(bytes) {
  const context = new OfflineAudioContext(1, 1, 48000);
  const buffer = await context.decodeAudioData(bytes);
  if (!buffer.length || buffer.length > MAX_FRAMES) throw new Error('Choose a sample of up to two minutes.');
  const pcm = new Float32Array(buffer.length);
  for (let i = 0; i < buffer.numberOfChannels; i += 1) {
    const channel = buffer.getChannelData(i);
    for (let j = 0; j < pcm.length; j += 1) pcm[j] += channel[j] / buffer.numberOfChannels;
  }
  return pcm;
}

export async function importSample(blob) {
  if (!blob?.size || blob.size > MAX_BYTES) throw new Error('Choose audio up to 32 MiB.');
  const bytes = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const id = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
  await decode(bytes);
  await access(id, blob);
  return id;
}

export async function originalSample(id) {
  const blob = await access(id);
  if (!blob) throw new Error('Import the original sample ' + id.slice(0, 12) + ' below, then retry playback.');
  return blob;
}

export function sampleAudio(sample) {
  return sample.origin === 'chimera' ? renderChimeraVoice(sample.phrase, { silent: true }) : originalSample(sample.id);
}

export async function resolveSamples(score) {
  const samples = new Map();
  let frames = 0;
  for (const track of score.tracks) {
    for (const layer of track.layers) {
      if (!layer.sample) continue;
      const id = layer.sample.origin === 'chimera' ? JSON.stringify(layer.sample.phrase) : layer.sample.id;
      if (!samples.has(id)) {
        const pcm = await decode(await (await sampleAudio(layer.sample)).arrayBuffer());
        frames += pcm.length;
        if (frames > MAX_FRAMES * 4) throw new Error('Reduce the total size of loaded samples.');
        samples.set(id, pcm);
      }
      layer.pcm = samples.get(id);
    }
  }
}
