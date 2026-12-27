#!/usr/bin/env node

// Decides whether a Dependabot pull request's CI run may be admitted.
//
// GitHub permits workflow reruns only to repository writers and preserves the
// original SHA/ref AND token restrictions. Do not replace this with a label:
// labels survive synchronize events and would approve unreviewed future code.
//
// By default (hold-all, fail-closed), every Dependabot PR stays held on
// attempt 1 until a repository writer triggers an explicit rerun. Workflows
// that want attempt-1 safe npm auto-admission must explicitly opt in by
// passing `--allow-auto-admit` (or `allowAutoAdmit: true`). Unknown CLI flags
// or unexpected positional arguments fail closed with a non-zero exit code.
//
// When `--allow-auto-admit` is enabled, attempt 1 may auto-admit a verified
// same-repo Dependabot PR ONLY when the exact PR merge-commit diff
// (`HEAD^1..HEAD`) is a safe npm patch/minor update:
//   - only `package.json` / `package-lock.json` inside an npm directory listed
//     in `HEAD^1:.github/dependabot.yml` whose `HEAD^1:<dir>/.npmrc` sets
//     `ignore-scripts=true`
//   - no mode changes, symlinks, submodules, or added/deleted/renamed files
//   - `package.json` edits only existing `dependencies`/`devDependencies`
//     versions upward within the same major (patch-only on 0.x, no prereleases)
//   - no package in `TRUSTED_REBUILD_PACKAGES` (which CI explicitly rebuilds
//     with `--ignore-scripts=false`) or any transitive lockfile dependency in
//     their base or head dependency closure
//   - every added/modified lockfile entry resolves from registry.npmjs.org with
//     a subresource integrity hash, is not a `link`, and introduces no new
//     `hasInstallScript: true`
// Anything outside this policy — including major bumps, 0.x minors,
// trusted-rebuild packages, github-actions/docker updates, workflows without
// `--allow-auto-admit`, or unreadable git state — fails closed and stays held
// for an explicit maintainer rerun.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isDirectlyInvoked } from './lib/directInvocation.js';

// Mirrors TRUSTED_REBUILDS in scripts/trusted-rebuilds.js without importing
// server/lib modules (this script runs from bare and sparse checkouts).
// scripts/ci-dependabot-admission.test.js fails if this drifts.
export const TRUSTED_REBUILD_PACKAGES = Object.freeze({
  server: Object.freeze(['node-pty', 'sharp']),
});

const HUMAN_ACTOR_RE = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i;
const BOT_ACTORS = ['dependabot', 'github-actions'];
const SEMVER_SPEC_RE = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/;
const INTEGRITY_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/;
const NPM_REGISTRY_PREFIX = 'https://registry.npmjs.org/';
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const ALLOWED_MANIFEST_FIELDS = new Set(['dependencies', 'devDependencies']);
const LOCK_DEP_MAP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const ROOT_DEP_MAP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const BUNDLED_DEP_FIELDS = ['bundledDependencies', 'bundleDependencies'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b)
      && a.length === b.length
      && a.every((item, idx) => deepEqual(item, b[idx]));
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length
    && aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
}

