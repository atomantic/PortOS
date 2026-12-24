/**
 * Allowlist of developer-tool caches PortOS may clear, with their fixed locations and in-use patterns.
 *
 * Every entry must be rebuilt or downloaded again by its own tool with no user data lost. Locations are
 * fixed on purpose: a cache moved by an environment variable is left alone, so no setting can point a
 * delete at another folder. `busy` matches one full command line of a process that may be using the cache.
 */

import { join } from 'node:path';

const HOST_CACHES = [
  {
    id: 'cache:uv', label: 'uv package cache', reason: 'uv downloads Python packages again when a project needs them.',
    paths: { darwin: ['.cache', 'uv'], linux: ['.cache', 'uv'], win32: ['AppData', 'Local', 'uv', 'cache'] },
    busy: /(?:^|[\\/])uvx?(?:\.exe)?(?:\s|$)/,
  },
  {
    id: 'cache:npm', label: 'npm download cache', reason: 'npm downloads packages again on the next install.',
    paths: { darwin: ['.npm', '_cacache'], linux: ['.npm', '_cacache'], win32: ['AppData', 'Local', 'npm-cache', '_cacache'] },
    busy: /\bnpm(?:-cli\.js)?["']?\s+(?:ci|i|install|add|update|cache)\b/,
  },
  {
    id: 'cache:pip', label: 'pip download cache', reason: 'pip downloads wheels again when they are needed.',
    paths: { darwin: ['Library', 'Caches', 'pip'], linux: ['.cache', 'pip'], win32: ['AppData', 'Local', 'pip', 'Cache'] },
    busy: /\bpip[\d.]*["']?\s+(?:install|download|wheel)\b/,
  },
  {
    id: 'cache:homebrew', label: 'Homebrew downloads', reason: 'Installed packages stay. Homebrew downloads installers again when needed.',
    paths: { darwin: ['Library', 'Caches', 'Homebrew'], linux: ['.cache', 'Homebrew'] },
    busy: /[\\/]brew\.(?:rb|sh)\b|(?:^|[\\/])brew\s+(?:install|upgrade|reinstall|fetch)\b/,
  },
  {
    id: 'cache:go-build', label: 'Go build cache', reason: 'The next Go build is slower while it recompiles.',
    paths: { darwin: ['Library', 'Caches', 'go-build'], linux: ['.cache', 'go-build'], win32: ['AppData', 'Local', 'go-build'] },
    busy: /(?:^|[\\/])go(?:\.exe)?\s+(?:build|test|run|install|vet|generate)\b/,
  },
  {
    id: 'cache:grype', label: 'grype vulnerability database', reason: 'grype downloads its database again on the next scan.',
    paths: { darwin: ['Library', 'Caches', 'grype'], linux: ['.cache', 'grype'] },
    busy: /(?:^|[\\/])grype(?:\s|$)/,
  },
  {
    id: 'cache:xcode-derived-data', label: 'Xcode DerivedData', reason: 'The next Xcode build is slower while it rebuilds and indexes.',
    paths: { darwin: ['Library', 'Developer', 'Xcode', 'DerivedData'] },
    busy: /\/Contents\/MacOS\/Xcode(?:\s|$)|(?:^|\/)(?:xcodebuild|swift-build|XCBBuildService|SWBBuildService)(?:\s|$)/,
  },
];

/** The allowlisted caches that exist as a concept on this platform, with absolute paths under `home`. */
export const resolveHostCaches = ({ home, platform = process.platform }) => HOST_CACHES
  .filter((cache) => cache.paths[platform])
  .map(({ paths, ...cache }) => ({ ...cache, path: join(home, ...paths[platform]) }));

/**
 * Whether any command line may be using the cache, by its tool or by a path inside it (an app run from
 * DerivedData, a Python tool run from uv's cache). An unreadable process list counts as in use.
 */
export const isHostCacheBusy = (cache, commands) => (
  !Array.isArray(commands) || commands.some((command) => cache.busy.test(command) || command.includes(cache.path))
);
