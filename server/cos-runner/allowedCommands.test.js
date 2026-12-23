import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { isAllowedCommand } from './allowedCommands.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Every `command` declared by a provider in a shipped provider catalog. */
function shippedProviderCommands(relativePath) {
  const catalog = JSON.parse(readFileSync(join(REPO_ROOT, relativePath), 'utf8'));
  return Object.entries(catalog.providers || {})
    .filter(([, p]) => typeof p?.command === 'string' && p.command)
    .map(([id, p]) => ({ id, command: p.command }));
}

describe('isAllowedCommand', () => {
  const tempDirs = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('permitted bare command names', () => {
    it('allows bare claude, codex, aider, and opencode', () => {
      expect(isAllowedCommand('claude')).toBe(true);
      expect(isAllowedCommand('codex')).toBe(true);
      expect(isAllowedCommand('aider')).toBe(true);
      expect(isAllowedCommand('opencode')).toBe(true);
    });
  });

  describe('Windows .exe stripping on bare command names', () => {
    it('allows claude.exe', () => {
      expect(isAllowedCommand('claude.exe')).toBe(true);
    });

    it('allows claude.EXE (case-insensitive extension)', () => {
      expect(isAllowedCommand('claude.EXE')).toBe(true);
    });

    it('rejects bash.exe', () => {
      expect(isAllowedCommand('bash.exe')).toBe(false);
    });
  });

  describe('path-prefixed commands rejected by default', () => {
    it.each([
      '/tmp/evil/claude',
      '../claude',
      './claude',
      '/usr/bin/claude',
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/opencode',
      '/opt/tools/claude.exe',
      'C:\\Users\\user\\AppData\\Local\\claude.exe',
      'C:claude',
      'claude/',
    ])('rejects path-prefixed command %j when no trusted bin dir is configured', (cmd) => {
      expect(isAllowedCommand(cmd)).toBe(false);
    });
  });

  describe('explicit trustedBinDirs allowlist', () => {
    it('accepts an absolute path whose realpath lies inside a configured trusted bin dir', () => {
      const trustedDir = mkdtempSync(join(tmpdir(), 'portos-trusted-bin-'));
      const untrustedDir = mkdtempSync(join(tmpdir(), 'portos-untrusted-bin-'));
      tempDirs.push(trustedDir, untrustedDir);

      const trustedBin = join(trustedDir, 'claude');
      const untrustedBin = join(untrustedDir, 'claude');
      const escapeLink = join(trustedDir, 'codex');
      writeFileSync(trustedBin, '#!/bin/sh\n');
      writeFileSync(untrustedBin, '#!/bin/sh\n');
      symlinkSync(untrustedBin, escapeLink);

      expect(isAllowedCommand(trustedBin, { trustedBinDirs: [trustedDir] })).toBe(true);
      expect(isAllowedCommand(untrustedBin, { trustedBinDirs: [trustedDir] })).toBe(false);
      // Symlink inside trusted dir pointing outside must be rejected after realpath resolution.
      expect(isAllowedCommand(escapeLink, { trustedBinDirs: [trustedDir] })).toBe(false);
      // Relative path is still rejected even when trustedBinDirs is configured.
      expect(isAllowedCommand('./claude', { trustedBinDirs: [trustedDir] })).toBe(false);
    });
  });

  describe('blocked commands', () => {
    it('rejects an arbitrary command "bash"', () => {
      expect(isAllowedCommand('bash')).toBe(false);
    });

    it('rejects "rm"', () => {
      expect(isAllowedCommand('rm')).toBe(false);
    });

    it('rejects "python"', () => {
      expect(isAllowedCommand('python')).toBe(false);
    });

    it('rejects "node"', () => {
      expect(isAllowedCommand('node')).toBe(false);
    });
  });

  describe('path traversal / embedded-name attacks', () => {
    it('rejects /tmp/claude-evil because basename is "claude-evil", not "claude"', () => {
      // The whole point of using basename: a path that contains an allowed
      // name as a SEGMENT or PREFIX does NOT slip through.
      expect(isAllowedCommand('/tmp/claude-evil')).toBe(false);
    });

    it('rejects /usr/bin/claude/../bash — basename is "bash"', () => {
      // path.basename of a path ending with a non-allowed segment rejects it.
      expect(isAllowedCommand('/usr/bin/claude/../bash')).toBe(false);
    });

    it('rejects a path that embeds the allowed name in a subdirectory: /claude/evil', () => {
      // basename('/claude/evil') → 'evil', not 'claude'
      expect(isAllowedCommand('/claude/evil')).toBe(false);
    });

    it('rejects a path whose basename is an allowed name prefix: /bin/claudeX', () => {
      expect(isAllowedCommand('/bin/claudeX')).toBe(false);
    });
  });

  // Regression guard. `grok` (and `kimi`) shipped as enabled-able providers while
  // absent from this allowlist, so selecting grok-tui 400'd at the runner's
  // /spawn-tui, the agent never got a PTY, and the zombie reaper finalized it a
  // minute later as "Agent process terminated unexpectedly" — the user saw a task
  // that simply never produced a shell. Any future provider added to a shipped
  // catalog without an allowlist entry fails here instead.
  describe('parity with shipped provider catalogs', () => {
    describe.each([
      ['data.reference/providers.json'],
      ['server/lib/aiToolkit/defaults/providers.sample.json'],
    ])('%s', (catalogPath) => {
      const providers = shippedProviderCommands(catalogPath);

      it('declares at least one provider command (guards against a silently empty parse)', () => {
        expect(providers.length).toBeGreaterThan(0);
      });

      it.each(providers.map(({ id, command }) => [id, command]))(
        'provider "%s" runs allowlisted command "%s"',
        (_id, command) => {
          expect(isAllowedCommand(command)).toBe(true);
        }
      );
    });
  });

  describe('invalid / edge inputs', () => {
    it('returns false for null', () => {
      expect(isAllowedCommand(null)).toBe(false);
    });

    it('returns false for undefined', () => {
      expect(isAllowedCommand(undefined)).toBe(false);
    });

    it('returns false for empty string', () => {
      expect(isAllowedCommand('')).toBe(false);
    });

    it('returns false for a number', () => {
      expect(isAllowedCommand(42)).toBe(false);
    });

    it('returns false for an object', () => {
      expect(isAllowedCommand({})).toBe(false);
    });

    it('returns false for an array', () => {
      expect(isAllowedCommand(['claude'])).toBe(false);
    });
  });
});
