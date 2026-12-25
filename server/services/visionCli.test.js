import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { posixPath } from '../lib/testHelper.js';

import { buildCliVisionInvocation, prepareCliVisionRun, decodeImageDataUrl } from './visionCli.js';

const PNG_DATA_URL = `data:image/png;base64,${Buffer.from('fake-png').toString('base64')}`;

describe('decodeImageDataUrl', () => {
  it('decodes the base64 payload to bytes', () => {
    expect(decodeImageDataUrl(PNG_DATA_URL).toString()).toBe('fake-png');
  });

  it('throws on a non-image / malformed data URL', () => {
    expect(() => decodeImageDataUrl('not-a-data-url')).toThrow(/base64 image data URL/);
    expect(() => decodeImageDataUrl('data:image/png;base64,')).toThrow(/no base64 payload/);
  });
});

describe('buildCliVisionInvocation', () => {
  it('attaches the image via -i and a positional prompt for codex', () => {
    const inv = buildCliVisionInvocation(
      { id: 'codex', command: 'codex', args: [] }, 'gpt-5', '/tmp/x', 'describe',
    );
    expect(inv.command).toBe('codex');
    expect(inv.args).toContain('-i');
    expect(posixPath(inv.args)).toContain('/tmp/x/vision-input.png');
    expect(inv.args).toContain('-m');
    expect(inv.args).toContain('gpt-5');
    expect(inv.args[inv.args.length - 1]).toBe('describe'); // prompt is positional
    // Codex's startup update check is disabled so it can't stall / brew-upgrade
    // under the vision timeout.
    expect(inv.args).toEqual(expect.arrayContaining(['-c', 'check_for_update_on_startup=false']));
    expect(inv.stdin).toBeNull();
    expect(posixPath(inv.cwd)).toBe('/tmp/x');
  });

  it('omits -m for the codex-configured-default sentinel (falls back to config.toml)', () => {
    const inv = buildCliVisionInvocation(
      { id: 'codex', command: 'codex', args: [] }, 'codex-configured-default', '/tmp/x', 'p',
    );
    expect(inv.args).not.toContain('-m');
    expect(inv.args).not.toContain('codex-configured-default');
  });

  it('does not double-add exec when the provider args already pin it', () => {
    const inv = buildCliVisionInvocation(
      { id: 'codex', command: 'codex', args: ['exec'] }, null, '/tmp/x', 'p',
    );
    expect(inv.args.filter((a) => a === 'exec')).toHaveLength(1);
  });

  it('uses stdin + cwd-local file reference for claude-code', () => {
    const inv = buildCliVisionInvocation(
      { id: 'claude-code', command: 'claude', args: [] }, 'claude-opus-4-8', '/tmp/y', 'describe',
    );
    expect(inv.command).toBe('claude');
    expect(inv.args).toEqual(expect.arrayContaining(['-p', '-', '--model', 'claude-opus-4-8']));
    expect(inv.stdin).toContain('describe');
    expect(inv.stdin).toContain('vision-input.png');
    expect(posixPath(inv.cwd)).toBe('/tmp/y');
  });

  it('attaches every named frame and injects effort for a multi-image Codex call', () => {
    const inv = buildCliVisionInvocation(
      { id: 'codex', command: 'codex', args: [] },
      'gpt-5',
      '/tmp/x',
      'describe motion',
      { imageNames: ['vision-1.jpg', 'vision-2.jpg'], effort: 'high' },
    );
    const paths = inv.args.map((a) => posixPath(a));
    expect(paths.filter((a) => a === '-i')).toHaveLength(2);
    expect(paths).toContain('/tmp/x/vision-1.jpg');
    expect(paths).toContain('/tmp/x/vision-2.jpg');
    expect(inv.args).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort=high']));
  });

  it('lists every frame in the Claude stdin prompt and passes effort through buildCliArgs', () => {
    const inv = buildCliVisionInvocation(
      { id: 'claude-code', command: 'claude', args: [] },
      'claude-opus-4-8',
      '/tmp/y',
      'describe motion',
      { imageNames: ['vision-1.jpg', 'vision-2.jpg'], effort: 'high' },
    );
    expect(inv.stdin).toContain('vision-1.jpg');
    expect(inv.stdin).toContain('vision-2.jpg');
    expect(inv.stdin).toMatch(/chronological/i);
    expect(inv.args).toEqual(expect.arrayContaining(['--effort', 'high']));
  });
  it('builds an Antigravity invocation with staged frame references in cwd', () => {
    const inv = buildCliVisionInvocation(
      { id: 'antigravity-cli', command: 'agy', args: ['--print', '--dangerously-skip-permissions'], models: ['gemini-4-neon-medium', 'gemini-4-neon-high'] },
      'gemini-4-neon-high',
      '/tmp/z',
      'describe motion',
      { imageNames: ['vision-1.jpg', 'vision-2.jpg'] },
    );
    expect(inv.command).toBe('agy');
    expect(inv.args).toEqual(expect.arrayContaining(['--model', 'gemini-4-neon', '--effort', 'high', '--print']));
    expect(inv.stdin).toContain('vision-1.jpg');
    expect(inv.stdin).toContain('vision-2.jpg');
    expect(inv.stdin).toMatch(/chronological/i);
    expect(posixPath(inv.cwd)).toBe('/tmp/z');
  });
});

describe('prepareCliVisionRun', () => {
  it('stages multiple files for the shared runner and removes them on cleanup', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), 'portos-vision-source-'));
    try {
      const first = join(sourceDir, 'first.png');
      const second = join(sourceDir, 'second.jpg');
      await Promise.all([writeFile(first, 'one'), writeFile(second, 'two')]);
      const prepared = await prepareCliVisionRun({
        provider: { id: 'codex', command: 'codex', args: [] },
        imagePaths: [first, second],
        prompt: 'compare',
        model: 'gpt-5',
        effort: 'high',
      });
      expect(prepared.invocation.args.filter((arg) => arg === '-i')).toHaveLength(2);
      expect(prepared.invocation.cwd).toMatch(/portos-vision-run-/);
      await prepared.cleanup();
      await expect(import('node:fs/promises').then(({ stat }) => stat(prepared.invocation.cwd))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });
});
