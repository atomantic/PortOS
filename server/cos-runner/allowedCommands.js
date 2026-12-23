/**
 * Command allowlist for the CoS Agent Runner.
 *
 * Extracted from index.js so the pure validation logic can be unit-tested
 * without importing the entire Express + Socket.IO app.
 */

import { realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute } from 'node:path';
import { isPathAtOrInsideDir } from '../lib/pathContainment.js';
import { PROVIDER_VENDORS, EXTRA_ALLOWED_COMMANDS } from '../lib/provider/providerVendors.js';

export const TRUSTED_BIN_DIRS_ENV = 'PORTOS_COS_TRUSTED_BIN_DIRS';

// Reject forward slashes, backslashes, or Windows drive prefixes (`C:...`) on
// bare commands so an attacker cannot supply `/tmp/evil/claude` or `../claude`.
const HAS_PATH_OR_DRIVE_RE = /[/\\]|^[a-zA-Z]:/;

/**
 * Every `command` of a shipped provider (`data.reference/providers.json`, the toolkit's
 * `providers.sample.json`) MUST appear here or `/spawn-tui` 400s; `allowedCommands.test.js`
 * enforces parity. Derived from PROVIDER_VENDORS including `commandAliases` (a vendor's
 * second spelling must also be spawnable), plus EXTRA_ALLOWED_COMMANDS for vendor-less
 * commands (aider, copilot).
 */
export const ALLOWED_COMMANDS = new Set([
  ...PROVIDER_VENDORS.flatMap((vendor) => [vendor.inferredCommand, ...(vendor.commandAliases || [])]),
  ...EXTRA_ALLOWED_COMMANDS,
]);

function stripExeSuffix(name) {
  // Only .exe is accepted: .cmd/.bat npm shims can't run under `shell: false`.
  return name.toLowerCase().endsWith('.exe') ? name.slice(0, -4) : name;
}

function resolveTrustedBinDirs(trustedBinDirs) {
  if (Array.isArray(trustedBinDirs)) {
    return trustedBinDirs.filter((dir) => typeof dir === 'string' && dir.trim().length > 0);
  }
  const raw = process.env[TRUSTED_BIN_DIRS_ENV];
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  return raw.split(delimiter).map((dir) => dir.trim()).filter(Boolean);
}

function isInTrustedBinDir(command, trustedDirs) {
  if (trustedDirs.length === 0 || !isAbsolute(command) || /[/\\]$/.test(command)) return false;
  let realCommand;
  try {
    realCommand = realpathSync(command);
    if (!statSync(realCommand).isFile()) return false;
  } catch {
    return false;
  }
  for (const dir of trustedDirs) {
    try {
      const realDir = realpathSync(dir);
      if (isPathAtOrInsideDir(realDir, realCommand)) return true;
    } catch {
      // Skip nonexistent or unreadable configured bin dirs.
    }
  }
  return false;
}

/**
 * Whether `command` is allowlisted for CoS runner execution.
 *
 * Only bare allowlisted names (plus optional Windows `.exe`) are permitted by
 * default so executable lookup always resolves against the runner's own PATH.
 * Path-prefixed commands (`/`, `\`, or drive prefix) are rejected unless their
 * resolved realpath lies inside an explicit `trustedBinDirs` allowlist.
 *
 * @param {string} command - The command string to validate.
 * @param {{ trustedBinDirs?: string[] }} [options]
 * @returns {boolean}
 */
export function isAllowedCommand(command, options = {}) {
  if (!command || typeof command !== 'string') return false;
  if (!HAS_PATH_OR_DRIVE_RE.test(command)) {
    return ALLOWED_COMMANDS.has(stripExeSuffix(command));
  }
  const trustedDirs = resolveTrustedBinDirs(options.trustedBinDirs);
  if (trustedDirs.length === 0 || /[/\\]$/.test(command)) return false;
  const baseName = stripExeSuffix(basename(command));
  if (!ALLOWED_COMMANDS.has(baseName)) return false;
  return isInTrustedBinDir(command, trustedDirs);
}

/**
 * Format the 400 error returned when `/spawn` or `/spawn-tui` rejects a command.
 * Keeps the standard prefix while giving operators a direct migration hint when
 * an allowlisted binary name was supplied with a path prefix.
 */
export function formatDisallowedCommandError(command, allowedCommands = ALLOWED_COMMANDS) {
  const base = `Command not allowed: ${command}. Permitted commands: ${[...allowedCommands].join(', ')}`;
  if (typeof command === 'string' && HAS_PATH_OR_DRIVE_RE.test(command) && !/[/\\]$/.test(command)) {
    const baseName = stripExeSuffix(basename(command));
    if (allowedCommands.has(baseName)) {
      return `${base}. Path-prefixed commands require ${TRUSTED_BIN_DIRS_ENV} or the bare command "${baseName}".`;
    }
  }
  return base;
}
