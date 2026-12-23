/**
 * Parity pin for the AI Providers editor's runner-allowlist warning (#4143).
 *
 * The client never carries its own copy of the allowlist — it receives it as
 * `runnerAllowedCommands` on `GET /api/providers`, so the list itself cannot
 * drift. What it DOES mirror is the normalization `isAllowedCommand` applies
 * before the membership test (strip directory prefix, strip a trailing
 * `.exe`), and that mirror is what this file pins.
 */

import { describe, it, expect } from 'vitest';
import { ALLOWED_COMMANDS, isAllowedCommand } from './allowedCommands.js';
import { sanitizeRunnerEnvVars } from './sanitizeEnvVars.js';
import {
  isProviderRunnerCommandAllowed,
  isRunnerAllowedCommand,
  RUNNER_BLOCKED_ENV_KEYS,
  runnerBlockedEnvVarKeys,
  runnerCommandRepairPlan,
} from '../../client/src/lib/providers/providerReadiness.js';

const allowlist = [...ALLOWED_COMMANDS].sort();
const sampleAllowed = allowlist[0];

describe('runner allowlist client mirror', () => {
  // Forward-slash / bare-name / .exe forms only: `path.basename` is
  // platform-specific, so a backslash is NOT a separator on a POSIX host while
  // the client mirror always treats it as one. That deliberate divergence is
  // documented on `runnerCommandBaseName` and asserted separately below.
  const cases = [
    sampleAllowed,
    `/usr/local/bin/${sampleAllowed}`,
    `./${sampleAllowed}`,
    `${sampleAllowed}.exe`,
    `${sampleAllowed}.EXE`,
    `/opt/bin/${sampleAllowed}.exe`,
    `${sampleAllowed}/`,
    `${sampleAllowed}.cmd`,
    `${sampleAllowed}.bat`,
    `${sampleAllowed} `,
    `my-${sampleAllowed}`,
    'definitely-not-a-real-agent-cli',
    '/usr/bin/rm',
    'rm -rf /',
    '/',
  ];

  it.each(cases)('agrees with isAllowedCommand for %j', (command) => {
    // The client's third state (`null` = list not fetched / field blank) never
    // occurs here: a real list is passed and every case is non-blank.
    expect(isRunnerAllowedCommand(command, allowlist)).toBe(isAllowedCommand(command));
  });

  it('reports every shipped allowlist entry as allowed', () => {
    for (const command of allowlist) {
      expect(isRunnerAllowedCommand(command, allowlist)).toBe(true);
    }
  });

  it('returns null (not false) when the allowlist has not been fetched', () => {
    expect(isRunnerAllowedCommand(sampleAllowed, null)).toBeNull();
    expect(isRunnerAllowedCommand(sampleAllowed, undefined)).toBeNull();
    expect(isRunnerAllowedCommand(sampleAllowed, [])).toBeNull();
  });

  it('returns null (not false) for a blank command field', () => {
    expect(isRunnerAllowedCommand('', allowlist)).toBeNull();
    expect(isRunnerAllowedCommand('   ', allowlist)).toBeNull();
    expect(isRunnerAllowedCommand(null, allowlist)).toBeNull();
  });

  it('rejects Windows path-prefixed commands just like the runner', () => {
    expect(isRunnerAllowedCommand(`C:\\bin\\${sampleAllowed}.exe`, allowlist)).toBe(false);
    expect(isAllowedCommand(`C:\\bin\\${sampleAllowed}.exe`)).toBe(false);
  });

  it('pins runnerBlockedEnvVarKeys to the exact keys stripped by sanitizeRunnerEnvVars', () => {
    const sampleEnv = {
      PATH: '/opt/tools/bin',
      Path: 'C:\\tools',
      PATHEXT: '.EXE',
      LD_PRELOAD: '/tmp/a.so',
      DYLD_INSERT_LIBRARIES: '/tmp/a.dylib',
      NODE_OPTIONS: '--require=/tmp/a.js',
      ANTHROPIC_BASE_URL: 'http://localhost:11434',
    };
    const sanitized = sanitizeRunnerEnvVars(sampleEnv);
    const strippedByServer = Object.keys(sampleEnv).filter((key) => !(key in sanitized));
    expect(runnerBlockedEnvVarKeys(sampleEnv)).toEqual(strippedByServer);
    for (const key of RUNNER_BLOCKED_ENV_KEYS) {
      expect(sanitizeRunnerEnvVars({ [key]: 'x', KEEP: '1' })).toEqual({ KEEP: '1' });
    }
  });

  it('honors server runnerCommandAllowed for trusted absolute paths and builds repair plans', () => {
    expect(isProviderRunnerCommandAllowed(
      { command: `/opt/tools/${sampleAllowed}`, runnerCommandAllowed: true },
      allowlist,
    )).toBe(true);
    expect(isProviderRunnerCommandAllowed(
      { command: `/opt/tools/${sampleAllowed}`, runnerCommandAllowed: false },
      allowlist,
    )).toBe(false);

    expect(runnerCommandRepairPlan(`/opt/tools/${sampleAllowed}`, allowlist, {
      runtimes: { [sampleAllowed]: { installed: true, path: `/usr/local/bin/${sampleAllowed}` } },
    })).toEqual({
      status: 'rejected',
      reason: 'path-prefixed-allowlisted',
      bareCommand: sampleAllowed,
      installDir: '/opt/tools',
      bareRuntimeInstalled: true,
      bareRuntimePath: `/usr/local/bin/${sampleAllowed}`,
    });
    expect(runnerCommandRepairPlan(`/opt/tools/${sampleAllowed}`, allowlist, { serverAllowed: true }))
      .toEqual({ status: 'allowed' });
  });
});
