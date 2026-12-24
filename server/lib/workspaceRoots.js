/**
 * Shared allow-list for routes that take a caller-supplied filesystem path.
 */

import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, relative, isAbsolute, delimiter, basename } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { ServerError } from './errorHandler.js';

// Allowed workspace roots shared by routes that accept a caller-supplied
// filesystem path: command execution (`routes/commands.js`), scaffolding
// (`routes/scaffold.js`) and submodule reads (`routes/git.js`).
//
// Coverage is per-HANDLER, not per-file — a route module listed here does not
// imply every handler in it is scoped.
//
// Repos legitimately live on secondary volumes, so the defaults cover home plus
// the places each platform mounts them: /Volumes (macOS), /mnt + /media (Linux),
// /workspace (Docker/devcontainer/agent layouts), and — because Windows has no
// such directory — any lettered non-system drive, via the rule below. Windows
// also drops the POSIX literals entirely: there is no /tmp or /opt there, and
// `resolve('/tmp')` means "\tmp on whatever drive the process happens to be
// on", which is both meaningless and non-deterministic.
//
// Operators extend either platform with PORTOS_WORKSPACE_ROOTS, split on the
// platform path delimiter (`;` on Windows, where `:` would cut `D:\repos` at
// the drive letter).
//
// Roots are symlink-resolved (e.g. /tmp -> /private/tmp on macOS) so a path
// the caller passed and we realpath() still matches.
const IS_WINDOWS = process.platform === 'win32';

export const DEFAULT_WORKSPACE_ROOTS = IS_WINDOWS
  ? [homedir(), tmpdir()]
  : [homedir(), '/tmp', '/Users', '/Volumes', '/mnt', '/media', '/opt', '/workspace'];

// The drive Windows itself is installed on, e.g. `C:`. Everything on it stays
// confined to the roots above, so C:\Windows and C:\Program Files are out.
const WINDOWS_SYSTEM_DRIVE = IS_WINDOWS ? (process.env.SystemDrive || 'C:').toUpperCase() : null;

// A lettered drive prefix: `D:\` or `D:/`. UNC paths (\\server\share) do not
// match — but note a network share mapped to a letter (`net use Z: …`) is
// indistinguishable from a local volume here, and is allowed.
const WINDOWS_DRIVE_PREFIX = /^([A-Za-z]:)[\\/]/;

export const EXTRA_WORKSPACE_ROOTS = (process.env.PORTOS_WORKSPACE_ROOTS || '')
  .split(delimiter)
  .map(s => s.trim())
  .filter(Boolean);

// NOT the whole answer on Windows — the non-system-drive rule below allows paths
// that appear in no root here. `isWithinAllowedRoots` is the only complete test;
// don't render this list as "the directories you may use".
export const ALLOWED_WORKSPACE_ROOTS = [...DEFAULT_WORKSPACE_ROOTS, ...EXTRA_WORKSPACE_ROOTS]
  .map(r => {
    const abs = resolve(r);
    // Falls back to the resolved path if the root doesn't exist yet — callers
    // providing paths under a non-existent root will fail the existence check.
    try { return realpathSync(abs); } catch { return abs; }
  });

