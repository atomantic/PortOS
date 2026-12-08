/**
 * Serves and emits the pinned `walzerjs` runtime assets directly from
 * `node_modules/walzerjs` so no third-party WASM, worklet, or notice copies
 * are committed to this repository (#22108).
 *
 * Served under `/walzer/` in dev and emitted under `walzer/` in build:
 *   - `engine/music-engine.wasm`
 *   - `engine/worklet.js`
 *   - `THIRD_PARTY_NOTICES.txt`
 *   - `compiler.js` (classic-script wrapper of `dist-lib/index.js` for the
 *     network-blocked compile iframe, exposing `window.__walzer`)
 */

import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';

const STATIC_ASSETS = [
  {
    urlPath: '/walzer/engine/music-engine.wasm',
    fileName: 'walzer/engine/music-engine.wasm',
    pkgRel: 'public/engine/music-engine.wasm',
    contentType: 'application/wasm',
  },
  {
    urlPath: '/walzer/engine/worklet.js',
    fileName: 'walzer/engine/worklet.js',
    pkgRel: 'public/engine/worklet.js',
    contentType: 'text/javascript; charset=utf-8',
  },
  {
    urlPath: '/walzer/THIRD_PARTY_NOTICES.txt',
    fileName: 'walzer/THIRD_PARTY_NOTICES.txt',
    pkgRel: 'public/THIRD_PARTY_NOTICES.txt',
    contentType: 'text/plain; charset=utf-8',
  },
];

const COMPILER_URL_PATH = '/walzer/compiler.js';
const COMPILER_FILE_NAME = 'walzer/compiler.js';

/**
 * Turn `walzerjs/dist-lib/index.js` (ESM) into a self-contained classic script
 * that runs inside an opaque-origin `srcdoc` iframe with `connect-src 'none'`.
 * Only the compiler surface (`evaluate`, `compileProgram`, `validateScore`,
 * `EvaluationError`, `CompileError`) is exposed on `window.__walzer`.
 */
export function buildWalzerCompilerScript(esmSource) {
  const transformed = esmSource
    .replaceAll('import.meta.env', 'undefined')
    .replaceAll('import.meta.url', '"https://walzer.local/dist-lib/index.js"')
    .replace(/\bexport\s*\{[\s\S]*?\}\s*;?\s*$/, '');
  return `(() => {\n${transformed}\nwindow.__walzer = Object.freeze({ evaluate, compileProgram, validateScore, EvaluationError, CompileError });\n})();\n`;
}

export function walzerAssets(configDir) {
  const pkgRoot = resolve(configDir, 'node_modules/walzerjs');
  let compilerCache = null;

  const getCompilerBytes = () => {
    if (!compilerCache) {
      const esm = readFileSync(resolve(pkgRoot, 'dist-lib/index.js'), 'utf8');
      compilerCache = Buffer.from(buildWalzerCompilerScript(esm), 'utf8');
    }
    return compilerCache;
  };

  return {
    name: 'portos-walzer-assets',
    apply: (config) => resolve(config.root ?? process.cwd()) === configDir,
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const cleanPath = (req.url || '').split('?')[0];
        if (cleanPath === COMPILER_URL_PATH) {
          if (!existsSync(resolve(pkgRoot, 'dist-lib/index.js'))) return next();
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(getCompilerBytes());
          return;
        }
        const asset = STATIC_ASSETS.find((entry) => entry.urlPath === cleanPath);
        if (!asset) return next();
        const absPath = resolve(pkgRoot, asset.pkgRel);
        if (!existsSync(absPath)) return next();
        res.setHeader('Content-Type', asset.contentType);
        res.setHeader('Cache-Control', 'no-cache');
        res.end(readFileSync(absPath));
      });
    },
    generateBundle() {
      if (!existsSync(pkgRoot)) return;
      for (const asset of STATIC_ASSETS) {
        const absPath = resolve(pkgRoot, asset.pkgRel);
        if (!existsSync(absPath)) continue;
        this.emitFile({
          type: 'asset',
          fileName: asset.fileName,
          source: readFileSync(absPath),
        });
      }
      if (existsSync(resolve(pkgRoot, 'dist-lib/index.js'))) {
        this.emitFile({
          type: 'asset',
          fileName: COMPILER_FILE_NAME,
          source: getCompilerBytes(),
        });
      }
    },
  };
}
