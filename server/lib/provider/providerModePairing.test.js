import { describe, it, expect } from 'vitest';
import { tuiModeAddition } from './providerModePairing.js';

// The refusal matrix and its status codes are asserted through the endpoint
// that answers them (`routes/providers.tuiLaunch.test.js`), which runs this same
// function. What only a unit test can pin cheaply is where the sibling's ARGV
// comes from — a detail no HTTP response shape makes visible.

const CLAUDE_CLI = { id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude' };

describe('tuiModeAddition argv defaults', () => {
  it('starts a known harness at its recipe’s proven interactive argv', () => {
    // Not a guess and not empty: `--dangerously-skip-permissions` is what the
    // Claude row declares for its TUI mode, and a sibling minted without it
    // stops at a permission prompt the moment the Shell page launches it.
    expect(tuiModeAddition(CLAUDE_CLI, [CLAUDE_CLI])).toEqual({ ok: true, args: ['--dangerously-skip-permissions'] });
  });

  it('hands back a fresh array, not the frozen recipe row every later mint reads', () => {
    tuiModeAddition(CLAUDE_CLI, [CLAUDE_CLI]).args.push('--tampered');
    expect(tuiModeAddition(CLAUDE_CLI, [CLAUDE_CLI]).args).toEqual(['--dangerously-skip-permissions']);
  });

  it('lets an UNKNOWN harness through with empty argv rather than a guess', () => {
    const custom = { id: 'my-agent', name: 'My Agent', type: 'cli', command: '/opt/bin/my-agent' };
    expect(tuiModeAddition(custom, [custom])).toEqual({ ok: true, args: [] });
  });
});

describe('tuiModeAddition keeps binding-owned endpoint args', () => {
  const PI_CLI_NVIDIA = {
    id: 'pi-cli-nvidia-nim', name: 'Pi NVIDIA', type: 'cli', command: 'pi',
    args: ['--print', '--approve', '--provider', 'nvidia'], envVars: {},
  };

  it('carries a Pi preset’s --provider pair onto its TUI sibling, dropping the CLI-only --print', () => {
    expect(tuiModeAddition(PI_CLI_NVIDIA, [PI_CLI_NVIDIA])).toEqual({ ok: true, args: ['--approve', '--provider', 'nvidia'] });
  });

  it('keeps the binding pair but not a user-added CLI flag sitting between the prefix and it', () => {
    const pi = { ...PI_CLI_NVIDIA, args: ['--print', '--approve', '--verbose', '--provider', 'nvidia'] };
    expect(tuiModeAddition(pi, [pi])).toEqual({ ok: true, args: ['--approve', '--provider', 'nvidia'] });
  });

  it.each([
    ['the short print flag', ['-p', '--approve', '--provider', 'nvidia']],
    ['the pair moved first', ['--provider', 'nvidia', '--print', '--approve']],
  ])('keeps the pair when the user edited the CLI prefix: %s', (_label, args) => {
    const pi = { ...PI_CLI_NVIDIA, args };
    expect(tuiModeAddition(pi, [pi])).toEqual({ ok: true, args: ['--approve', '--provider', 'nvidia'] });
  });

  it('drops an owned flag that has no value', () => {
    const pi = { ...PI_CLI_NVIDIA, args: ['--print', '--approve', '--provider'] };
    expect(tuiModeAddition(pi, [pi])).toEqual({ ok: true, args: ['--approve'] });
  });

  it('copies no extra CLI flags for a harness with no endpoint binding (Claude)', () => {
    const claude = { ...CLAUDE_CLI, args: ['--print', '--verbose', '--model', 'opus'] };
    expect(tuiModeAddition(claude, [claude])).toEqual({ ok: true, args: ['--dangerously-skip-permissions'] });
  });
});