// Separator-safe containment: resolvedPath === root or is a descendant of root.
export function isWithinRoot(resolvedPath, root) {
  if (resolvedPath === root) return true;
  const rel = relative(root, resolvedPath);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

// Windows counterpart of /Volumes and /mnt: a repo on a data drive (D:\code) is
// as legitimate a workspace as ~/projects. Node can't enumerate drives portably,
// so this is a rule rather than another entry in ALLOWED_WORKSPACE_ROOTS.
function isOnWindowsWorkspaceDrive(realPath) {
  if (!IS_WINDOWS) return false;
  const match = WINDOWS_DRIVE_PREFIX.exec(realPath);
  return !!match && match[1].toUpperCase() !== WINDOWS_SYSTEM_DRIVE;
}

// True when a symlink-resolved path sits inside any allowed root. Callers must
// pass an already-realpath()'d path so a symlink can't escape the check. This is
// the single entry point — see the ALLOWED_WORKSPACE_ROOTS caveat above.
export function isWithinAllowedRoots(realPath) {
  if (isOnWindowsWorkspaceDrive(realPath)) return true;
  return ALLOWED_WORKSPACE_ROOTS.some(root => isWithinRoot(realPath, root));
}

const HOME_ROOT = ALLOWED_WORKSPACE_ROOTS[0];

const singleLine = (value) => String(value).replace(/[\r\n]+/g, ' ');

const PRIVATE_HOME_SEGMENT = /(^|[\\/])((?:Users|home))([\\/])[^\\/]+(?=([\\/]|$))/gi;

const HOME_USERNAME = basename(homedir());
const HOME_USERNAME_KEY = HOME_USERNAME.toLowerCase();

const redactUncHost = (path) => {
  const leading = path.startsWith('//')
    ? '//'
    : path.charCodeAt(0) === 92 && path.charCodeAt(1) === 92
      ? path.slice(0, 2)
      : null;
  if (!leading) return path;

  const firstSegmentEndOffset = path.slice(leading.length).search(/[\\/]/);
  if (firstSegmentEndOffset < 0) return `${leading}<host>`;
  const firstSegmentEnd = leading.length + firstSegmentEndOffset;
  const firstSegment = path.slice(leading.length, firstSegmentEnd);

  // Extended-length UNC paths (`\\?\\UNC\\server\\share`) put the marker and
  // `UNC` segments before the actual host. Extended local paths (`\\?\\C:\\…`)
  // have no host to redact and fall through to the home-segment redaction.
  let hostStart = leading.length;
  if (firstSegment === '?' || firstSegment === '.') {
    const secondSegmentStart = firstSegmentEnd + 1;
    const secondSegmentEndOffset = path.slice(secondSegmentStart).search(/[\\/]/);
    if (secondSegmentEndOffset < 0) return path;
    const secondSegmentEnd = secondSegmentStart + secondSegmentEndOffset;
    const secondSegment = path.slice(secondSegmentStart, secondSegmentEnd);
    if (secondSegment.toUpperCase() !== 'UNC') return path;
    hostStart = secondSegmentEnd + 1;
  }

  const hostEndOffset = path.slice(hostStart).search(/[\\/]/);
  if (hostEndOffset < 0) return `${path.slice(0, hostStart)}<host>`;
  const hostEnd = hostStart + hostEndOffset;
  return `${path.slice(0, hostStart)}<host>${path.slice(hostEnd)}`;
};

const redactKnownUsername = (path) => {
  if (!HOME_USERNAME) return path;
  let result = '';
  let segmentStart = 0;
  for (let index = 0; index <= path.length; index += 1) {
    const atBoundary = index === path.length || path[index] === '/' || path[index] === '\\';
    if (!atBoundary) continue;
    const segment = path.slice(segmentStart, index);
    const matches = IS_WINDOWS
      ? segment.toLowerCase() === HOME_USERNAME_KEY
      : segment === HOME_USERNAME;
    result += matches ? '<user>' : segment;
    if (index < path.length) result += path[index];
    segmentStart = index + 1;
  }
  return result;
};

const redactPrivatePath = (path) => redactKnownUsername(
  path.replace(PRIVATE_HOME_SEGMENT, (_match, prefix, root, separator) => `${prefix}${root}${separator}<user>`)
);

const formatLogPath = (value) => {
  const path = singleLine(value);
  if (path === HOME_ROOT) return '~';
  const redactedUncPath = redactUncHost(path);
  const isWindowsStylePath = path.startsWith('//')
    || path.charCodeAt(0) === 92
    || /^[A-Za-z]:[\\/]/.test(path);
  if (isWindowsStylePath) return redactPrivatePath(redactedUncPath);
  const relativeHomePath = relative(HOME_ROOT, path);
  if (relativeHomePath && !relativeHomePath.startsWith('..') && !isAbsolute(relativeHomePath)) {
    return `~/${redactPrivatePath(relativeHomePath)}`;
  }
  return redactPrivatePath(redactedUncPath);
};

/**
 * Build the redacted, server-only diagnostic for a path rejected by isWithinAllowedRoots.
 * Callers keep their existing terse HTTP error so a real filesystem path never
 * appears in an API response or a value a user might paste into a public issue.
 */
export function outsideAllowedRootsMessage(realPath, { field = 'path' } = {}) {
  const roots = ALLOWED_WORKSPACE_ROOTS.map(formatLogPath);
  if (IS_WINDOWS) roots.push('any non-system drive');
  return `${singleLine(field)} is outside allowed directories: ${formatLogPath(realPath)} (allowed: ${roots.join(', ')})`;
}

/**
 * Check a validated request path against the workspace allowlist after resolving symlinks.
 * Routes retain their existing error contracts through the options.
 */
export function assertAllowedWorkspaceDir(rawPath, {
  field = 'path',
  outsideStatus = 403,
  invalidCode = 'INVALID_PATH',
  missingMessage = `${field} does not exist`,
  checkRawPath = false,
} = {}) {
  const resolvedPath = resolve(rawPath);
  const invalid = { status: 400, code: invalidCode };
  if (!existsSync(checkRawPath ? rawPath : resolvedPath)) {
    throw new ServerError(missingMessage, invalid);
  }
  let isDirectory;
  let realPath;
  try {
    isDirectory = statSync(resolvedPath).isDirectory();
    if (isDirectory) realPath = realpathSync(resolvedPath);
  } catch {
    throw new ServerError(`${field} is not accessible`, invalid);
  }
  if (!isDirectory) {
    throw new ServerError(`${field} is not a directory`, invalid);
  }
  if (!isWithinAllowedRoots(realPath)) {
    console.error(`❌ workspace roots: ${outsideAllowedRootsMessage(realPath, { field })}`);
    throw new ServerError(`${field} is outside allowed directories`, {
      status: outsideStatus,
      code: outsideStatus === 403 ? 'FORBIDDEN' : invalidCode,
    });
  }
}
