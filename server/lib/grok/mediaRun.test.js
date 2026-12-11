import { describe, expect, it } from 'vitest';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertGrokMediaInspection, findGrokMediaOutput, prepareGrokMediaRun } from './mediaRun.js';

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

  it('does not let callers supply shell or arbitrary tool names', async () => {
    await expect(prepareGrokMediaRun({ tools: ['GenerateImage', 'run_terminal_command'] })).rejects.toMatchObject({ code: 'GROK_MEDIA_SCOPE_UNAVAILABLE' });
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
