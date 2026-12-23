import { afterEach, describe, expect, it, vi } from 'vitest';
import { link, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertGrokMediaInspection, findGrokMediaOutput, grokMediaDisallowedTools, prepareGrokMediaRun } from './mediaRun.js';
import { GROK_CATALOGS } from '../../services/imageGen/grokCatalog.js';

const scratch = '/render/scratch';
const inspection = { cwd: scratch, projectRoot: null, hooks: [], mcpServers: [], plugins: [], lspServers: [] };
const verify = patch => assertGrokMediaInspection(JSON.stringify({ ...inspection, ...patch }), scratch);
const fixture = async (run) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'grok-media-scope-')));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
};

describe('Grok media scope', () => {
  it('admits a scratch workspace with disabled compatibility hooks only', () => {
    expect(() => verify({ hooks: [{ compatibilityStatus: 'disabled' }] })).not.toThrow();
    expect(() => verify({ cwd: '/other' })).toThrow(/isolated render workspace/);
    expect(() => verify({ projectRoot: '/repo' })).toThrow(/isolated render workspace/);
    expect(() => verify({ mcpServers: undefined })).toThrow(/did not verify/);
  });

  it.each(['hooks', 'plugins', 'mcpServers', 'lspServers'])('rejects active %s', key => {
    expect(() => verify({ [key]: [{}] })).toThrow(/no unrestricted fallback/i);
  });

  it('never disallows a 1.x name that maps onto an allowed unified media tool', () => {
    const image = grokMediaDisallowedTools(['GenerateImage']);
    expect(image).not.toContain('GenerateImage');
    expect(image).not.toContain('image_gen');
    expect(image).not.toContain('image_edit');
    expect(image).toContain('image_to_video');
    expect(image).toContain('run_terminal_command');

    const video = grokMediaDisallowedTools(['GenerateImage', 'GenerateVideo']);
    expect(video).not.toContain('image_to_video');
    expect(video).not.toContain('image_edit');

    const legacy = grokMediaDisallowedTools(['image_edit']);
    expect(legacy).not.toContain('GenerateImage');
    expect(legacy).not.toContain('image_gen');
    expect(legacy).toContain('reference_to_video');
  });

  // #25656: denying either name of an allowed tool removes it on the unified CLI.
  it('keeps every name of an allowed operator or video tool off the deny list', () => {
    const coding = grokMediaDisallowedTools(['reference_to_video', 'run_terminal_cmd', 'read_file', 'write', 'search_replace']);
    for (const kept of ['GenerateVideo', 'Shell', 'Await', 'run_terminal_command', 'StrReplace', 'EditNotebook', 'read_file', 'write']) {
      expect(coding).not.toContain(kept);
    }
    for (const removed of ['GenerateImage', 'CallMcpTool', 'CreateGoal', 'UpdateGoal', 'SwitchMode', 'Execute', 'Task', 'Delete']) {
      expect(coding).toContain(removed);
    }

    const restricted = grokMediaDisallowedTools(['GenerateImage']);
    expect(restricted).toEqual(expect.arrayContaining(['Shell', 'Await', 'StrReplace', 'GenerateVideo']));
  });

  it('does not let callers supply shell or arbitrary tool names', async () => {
    await expect(prepareGrokMediaRun({ tools: ['GenerateImage', 'run_terminal_command'] })).rejects.toMatchObject({ code: 'GROK_MEDIA_SCOPE_UNAVAILABLE' });
  });

  describe('restricted read grants (#23709)', () => {
    afterEach(() => vi.unstubAllEnvs());
    // Each case is refused before the CLI is spawned.
    const prepare = async (root, workspace, options) => {
      const scratchDir = join(root, workspace);
      await mkdir(join(root, 'grok-home'), { recursive: true });
      await mkdir(scratchDir, { recursive: true });
      vi.stubEnv('GROK_HOME', join(root, 'grok-home'));
      return { scratchDir, run: () => prepareGrokMediaRun({ bin: 'grok', scratchDir, tools: ['image_to_video'], prompt: 'p', catalog: GROK_CATALOGS.unified, restricted: true, ...options }) };
    };

    it('refuses a 1.x CLI before it writes the workspace profile', async () => fixture(async root => {
      const { scratchDir, run } = await prepare(root, 'job', { catalog: GROK_CATALOGS.legacy, inputs: ['input-1.png'] });
      await expect(run()).rejects.toMatchObject({ code: 'GROK_MEDIA_TOOL_APPROVAL_UNAVAILABLE' });
      await expect(lstat(join(scratchDir, '.grok'))).rejects.toMatchObject({ code: 'ENOENT' });
    }));

    it.each([['../secret.png'], ['*.png'], ['.grok'], ['input-1.png']])('grants no path, glob or missing input (%s)', async name => fixture(async root => {
      const { run } = await prepare(root, 'job', { inputs: [name] });
      await expect(run()).rejects.toMatchObject({ code: 'GROK_MEDIA_SCOPE_UNAVAILABLE' });
    }));

    it.skipIf(process.platform === 'win32')('never grants a staged input that links elsewhere', async () => fixture(async root => {
      const { scratchDir, run } = await prepare(root, 'job', { inputs: ['input-1.png'] });
      await writeFile(join(root, 'private.png'), 'private');
      await symlink(join(root, 'private.png'), join(scratchDir, 'input-1.png'));
      await expect(run()).rejects.toMatchObject({ code: 'GROK_MEDIA_SCOPE_UNAVAILABLE' });
      await rm(join(scratchDir, 'input-1.png'));
      await link(join(root, 'private.png'), join(scratchDir, 'input-1.png'));
      await expect(run()).rejects.toMatchObject({ code: 'GROK_MEDIA_SCOPE_UNAVAILABLE' });
    }));

    it('reports an unavailable scoped read when the workspace path is rule syntax', async () => fixture(async root => {
      const { scratchDir, run } = await prepare(root, 'job (1)', { inputs: ['input-1.png'] });
      await writeFile(join(scratchDir, 'input-1.png'), 'frame');
      const refused = run();
      await expect(refused).rejects.toMatchObject({ code: 'GROK_MEDIA_INPUT_READ_UNAVAILABLE', status: 503 });
      await expect(refused).rejects.not.toThrow(root);
    }));
  });

  // #25656: a profile with many skills reports more than the default 64 KiB cap,
  // and the cut JSON was refused as "unrecognized Grok inspect output".
  it.skipIf(process.platform === 'win32')('reads a long inspect report and allowlists the coding tools by ID', async () => fixture(async root => {
    const bin = join(root, 'grok');
    const scratchDir = join(root, 'job');
    await mkdir(scratchDir);
    vi.stubEnv('GROK_HOME', root);
    await writeFile(bin, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ grokVersion: '2.0.25', cwd: process.cwd(), projectRoot: null, hooks: [], mcpServers: [], plugins: [], lspServers: [], skills: ['x'.repeat(200_000)] }));`, { mode: 0o755 });
    const { args } = await prepareGrokMediaRun({ bin, scratchDir, tools: ['GenerateImage'], prompt: 'p', catalog: GROK_CATALOGS.unified })
      .finally(() => vi.unstubAllEnvs());
    expect(args[args.indexOf('--tools') + 1]).toBe('GenerateImage,run_terminal_cmd,read_file,write,search_replace');
  }));

  it('uses this session’s media directory, rejects ambiguity, and prefers the exact staged path', async () => fixture(async root => {
    const sessionRoot = join(root, 'session');
    const media = join(sessionRoot, 'videos', '1.mp4');
    const stagingPath = join(root, 'output.mp4');
    const params = { stagingPath, sessionRoot, kind: 'video' };
    await mkdir(join(sessionRoot, 'videos'), { recursive: true });
    await writeFile(media, 'clip');
    expect(await findGrokMediaOutput(params)).toBe(media);
    await writeFile(join(sessionRoot, 'videos', '2.mp4'), 'extra');
    expect(await findGrokMediaOutput(params)).toBeNull();
    await writeFile(stagingPath, 'output');
    expect(await findGrokMediaOutput(params)).toBe(stagingPath);
  }));

  it.skipIf(process.platform === 'win32')('never opens symlinked or hardlinked staging output', async () => fixture(async root => {
    const outside = join(root, 'outside.png');
    const stagingPath = join(root, 'output.png');
    const params = { stagingPath, sessionRoot: join(root, 'session'), kind: 'image' };
    await writeFile(outside, 'private');
    await symlink(outside, stagingPath);
    expect(await findGrokMediaOutput(params)).toBeNull();
    await rm(stagingPath);
    await link(outside, stagingPath);
    expect(await findGrokMediaOutput(params)).toBeNull();
  }));
});
