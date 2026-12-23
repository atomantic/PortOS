import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const mocks = vi.hoisted(() => ({ apps: [] }));
vi.mock('./apps.js', () => ({ getActiveApps: async () => mocks.apps }));

import { getGsdPendingActions, getGsdProject } from './gsdService.js';

describe('getGsdProject config.json', () => {
  let repoPath;
  let sequence = 0;

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    repoPath = await mkdtemp(join(tmpdir(), 'portos-gsd-config-'));
    await mkdir(join(repoPath, '.planning', 'phases', '01'), { recursive: true });
    await writeFile(join(repoPath, '.planning', 'phases', '01', '01-PLAN.md'), '- [ ] Synthetic task');
    // Unique id per test: the service caches by id.
    mocks.apps = [{ id: `config-app-${++sequence}`, name: 'Example App', repoPath }];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(repoPath, { recursive: true, force: true });
  });

  const writeConfig = (content) => writeFile(join(repoPath, '.planning', 'config.json'), content);

  it.each([
    ['a trailing comma', '{"mode": "yolo",}'],
    ['an empty file', ''],
    ['a non-object', '[]'],
    ['a non-string mode', '{"mode": {}}'],
    ['a non-string depth', '{"depth": {}}'],
  ])('flags %s and keeps phases and actions', async (_label, content) => {
    await writeConfig(content);
    const { id } = mocks.apps[0];
    const project = await getGsdProject(id);
    expect(project).toMatchObject({ config: null, configError: 'malformed' });
    expect(project.phases.map(p => p.id)).toEqual(['01']);
    expect(await getGsdPendingActions(id)).toHaveLength(1);
  });

  // File modes cannot deny a read on Windows or to root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('flags an unreadable file', async () => {
    await writeConfig('{}');
    await chmod(join(repoPath, '.planning', 'config.json'), 0o000);
    expect(await getGsdProject(mocks.apps[0].id)).toMatchObject({ config: null, configError: 'unreadable' });
  });

  it('raises no flag for a missing file, and keeps every key of a valid one', async () => {
    expect(await getGsdProject(mocks.apps[0].id)).toMatchObject({ config: null, configError: null });
    const config = { mode: 'yolo', depth: null, workflow: { research: true } };
    await writeConfig(JSON.stringify(config));
    mocks.apps[0].id = `config-app-${++sequence}`;
    const project = await getGsdProject(mocks.apps[0].id);
    expect(project.config).toEqual(config);
    expect(project.configError).toBeNull();
  });
});