function stripYamlScalar(raw) {
  const withoutComment = raw.replace(/\s+#.*$/, '').trim();
  if ((withoutComment.startsWith('"') && withoutComment.endsWith('"'))
      || (withoutComment.startsWith("'") && withoutComment.endsWith("'"))) {
    return withoutComment.slice(1, -1).trim();
  }
  return withoutComment;
}

function normalizeDependabotDir(raw) {
  const cleaned = stripYamlScalar(raw);
  if (!cleaned || cleaned.includes('*') || cleaned.includes('..')) return null;
  const trimmed = cleaned.replace(/^\/+|\/+$/g, '');
  if (trimmed.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return trimmed === '' ? '' : null;
  }
  return trimmed;
}

/** Parse explicit npm directory entries from `.github/dependabot.yml`. */
export function parseDependabotNpmDirs(yamlText) {
  const dirs = new Set();
  if (typeof yamlText !== 'string') return dirs;
  const blocks = yamlText.split(/^ *- +package-ecosystem:\s*/m).slice(1);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    if (stripYamlScalar(lines[0] ?? '') !== 'npm') continue;
    let inDirectories = false;
    let dirKeyIndent = -1;
    for (const line of lines.slice(1)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = line.length - line.trimStart().length;
      if (inDirectories) {
        if (indent > dirKeyIndent && trimmed.startsWith('- ')) {
          const normalized = normalizeDependabotDir(trimmed.slice(2));
          if (normalized !== null) dirs.add(normalized);
          continue;
        }
        inDirectories = false;
      }
      const single = /^directory:\s*(.+)$/.exec(trimmed);
      if (single) {
        const normalized = normalizeDependabotDir(single[1]);
        if (normalized !== null) dirs.add(normalized);
        continue;
      }
      if (/^directories:\s*(?:#.*)?$/.test(trimmed)) {
        inDirectories = true;
        dirKeyIndent = indent;
      }
    }
  }
  return dirs;
}

/** True when an `.npmrc` file leaves `ignore-scripts=true` in effect. */
export function hasIgnoreScripts(npmrcText) {
  if (typeof npmrcText !== 'string') return false;
  let enabled = false;
  for (const rawLine of npmrcText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const match = /^ignore-scripts\s*=\s*(.+?)\s*$/.exec(line);
    if (match) enabled = match[1].toLowerCase() === 'true';
  }
  return enabled;
}

/** Classify a version spec transition; only same-major upward patch/minor (patch-only on 0.x) is safe. */
export function classifyVersionBump(fromSpec, toSpec) {
  if (typeof fromSpec !== 'string' || typeof toSpec !== 'string') return { safe: false, kind: 'invalid' };
  const fromMatch = SEMVER_SPEC_RE.exec(fromSpec);
  const toMatch = SEMVER_SPEC_RE.exec(toSpec);
  if (!fromMatch || !toMatch) return { safe: false, kind: 'non-semver' };
  if (fromMatch[1] !== toMatch[1]) return { safe: false, kind: 'range-change' };
  const [fromMajor, fromMinor, fromPatch] = fromMatch.slice(2).map(Number);
  const [toMajor, toMinor, toPatch] = toMatch.slice(2).map(Number);
  if (toMajor !== fromMajor) return { safe: false, kind: toMajor > fromMajor ? 'major' : 'downgrade' };
  if (fromMajor === 0) {
    if (toMinor !== fromMinor) return { safe: false, kind: toMinor > fromMinor ? '0.x-minor' : 'downgrade' };
    return toPatch > fromPatch
      ? { safe: true, kind: 'patch' }
      : { safe: false, kind: toPatch === fromPatch ? 'unchanged' : 'downgrade' };
  }
  if (toMinor > fromMinor) return { safe: true, kind: 'minor' };
  if (toMinor === fromMinor && toPatch > fromPatch) return { safe: true, kind: 'patch' };
  return { safe: false, kind: toMinor === fromMinor && toPatch === fromPatch ? 'unchanged' : 'downgrade' };
}

/** Parse NUL-delimited `git diff --raw -z` output into structured entries. */
export function parseRawDiffEntries(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  const tokens = raw.split('\0');
  const entries = [];
  let idx = 0;
  while (idx < tokens.length) {
    const header = tokens[idx];
    if (!header) {
      idx += 1;
      continue;
    }
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z]\d*)$/.exec(header);
    if (!match) return null;
    const status = match[3];
    const path = tokens[idx + 1];
    if (path === undefined) return null;
    if (status.startsWith('R') || status.startsWith('C')) {
      const extraPath = tokens[idx + 2];
      if (extraPath === undefined) return null;
      entries.push({ oldMode: match[1], newMode: match[2], status, path, extraPath });
      idx += 3;
    } else {
      entries.push({ oldMode: match[1], newMode: match[2], status, path });
      idx += 2;
    }
  }
  return entries;
}

