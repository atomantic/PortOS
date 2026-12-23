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
