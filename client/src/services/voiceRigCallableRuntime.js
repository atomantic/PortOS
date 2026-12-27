/** Load the exact local Callable Tiny set in an opaque worker from verified in-memory bytes only. */
import { CALLABLE_ARKIT_NAMES } from '../lib/voiceRigCallablePose.js';

export async function loadVoiceRigCallableRuntime(assets) {
  const bytes = name => {
    if (!Object.hasOwn(assets, name) || !(assets[name] instanceof ArrayBuffer)) throw new Error('Missing Callable Tiny asset');
    return assets[name];
  };
  const text = name => new TextDecoder().decode(bytes(name));
  const url = source => URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const engine = url(text('js/engine.js'));
  const arkitModule = url(text('js/arkit.js'));
  const gnm = url(text('js/gnm.js').replace("'./arkit.js'", JSON.stringify(arkitModule)));
  // Rewrite only the fixed relative imports in the exact pinned source.
  // Optional Node/CDN loaders are never invoked, and CSP denies network.
  const index = url(text('js/index.js')
    .replace("'./engine.js'", JSON.stringify(engine))
    .replace("'./arkit.js'", JSON.stringify(arkitModule))
    .replace("'./gnm.js'", JSON.stringify(gnm)));
  const ortModule = url(text('dist/ort.wasm.min.mjs'));
  const wasmModule = url(text('dist/ort-wasm-simd-threaded.mjs'));
  const { LipSync, Arkit, VERSION } = await import(index);
  const ort = await import(ortModule);
  if (VERSION !== '0.9.0') throw new Error('Unexpected Callable Tiny version');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = { mjs: wasmModule };
  ort.env.wasm.wasmBinary = bytes('dist/ort-wasm-simd-threaded.wasm');
  const settings = { ahead: 0, expressiveness: 2 };
  const model = await LipSync.load(ort, {
    model: 'tiny', load: async name => bytes('models/tiny/' + name), session: { executionProviders: ['wasm'] }, ...settings,
  });
  const arkit = await Arkit.load({ model: 'tiny', load: async name => bytes('models/arkit/' + name) });
  if (model.nano || arkit.names.length !== CALLABLE_ARKIT_NAMES.length || !arkit.names.every((name, index) => name === CALLABLE_ARKIT_NAMES[index])) {
    throw new Error('Unexpected Callable Tiny rig contract');
  }
  return { reset: () => model.reset(settings), process: samples => model.process(samples), convert: frame => arkit.convert(frame) };
}