function packageNameFromLockPath(pkgPath) {
  const marker = 'node_modules/';
  const last = pkgPath.lastIndexOf(marker);
  if (last === -1) return null;
  const name = pkgPath.slice(last + marker.length);
  return name || null;
}

function parseJsonObject(text) {
  if (typeof text !== 'string') return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function verifyManifestUpdate(dir, baseManifest, headManifest, trustedSet) {
  const topKeys = new Set([...Object.keys(baseManifest), ...Object.keys(headManifest)]);
  for (const key of topKeys) {
    if (ALLOWED_MANIFEST_FIELDS.has(key)) continue;
    if (!deepEqual(baseManifest[key], headManifest[key])) {
      return { ok: false, reason: `${dir}/package.json modifies disallowed field "${key}"` };
    }
  }
  const bumps = [];
  for (const section of ALLOWED_MANIFEST_FIELDS) {
    const baseDeps = baseManifest[section];
    const headDeps = headManifest[section];
    if (baseDeps === undefined && headDeps === undefined) continue;
    if (!isPlainObject(baseDeps) || !isPlainObject(headDeps)) {
      return { ok: false, reason: `${dir}/package.json changes structure of ${section}` };
    }
    const names = new Set([...Object.keys(baseDeps), ...Object.keys(headDeps)]);
    for (const pkg of names) {
      if (!Object.hasOwn(baseDeps, pkg)) return { ok: false, reason: `${dir}/package.json adds dependency ${pkg}` };
      if (!Object.hasOwn(headDeps, pkg)) return { ok: false, reason: `${dir}/package.json removes dependency ${pkg}` };
      if (baseDeps[pkg] === headDeps[pkg]) continue;
      if (trustedSet.has(pkg)) return { ok: false, reason: `touches trusted-rebuild package ${pkg}` };
      const bump = classifyVersionBump(baseDeps[pkg], headDeps[pkg]);
      if (!bump.safe) {
        return { ok: false, reason: `${bump.kind} version change for ${pkg} (${baseDeps[pkg]} -> ${headDeps[pkg]})` };
      }
      bumps.push(`${pkg} ${baseDeps[pkg]}->${headDeps[pkg]}`);
    }
  }
  if (bumps.length === 0) return { ok: false, reason: `${dir}/package.json has no dependency version bump` };
  return { ok: true, bumps };
}

function resolveLockPackagePath(packages, fromPath, depName) {
  let prefix = fromPath;
  while (true) {
    const candidate = prefix ? `${prefix}/node_modules/${depName}` : `node_modules/${depName}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (!prefix) return null;
    const idx = prefix.lastIndexOf('/node_modules/');
    prefix = idx === -1 ? '' : prefix.slice(0, idx);
  }
}

function extractDependencyNames(dir, pkgPath, entry) {
  const names = new Set();
  for (const field of LOCK_DEP_MAP_FIELDS) {
    const map = entry[field];
    if (map === undefined) continue;
    if (!isPlainObject(map)) {
      return { ok: false, reason: `${dir}/package-lock.json has malformed ${field} metadata for ${pkgPath}` };
    }
    for (const [depName, specifier] of Object.entries(map)) {
      if (!depName || typeof specifier !== 'string') {
        return { ok: false, reason: `${dir}/package-lock.json has malformed ${field} entry for ${pkgPath}` };
      }
      names.add(depName);
    }
  }
  for (const field of BUNDLED_DEP_FIELDS) {
    const bundled = entry[field];
    if (bundled === undefined || typeof bundled === 'boolean') continue;
    if (!Array.isArray(bundled)) {
      return { ok: false, reason: `${dir}/package-lock.json has malformed ${field} metadata for ${pkgPath}` };
    }
    for (const depName of bundled) {
      if (typeof depName !== 'string' || !depName) {
        return { ok: false, reason: `${dir}/package-lock.json has malformed ${field} entry for ${pkgPath}` };
      }
      names.add(depName);
    }
  }
  return { ok: true, names };
}

function validateV2PackagesGraph(dir, lock) {
  if (lock.lockfileVersion !== 2) return { ok: true };
  if (lock.dependencies === undefined) return { ok: true };
  if (!isPlainObject(lock.dependencies)) {
    return { ok: false, reason: `${dir}/package-lock.json has invalid lockfileVersion 2 dependencies map` };
  }
  const walk = (depsMap, parentPath) => {
    for (const [depName, depEntry] of Object.entries(depsMap)) {
      const expectedPath = parentPath ? `${parentPath}/node_modules/${depName}` : `node_modules/${depName}`;
      if (!Object.hasOwn(lock.packages, expectedPath) || !isPlainObject(lock.packages[expectedPath])) {
        return {
          ok: false,
          reason: `${dir}/package-lock.json has incomplete packages graph for lockfileVersion 2 (missing ${expectedPath})`,
        };
      }
      if (!isPlainObject(depEntry)) {
        return {
          ok: false,
          reason: `${dir}/package-lock.json has malformed lockfileVersion 2 dependency entry ${expectedPath}`,
        };
      }
      if (depEntry.requires !== undefined) {
        if (!isPlainObject(depEntry.requires)) {
          return {
            ok: false,
            reason: `${dir}/package-lock.json has malformed requires metadata for ${expectedPath}`,
          };
        }
        const pkgDeps = extractDependencyNames(dir, expectedPath, lock.packages[expectedPath]);
        if (!pkgDeps.ok) return pkgDeps;
        for (const reqName of Object.keys(depEntry.requires)) {
          if (!pkgDeps.names.has(reqName)) {
            return {
              ok: false,
              reason: `${dir}/package-lock.json has incomplete packages graph for lockfileVersion 2 (${expectedPath} omits ${reqName})`,
            };
          }
        }
      }
      if (depEntry.dependencies !== undefined) {
        if (!isPlainObject(depEntry.dependencies)) {
          return {
            ok: false,
            reason: `${dir}/package-lock.json has malformed nested dependencies for ${expectedPath}`,
          };
        }
        const nested = walk(depEntry.dependencies, expectedPath);
        if (!nested.ok) return nested;
      }
    }
    return { ok: true };
  };
  return walk(lock.dependencies, '');
}

function collectTrustedRebuildClosure(dir, lock, trustedSet) {
  const closure = new Map();
  if (trustedSet.size === 0) return { ok: true, closure };

  const v2Check = validateV2PackagesGraph(dir, lock);
  if (!v2Check.ok) return v2Check;

  const rootEntry = lock.packages[''];
  for (const field of ROOT_DEP_MAP_FIELDS) {
    const map = rootEntry[field];
    if (map === undefined) continue;
    if (!isPlainObject(map)) {
      return { ok: false, reason: `${dir}/package-lock.json has malformed root ${field} metadata` };
    }
    for (const depName of Object.keys(map)) {
      if (trustedSet.has(depName) && !resolveLockPackagePath(lock.packages, '', depName)) {
        return {
          ok: false,
          reason: `${dir}/package-lock.json is missing packages entry for trusted-rebuild package ${depName}`,
        };
      }
    }
  }

  const seeds = [];
  for (const [pkgPath, entry] of Object.entries(lock.packages)) {
    if (pkgPath === '') continue;
    const pathPkgName = packageNameFromLockPath(pkgPath);
    if (!isPlainObject(entry)) {
      if (pathPkgName && trustedSet.has(pathPkgName)) {
        return { ok: false, reason: `${dir}/package-lock.json has malformed entry for trusted-rebuild package ${pathPkgName}` };
      }
      continue;
    }
    const candidateNames = [
      ...(pathPkgName ? [pathPkgName] : []),
      ...(typeof entry.name === 'string' ? [entry.name] : []),
    ];
    for (const rootName of new Set(candidateNames)) {
      if (trustedSet.has(rootName)) seeds.push({ pkgPath, rootName });
    }
  }

  for (const { pkgPath: seedPath, rootName } of seeds) {
    const visited = new Set([seedPath]);
    const queue = [seedPath];
    while (queue.length > 0) {
      const currentPath = queue.shift();
      const entry = lock.packages[currentPath];
      if (!isPlainObject(entry)) {
        return {
          ok: false,
          reason: `${dir}/package-lock.json has malformed entry ${currentPath} in closure of trusted-rebuild package ${rootName}`,
        };
      }
      const extracted = extractDependencyNames(dir, currentPath, entry);
      if (!extracted.ok) return extracted;
      for (const depName of extracted.names) {
        const targetPath = resolveLockPackagePath(lock.packages, currentPath, depName);
        if (!targetPath || visited.has(targetPath)) continue;
        visited.add(targetPath);
        if (!closure.has(targetPath)) closure.set(targetPath, new Set());
        closure.get(targetPath).add(rootName);
        queue.push(targetPath);
      }
    }
  }

  return { ok: true, closure };
}

function getTrustedOwners(pkgPath, baseClosure, headClosure) {
  const owners = new Set([
    ...(baseClosure.get(pkgPath) ?? []),
    ...(headClosure.get(pkgPath) ?? []),
  ]);
  return [...owners].sort();
}

function verifyLockfileUpdate(dir, baseLock, headLock, { headManifest, trustedSet }) {
  if (baseLock.lockfileVersion !== headLock.lockfileVersion || ![2, 3].includes(headLock.lockfileVersion)) {
    return { ok: false, reason: `${dir}/package-lock.json has unsupported or changed lockfileVersion` };
  }
  if (baseLock.name !== headLock.name) {
    return { ok: false, reason: `${dir}/package-lock.json changes package name` };
  }
  const allowedTop = headLock.lockfileVersion === 3 ? new Set(['packages']) : new Set(['packages', 'dependencies']);
  for (const key of new Set([...Object.keys(baseLock), ...Object.keys(headLock)])) {
    if (allowedTop.has(key)) continue;
    if (!deepEqual(baseLock[key], headLock[key])) {
      return { ok: false, reason: `${dir}/package-lock.json modifies top-level field "${key}"` };
    }
  }
  if (!isPlainObject(baseLock.packages) || !isPlainObject(headLock.packages)) {
    return { ok: false, reason: `${dir}/package-lock.json has invalid packages map` };
  }
  const baseRoot = baseLock.packages[''];
  const headRoot = headLock.packages[''];
  if (!isPlainObject(baseRoot) || !isPlainObject(headRoot)) {
    return { ok: false, reason: `${dir}/package-lock.json is missing root package entry` };
  }
  if (!headManifest) {
    if (!deepEqual(baseRoot, headRoot)) {
      return { ok: false, reason: `${dir}/package-lock.json modifies root metadata without a package.json change` };
    }
  } else {
    for (const key of new Set([...Object.keys(baseRoot), ...Object.keys(headRoot)])) {
      if (ALLOWED_MANIFEST_FIELDS.has(key)) {
        if (!deepEqual(headRoot[key], headManifest[key])) {
          return { ok: false, reason: `${dir}/package-lock.json root ${key} disagrees with package.json` };
        }
        continue;
      }
      if (!deepEqual(baseRoot[key], headRoot[key])) {
        return { ok: false, reason: `${dir}/package-lock.json modifies root field "${key}"` };
      }
    }
  }

  const baseClosureResult = collectTrustedRebuildClosure(dir, baseLock, trustedSet);
  if (!baseClosureResult.ok) return baseClosureResult;
  const headClosureResult = collectTrustedRebuildClosure(dir, headLock, trustedSet);
  if (!headClosureResult.ok) return headClosureResult;
  const baseClosure = baseClosureResult.closure;
  const headClosure = headClosureResult.closure;

  let changedEntries = 0;
  for (const [pkgPath, nextEntry] of Object.entries(headLock.packages)) {
    if (pkgPath === '') continue;
    const prevEntry = baseLock.packages[pkgPath];
    if (deepEqual(prevEntry, nextEntry)) continue;
    changedEntries += 1;
    if (!isPlainObject(nextEntry)) return { ok: false, reason: `${dir}/package-lock.json has invalid entry ${pkgPath}` };
    if (nextEntry.link === true) return { ok: false, reason: `${dir}/package-lock.json introduces link entry ${pkgPath}` };
    const pathPkgName = packageNameFromLockPath(pkgPath);
    if (!pathPkgName) return { ok: false, reason: `${dir}/package-lock.json has unexpected path ${pkgPath}` };
    const candidateNames = [pathPkgName, ...(typeof nextEntry.name === 'string' ? [nextEntry.name] : [])];
    const trustedHit = candidateNames.find((name) => trustedSet.has(name));
    if (trustedHit) return { ok: false, reason: `touches trusted-rebuild package ${trustedHit}` };
    const transitiveOwners = getTrustedOwners(pkgPath, baseClosure, headClosure);
    if (transitiveOwners.length > 0) {
      return {
        ok: false,
        reason: `touches transitive dependency ${pathPkgName} of trusted-rebuild package ${transitiveOwners.join(', ')}`,
      };
    }
    if (typeof nextEntry.resolved !== 'string' || !nextEntry.resolved.startsWith(NPM_REGISTRY_PREFIX)) {
      return { ok: false, reason: `${dir}/package-lock.json resolves ${pathPkgName} outside ${NPM_REGISTRY_PREFIX}` };
    }
    if (typeof nextEntry.integrity !== 'string' || !INTEGRITY_RE.test(nextEntry.integrity)) {
      return { ok: false, reason: `${dir}/package-lock.json lacks valid integrity hash for ${pathPkgName}` };
    }
    if (nextEntry.hasInstallScript === true && prevEntry?.hasInstallScript !== true) {
      return { ok: false, reason: `introduces install script in ${pathPkgName}` };
    }
    if (!headManifest && isPlainObject(prevEntry) && prevEntry.version !== nextEntry.version) {
      const bump = classifyVersionBump(prevEntry.version, nextEntry.version);
      if (!bump.safe) {
        return { ok: false, reason: `${bump.kind} transitive lockfile change for ${pathPkgName} (${prevEntry.version} -> ${nextEntry.version})` };
      }
    }
  }
  for (const pkgPath of Object.keys(baseLock.packages)) {
    if (pkgPath === '' || Object.hasOwn(headLock.packages, pkgPath)) continue;
    changedEntries += 1;
    const prevEntry = baseLock.packages[pkgPath];
    const pathPkgName = packageNameFromLockPath(pkgPath);
    const candidateNames = [
      ...(pathPkgName ? [pathPkgName] : []),
      ...(isPlainObject(prevEntry) && typeof prevEntry.name === 'string' ? [prevEntry.name] : []),
    ];
    const trustedHit = candidateNames.find((name) => trustedSet.has(name));
    if (trustedHit) {
      return { ok: false, reason: `removes trusted-rebuild package ${trustedHit}` };
    }
    const transitiveOwners = getTrustedOwners(pkgPath, baseClosure, headClosure);
    if (transitiveOwners.length > 0) {
      return {
        ok: false,
        reason: `removes transitive dependency ${pathPkgName ?? pkgPath} of trusted-rebuild package ${transitiveOwners.join(', ')}`,
      };
    }
  }
  if (changedEntries === 0) return { ok: false, reason: `${dir}/package-lock.json has no package changes` };
  return { ok: true };
}

function createGitReader(cwd) {
  const run = (args) => {
    const res = spawnSync('git', ['--no-optional-locks', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_GIT_BUFFER,
    });
    return !res.error && res.status === 0 ? res.stdout : null;
  };
  return {
    hasMergeParents: () => run(['rev-parse', '--verify', '--quiet', 'HEAD^1^{commit}']) !== null
      && run(['rev-parse', '--verify', '--quiet', 'HEAD^2^{commit}']) !== null,
    diffRaw: () => run(['diff', '--raw', '-z', 'HEAD^1', 'HEAD']),
    show: (refSpec) => run(['show', refSpec]),
  };
}

function splitManifestPath(filePath) {
  const match = /^(?:(.+)\/)?(package(?:-lock)?\.json)$/.exec(filePath);
  if (!match) return null;
  return { dir: match[1] ?? '', file: match[2] };
}

/**
 * Determine whether a Dependabot PR satisfies every safety invariant for
 * attempt-1 auto-admission. Any missing metadata, unreadable git object, or
 * out-of-policy diff fails closed.
 */
export function evaluateSafeDependabotUpdate({ event, readGit = createGitReader() } = {}) {
  const pr = event?.pull_request;
  if (pr?.user?.login !== 'dependabot[bot]' || pr?.user?.type !== 'Bot') {
    return { safe: false, reason: 'unverified bot provenance' };
  }
  const headRepo = pr.head?.repo?.full_name;
  const baseRepo = pr.base?.repo?.full_name;
  if (!headRepo || !baseRepo || headRepo.toLowerCase() !== baseRepo.toLowerCase()) {
    return { safe: false, reason: 'pull request is not from the same repository' };
  }
  if (typeof pr.head?.ref !== 'string' || !pr.head.ref.startsWith('dependabot/')) {
    return { safe: false, reason: 'branch is not a dependabot/ ref' };
  }
  if (!readGit.hasMergeParents()) {
    return { safe: false, reason: 'merge-commit diff base is unavailable' };
  }
  const dependabotYaml = readGit.show('HEAD^1:.github/dependabot.yml');
  const allowedDirs = parseDependabotNpmDirs(dependabotYaml);
  if (allowedDirs.size === 0) {
    return { safe: false, reason: 'could not read npm directories from base .github/dependabot.yml' };
  }
  const entries = parseRawDiffEntries(readGit.diffRaw());
  if (!entries || entries.length === 0) {
    return { safe: false, reason: 'could not inspect pull request diff' };
  }

  const touched = new Map();
  for (const entry of entries) {
    if (entry.status !== 'M' || entry.oldMode !== '100644' || entry.newMode !== '100644') {
      return { safe: false, reason: `disallowed file operation (${entry.status} ${entry.oldMode}->${entry.newMode}) on ${entry.path}` };
    }
    const parts = splitManifestPath(entry.path);
    if (!parts || !allowedDirs.has(parts.dir)) {
      return { safe: false, reason: `touches non-npm path ${entry.path}` };
    }
    if (!touched.has(parts.dir)) touched.set(parts.dir, new Set());
    touched.get(parts.dir).add(parts.file);
  }

  const summary = [];
  for (const [dir, files] of touched) {
    const prefix = dir ? `${dir}/` : '';
    const npmrc = readGit.show(`HEAD^1:${prefix}.npmrc`);
    if (!hasIgnoreScripts(npmrc)) {
      return { safe: false, reason: `${prefix}.npmrc does not enforce ignore-scripts=true` };
    }
    if (!files.has('package-lock.json')) {
      return { safe: false, reason: `${prefix}package.json changed without ${prefix}package-lock.json` };
    }
    const trustedSet = new Set(TRUSTED_REBUILD_PACKAGES[dir] ?? []);
    let headManifest = null;
    if (files.has('package.json')) {
      const baseManifest = parseJsonObject(readGit.show(`HEAD^1:${prefix}package.json`));
      headManifest = parseJsonObject(readGit.show(`HEAD:${prefix}package.json`));
      if (!baseManifest || !headManifest) {
        return { safe: false, reason: `could not parse ${prefix}package.json` };
      }
      const manifestCheck = verifyManifestUpdate(dir || '.', baseManifest, headManifest, trustedSet);
      if (!manifestCheck.ok) return { safe: false, reason: manifestCheck.reason };
      summary.push(`${dir || '.'}: ${manifestCheck.bumps.join(', ')}`);
    } else {
      summary.push(`${dir || '.'}: lockfile-only`);
    }
    const baseLock = parseJsonObject(readGit.show(`HEAD^1:${prefix}package-lock.json`));
    const headLock = parseJsonObject(readGit.show(`HEAD:${prefix}package-lock.json`));
    if (!baseLock || !headLock) {
      return { safe: false, reason: `could not parse ${prefix}package-lock.json` };
    }
    const lockCheck = verifyLockfileUpdate(dir || '.', baseLock, headLock, { headManifest, trustedSet });
    if (!lockCheck.ok) return { safe: false, reason: lockCheck.reason };
  }

  return { safe: true, summary: summary.join('; ') };
}

export function parseAdmissionArgs(argv = []) {
  let allowAutoAdmit = false;
  for (const arg of argv) {
    if (arg === '--allow-auto-admit') {
      allowAutoAdmit = true;
    } else {
      throw new Error(`Unknown argument for ci-dependabot-admission: ${arg}`);
    }
  }
  return { allowAutoAdmit };
}

export function requireDependabotAdmission({
  eventName,
  event,
  attempt,
  triggeringActor,
  allowAutoAdmit = false,
  evaluateAutoAdmission = evaluateSafeDependabotUpdate,
}) {
  if (eventName !== 'pull_request') return { admitted: true, mode: 'non-pr' };
  if (!event?.pull_request?.user?.login) throw new Error('Missing pull request author; refusing CI admission.');
  if (event.pull_request.user.login !== 'dependabot[bot]') return { admitted: true, mode: 'non-dependabot' };

  const runAttempt = Number(attempt);
  // Automatic re-runs (such as an Actions retry) also raise the attempt counter, so it alone must
  // never release a held update. Only a writer's explicit rerun may do that.
  const isMaintainerRerun = Number.isSafeInteger(runAttempt) && runAttempt >= 2
    && HUMAN_ACTOR_RE.test(triggeringActor ?? '')
    && !BOT_ACTORS.includes(triggeringActor.toLowerCase());
  if (isMaintainerRerun) return { admitted: true, mode: 'maintainer-rerun' };

  let detail = '';
  if (allowAutoAdmit === true) {
    const verdict = evaluateAutoAdmission({ event });
    if (verdict?.safe === true) {
      return { admitted: true, mode: 'auto', summary: verdict.summary };
    }
    detail = verdict?.reason ? ` (${verdict.reason})` : '';
  } else {
    detail = ' (auto-admission disabled for this workflow)';
  }
  throw new Error(`Dependabot CI is held for maintainer review${detail}. Review this run’s commit, then choose Re-run all jobs (or gh run rerun RUN_ID). New commits and rebases need a new release.`);
}

if (isDirectlyInvoked(import.meta.url)) {
  try {
    const { allowAutoAdmit } = parseAdmissionArgs(process.argv.slice(2));
    const result = requireDependabotAdmission({
      eventName: process.env.GITHUB_EVENT_NAME,
      event: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')),
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      triggeringActor: process.env.GITHUB_TRIGGERING_ACTOR,
      allowAutoAdmit,
    });
    if (result.mode === 'auto') {
      console.log(`✅ Dependabot CI auto-admitted (${result.summary}).`);
    } else if (result.mode === 'maintainer-rerun') {
      console.log('✅ Dependabot CI admitted by maintainer rerun.');
    } else {
      console.log('CI admission passed.');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
