/** Load only the immutable local Callable Tiny set; the dedicated worker never sends speech over HTTP. */
import { CALLABLE_ASSETS, CALLABLE_ASSET_ROOT, CALLABLE_VERSION } from '../../../server/lib/voice/callableAssets.js';
import { CALLABLE_ARKIT_NAMES } from '../lib/voiceRigCallablePose.js';

export async function loadVoiceRigCallableRuntime() {
  if (!self.crypto?.subtle) throw new Error('Callable Tiny requires a secure browser context');
  const root = new URL(CALLABLE_ASSET_ROOT, self.location.origin);
  const assetUrl = name => {
    if (!Object.hasOwn(CALLABLE_ASSETS, name)) throw new Error('Unrecognized Callable Tiny asset');
    return new URL(name, root).href;
  };
  const allowed = new Set(Object.keys(CALLABLE_ASSETS).map(assetUrl));
  const nativeFetch = self.fetch.bind(self);
  // This dedicated worker has no other HTTP purpose. Keep even accidental
  // upstream fallback fetches on the verified local, read-only asset surface.
  self.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, root).href;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (!allowed.has(url) || method.toUpperCase() !== 'GET') throw new Error('Callable Tiny network request denied');
    return nativeFetch(url, { redirect: 'error', credentials: 'same-origin', cache: 'no-store' });
  };
  // Secure contexts supply SHA-256. An unsupported or insecure browser simply
  // keeps the default animation, rather than executing unverified model data.
  const verified = async name => {
    const pin = CALLABLE_ASSETS[name];
    const response = await self.fetch(assetUrl(name));
    if (!response.ok) throw new Error('Callable Tiny is unavailable');
    const bytes = await response.arrayBuffer();
    if (!self.crypto?.subtle || bytes.byteLength !== pin.bytes) throw new Error('Callable Tiny asset verification unavailable');
    const hash = [...new Uint8Array(await self.crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
    if (hash !== pin.sha256) throw new Error('Callable Tiny asset integrity check failed');
    return bytes;
  };
  // The server verifies every module before serving it. Static relative
  // imports resolve only to other allowlisted modules; no CDN or npm loader.
  const { LipSync, Arkit, VERSION } = await import(/* @vite-ignore */ assetUrl('js/index.js'));
  const ort = await import(/* @vite-ignore */ assetUrl('dist/ort.wasm.min.mjs'));
  if (VERSION !== CALLABLE_VERSION) throw new Error('Unexpected Callable Tiny version');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = {
    mjs: assetUrl('dist/ort-wasm-simd-threaded.mjs'),
    wasm: assetUrl('dist/ort-wasm-simd-threaded.wasm'),
  };
  ort.env.wasm.wasmBinary = await verified('dist/ort-wasm-simd-threaded.wasm');
  const settings = { ahead: 0, expressiveness: 2 };
  const model = await LipSync.load(ort, {
    model: 'tiny', load: name => verified('models/tiny/' + name), session: { executionProviders: ['wasm'] }, ...settings,
  });
  const arkit = await Arkit.load({ model: 'tiny', load: name => verified('models/arkit/' + name) });
  if (model.nano || arkit.names.length !== CALLABLE_ARKIT_NAMES.length || !arkit.names.every((name, index) => name === CALLABLE_ARKIT_NAMES[index])) {
    throw new Error('Unexpected Callable Tiny rig contract');
  }
  return { reset: () => model.reset(settings), process: samples => model.process(samples), convert: frame => arkit.convert(frame) };
}
