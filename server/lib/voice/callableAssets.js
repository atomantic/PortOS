/** Optional Callable Tiny v0.9.0 / ORT 1.31.1: audited immutable allowlist. Data only; safe to import in the client. */
// Exact pins passed the network-denied opaque Chromium 156 Linux x86 browser
// proof (134/134 finite frames). Any new model or runtime pin must repeat it.
export const CALLABLE_BROWSER_VERIFIED = true;
export const CALLABLE_VERSION = "0.9.0";
export const CALLABLE_ASSET_ROOT = "/api/voice/avatar/callable/assets/";
export const CALLABLE_ASSETS = Object.freeze({
  "LICENSE": {
    "package": "callable-npm",
    "bytes": 11358,
    "sha256": "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
  },
  "NOTICE": {
    "package": "callable-npm",
    "bytes": 331,
    "sha256": "fa2456fb1e0b44cf0e5272f920d7afb40f5c8f2330a7354552549dbe8e6a477f"
  },
  "js/arkit.js": {
    "package": "callable-npm",
    "bytes": 9738,
    "sha256": "a2207eba59da7f603ddc932cd5a29898af83e5e4f9ecf62f354b28b0a9f6fe3a"
  },
  "js/engine.js": {
    "package": "callable-npm",
    "bytes": 21288,
    "sha256": "0364796fa3b49a11c15f5ecdc2a6cf250b18889342c0118cc95798d16476e2ef"
  },
  "js/gnm.js": {
    "package": "callable-npm",
    "bytes": 2910,
    "sha256": "fd677efd83f0a6320407cc6b8ab7b7943522e97c4a1ab1f7a440c1cac93329c9"
  },
  "js/index.js": {
    "package": "callable-npm",
    "bytes": 4400,
    "sha256": "fc6dcb9d877ff4e190511c1f52b52e4b5624960a8546a101ace663a11f967399"
  },
  "models/arkit/arkit.bin": {
    "package": "callable-npm",
    "bytes": 39004,
    "sha256": "0ee5604ae982349cef02995946d87f9fa4f88adc8344980003255d5c0cba4745"
  },
  "models/arkit/arkit.json": {
    "package": "callable-npm",
    "bytes": 6085,
    "sha256": "c12ef8d4ffd529045bc9c5e2be4a2a14e39dfe41ba45bec220d97138c6a0c211"
  },
  "models/tiny/aud.onnx": {
    "package": "callable-npm",
    "bytes": 3776332,
    "sha256": "eeac98ab92be9b3ee81e1f388d1729ccf8ea12641c812e58948f5280ee59519e"
  },
  "models/tiny/ctx.onnx": {
    "package": "callable-npm",
    "bytes": 3690124,
    "sha256": "1dc07db3736feb4c90d31bd05b32e484b486004e31212190d482601dfd6b57b4"
  },
  "models/tiny/digit.onnx": {
    "package": "callable-npm",
    "bytes": 188788,
    "sha256": "ec88800e03c5b8796f1b5f2520c69b2a6fc236154a4f739b33c3f94c28e67a81"
  },
  "models/tiny/face.onnx": {
    "package": "callable-npm",
    "bytes": 364277,
    "sha256": "0c587f823ba99485386acc8616594fea0a9e23bc70510d80238ddb6a06dfe9fc"
  },
  "models/tiny/fe.onnx": {
    "package": "callable-npm",
    "bytes": 1242960,
    "sha256": "173c9991b2fa6c4c6391849885df2fe20ae74ec66333d7640d27dffef4eab824"
  },
  "models/tiny/gru.onnx": {
    "package": "callable-npm",
    "bytes": 1831631,
    "sha256": "eaf463ca3a7bab7cdaf7ff2da0aaf906c1f8bf6f4462748db1fceba7368bf6af"
  },
  "models/tiny/head.onnx": {
    "package": "callable-npm",
    "bytes": 337441,
    "sha256": "b6b269d9b23808fbf02c2ad81ce343478273fed5f281d16bb88c4c5ba74287cf"
  },
  "models/tiny/meta.json": {
    "package": "callable-npm",
    "bytes": 7779,
    "sha256": "cf8292969386c8d48135958d9d24d491ea0c8ac750b9fd23f2cd347a2d6abf6b"
  },
  "models/tiny/open.onnx": {
    "package": "callable-npm",
    "bytes": 27180,
    "sha256": "c995545a4183a16f8050c0b76fb525a277ce25716e33394db85186a27768c2bf"
  },
  "models/tiny/s0.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "9e4b9f10797699b9d8716d723b9b8c0782b7f3274a08372d2e18ee91269c102e"
  },
  "models/tiny/s1.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "a36d1801ac9c97698a214b8e1d51c093621e1d0ff3a1967dac956368c9cbed5b"
  },
  "models/tiny/t0.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "8a43ff199b5f4a1c74e3669e8f0bd753d5d9f95b5333f374cfb7730ad36df5d2"
  },
  "models/tiny/t1.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "187ad3f4635efb4dbb9fd6c5f4c0536a979ae13b51f6ff85d359eeec06fcbc2d"
  },
  "models/tiny/t2.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "97c71740b26a0e4f1b9b633855a9fbf620448f73c65d9d14ba5e0262f711da36"
  },
  "models/tiny/t3.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "2ed682599f486a446404d9102f25ed5eff17235560cbe066e9cbfd42faa0abbf"
  },
  "models/tiny/t4.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "08aec1891a4c268bcab1e408c8ce333a29e5903b482f9bef4f4eec9dbaddc170"
  },
  "models/tiny/t5.onnx": {
    "package": "callable-npm",
    "bytes": 604429,
    "sha256": "2724ca4ef09db798df2e59a2f67d7edd26c2216a08acd7cf4199038c3969a5b6"
  },
  "models/tiny/tables.bin": {
    "package": "callable-npm",
    "bytes": 130560,
    "sha256": "ebe246c3052bb1ae78dc6032db0933d374b6daa3aef1aec903b3198ebe68f94b"
  },
  "models/tiny/vqdec.onnx": {
    "package": "callable-npm",
    "bytes": 1247500,
    "sha256": "71cc57546afe0e906adf23ac254b236a1a469445a377cf5624ba9df9bacc9527"
  },
  "onnxruntime-LICENSE": {
    "package": "license",
    "bytes": 1073,
    "sha256": "2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c"
  },
  "onnxruntime-ThirdPartyNotices.txt": {
    "package": "license",
    "bytes": 338088,
    "sha256": "143764b952fdb1a7c69ce653bfba74a7744d6a8a573bfb73e235fba356c83de3"
  },
  "dist/ort-wasm-simd-threaded.mjs": {
    "package": "ort-npm",
    "bytes": 24738,
    "sha256": "30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3"
  },
  "dist/ort-wasm-simd-threaded.wasm": {
    "package": "ort-npm",
    "bytes": 14848852,
    "sha256": "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d"
  },
  "dist/ort.wasm.min.mjs": {
    "package": "ort-npm",
    "bytes": 53725,
    "sha256": "c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234"
  }
});
