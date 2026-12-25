import { renderChimeraVoice } from '../../../services/apiTracks';
import { fetchSynthLibrarySample } from '../../../services/apiMusic';
import {
  LIBRARY_SAMPLE_SECONDS, LIBRARY_SAMPLE_WAV_HEADER_BYTES, librarySampleKey, SYNTH_SAMPLE_RATE, SYNTH_SAMPLE_TOTAL_FRAMES,
} from '../../../../../server/lib/songSynth/songSynthSample.js';

// Local imports and recordings stay in the browser.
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
const MAX_FRAMES = SYNTH_SAMPLE_RATE * 120;
const MAX_CACHED_LIBRARY_SAMPLES = 64;
const libraryCache = new Map();
const libraryLoads = new Map();
let cachedFrames = 0;
let decodeTail = Promise.resolve();

async function libraryPcm(sample) {
  const key = librarySampleKey(sample);
  const cached = libraryCache.get(key);
  if (cached) {
    libraryCache.delete(key);
    libraryCache.set(key, cached);
    return cached;
  }
  if (libraryLoads.has(key)) return libraryLoads.get(key);
  const load = decodeTail.then(async () => {
    const bytes = await fetchSynthLibrarySample(sample);
    const length = bytes.byteLength - LIBRARY_SAMPLE_WAV_HEADER_BYTES;
    if (length <= 0 || length % 4 || length > SYNTH_SAMPLE_RATE * LIBRARY_SAMPLE_SECONDS * 4) {
      throw new Error('The library sample returned invalid audio.');
    }
    const pcm = new Float32Array(bytes, LIBRARY_SAMPLE_WAV_HEADER_BYTES);
    while (libraryCache.size >= MAX_CACHED_LIBRARY_SAMPLES || cachedFrames + pcm.length > SYNTH_SAMPLE_TOTAL_FRAMES) {
      const oldest = libraryCache.keys().next().value;
      cachedFrames -= libraryCache.get(oldest).length;
      libraryCache.delete(oldest);
    }
    libraryCache.set(key, pcm);
    cachedFrames += pcm.length;
    return pcm;
  }).finally(() => libraryLoads.delete(key));
  libraryLoads.set(key, load);
  decodeTail = load.catch(() => {});
  return load;
}
async function decode(bytes) {
  const context = new OfflineAudioContext(1, 1, SYNTH_SAMPLE_RATE);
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

export async function sampleAudio(sample) {
  if (sample.origin === 'library') {
    const pcm = await libraryPcm(sample);
    return new Blob([pcm.buffer], { type: 'audio/wav' });
  }
  return sample.origin === 'chimera' ? renderChimeraVoice(sample.phrase, { silent: true }) : originalSample(sample.id);
}

export async function loadSamplePcm(sample) {
  if (!sample) return null;
  if (sample.origin === 'library') return libraryPcm(sample);
  const blob = await sampleAudio(sample);
  return decode(await blob.arrayBuffer());
}

export async function resolveSamples(score) {
  const samples = new Map();
  let frames = 0;
  let localFrames = 0;
  for (const track of score.tracks) {
    for (const layer of track.layers) {
      if (!layer.sample) continue;
      const { sample } = layer;
      const library = sample.origin === 'library';
      const id = library ? librarySampleKey(sample)
        : sample.origin === 'chimera' ? JSON.stringify(sample.phrase) : sample.id;
      if (!samples.has(id)) {
        const pcm = library ? await libraryPcm(sample) : await decode(await (await sampleAudio(sample)).arrayBuffer());
        frames += pcm.length;
        if (!library) localFrames += pcm.length;
        if (frames > SYNTH_SAMPLE_TOTAL_FRAMES || localFrames > MAX_FRAMES * 4) throw new Error('Reduce the total size of loaded samples.');
        samples.set(id, pcm);
      }
      layer.pcm = samples.get(id);
    }
  }
}
