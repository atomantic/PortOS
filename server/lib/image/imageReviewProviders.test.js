// #15576: a Music Video frame check can run on any provider that sees an image
// without a host-writing tool, so Claude Code and Grok Build qualify alongside
// Codex and vision API providers. The read posture keeps exactly one read tool.
import { describe, expect, it } from 'vitest';
import { canReviewImages, canShowImagesToolFree } from './imageReviewProviders.js';
import { canReadImagesOneShot, imageReadOneShotArgs } from '../provider/providerVendors.js';
import { ANTIGRAVITY_IMAGE_READ_SETTINGS } from '../provider/providerOneShotRecipes.js';
import { GROK_BUILTIN_TOOLS } from '../grok.js';

const cli = (id, command, extra = {}) => ({ id, type: 'cli', command, enabled: true, ...extra });

describe('imageReadOneShotArgs', () => {
  it('confines Claude image reads to the staged directory and drops wider settings', () => {
    const { args, imageRead } = imageReadOneShotArgs(cli('claude-code', 'claude'), ['-p', '-', '--dangerously-skip-permissions', '--tools', 'Bash,Read', '--add-dir', '/example/outside', '--settings', '{"permissions":{}}']);
    expect(imageRead).toBe('read-tool');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toContain('--restricted');
    expect(args).not.toContain('--add-dir');
    expect(args).not.toContain('--settings');
    expect(args.filter((arg) => arg === '--tools')).toHaveLength(1);
    expect(args[args.indexOf('--tools') + 1]).toBe('Read');
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
  });

  it('keeps only read_file for Grok, in plan mode', () => {
    const { args, imageRead } = imageReadOneShotArgs(cli('grok-cli', 'grok'), ['--permission-mode', 'bypassPermissions', '--prompt-file', '/dev/stdin']);
    expect(imageRead).toBe('read-tool');
    expect(args).not.toContain('bypassPermissions');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    const disallowed = args[args.indexOf('--disallowed-tools') + 1].split(',');
    expect(disallowed).not.toContain('read_file');
    expect(disallowed).toEqual(GROK_BUILTIN_TOOLS.filter((tool) => tool !== 'read_file'));
    expect(args[args.indexOf('--tools') + 1]).toBe('read_file');
    expect(args).toContain('/dev/stdin');
  });

  it('holds Codex to its read-only sandbox and passes an API provider through', () => {
    expect(imageReadOneShotArgs(cli('codex', 'codex'), ['exec']).imageRead).toBe('attach');
    expect(imageReadOneShotArgs({ type: 'api' }, []).imageRead).toBe('inline');
  });

  it('confines Antigravity image reads via session settings, strips widening flags, and keeps --print last', () => {
    const { args, imageRead } = imageReadOneShotArgs(
      cli('antigravity-cli', 'agy'),
      ['--model', 'gemini-4-neon', '--effort', 'high', '--dangerously-skip-permissions', '--mode', 'auto', '--add-dir', '/example/outside', '--settings', '{"toolPermission":"always-proceed"}', '--sandbox', '--continue', '--remote-control', '--hub', '--hub-port', '4400', '--print'],
    );
    expect(imageRead).toBe('read-tool');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--mode');
    expect(args).not.toContain('--add-dir');
    expect(args).not.toContain('--sandbox');
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('--remote-control');
    expect(args).not.toContain('--hub');
    expect(args).not.toContain('--hub-port');
    expect(args).toContain('--disable-slash-commands');
    expect(args[args.indexOf('--settings') + 1]).toBe(ANTIGRAVITY_IMAGE_READ_SETTINGS);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings).toMatchObject({
      toolPermission: 'request-review',
      agentMode: '',
      allowNonWorkspaceAccess: false,
      disableSlashCommands: true,
    });
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([
      'command(*)', 'unsandboxed(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)',
    ]));
    expect(args.slice(0, 4)).toEqual(['--model', 'gemini-4-neon', '--effort', 'high']);
    expect(args.at(-1)).toBe('--print');
    expect(canReadImagesOneShot(cli('antigravity-cli', 'agy'))).toBe(true);
    expect(canShowImagesToolFree(cli('antigravity-cli', 'agy'))).toBe(true);
  });

  it('also strips single-dash Go flag spellings, output/input format, and joined print flags for Antigravity', () => {
    const { args } = imageReadOneShotArgs(
      cli('antigravity-cli', 'agy'),
      ['-dangerously-skip-permissions', '-mode=auto', '--add-dir', '-p', '--model', 'gemini-4-neon', '-settings', '{"toolPermission":"always-proceed"}', '-remote-control', '-hub', '--input-format', 'stream-json', '-output-format=json', '-print=stale'],
    );
    expect(args).not.toContain('-dangerously-skip-permissions');
    expect(args).not.toContain('-mode=auto');
    expect(args).not.toContain('--add-dir');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('-settings');
    expect(args).not.toContain('-remote-control');
    expect(args).not.toContain('-hub');
    expect(args).not.toContain('--input-format');
    expect(args).not.toContain('stream-json');
    expect(args).not.toContain('-output-format=json');
    expect(args).not.toContain('-print=stale');
    expect(args.slice(0, 2)).toEqual(['--model', 'gemini-4-neon']);
    expect(args[args.indexOf('--settings') + 1]).toBe(ANTIGRAVITY_IMAGE_READ_SETTINGS);
    expect(args.at(-1)).toBe('--print');
  });

  it('has no posture for a CLI that cannot drop its tools, so the caller fails closed', () => {
    expect(imageReadOneShotArgs(cli('opencode', 'opencode'), [])).toBeNull();
    expect(canReadImagesOneShot(cli('opencode', 'opencode'))).toBe(false);
    expect(canShowImagesToolFree(cli('opencode', 'opencode'))).toBe(false);
    expect(imageReadOneShotArgs(cli('kimi', 'kimi'), [])).toBeNull();
    expect(imageReadOneShotArgs({ type: 'tui', command: 'claude' }, [])).toBeNull();
    expect(imageReadOneShotArgs({ type: 'tui', command: 'agy' }, [])).toBeNull();
  });
});

describe('canReviewImages', () => {
  it('accepts Claude Code, Grok Build, and Antigravity CLIs', () => {
    expect(canReviewImages(cli('claude-code', 'claude'))).toBe(true);
    expect(canReviewImages(cli('grok-cli', '/Users/me/.grok/bin/grok'))).toBe(true);
    expect(canReviewImages(cli('antigravity-cli', 'agy'))).toBe(true);
  });

  it('refuses CLIs that cannot see an image or cannot drop their tools, and TUIs', () => {
    expect(canReviewImages(cli('opencode', 'opencode'))).toBe(false);
    expect(canReviewImages(cli('kimi', 'kimi'))).toBe(false);
    expect(canReviewImages({ id: 'claude-code-tui', type: 'tui', command: 'claude', enabled: true })).toBe(false);
    expect(canReviewImages({ id: 'antigravity-tui', type: 'tui', command: 'agy', enabled: true })).toBe(false);
  });
});
