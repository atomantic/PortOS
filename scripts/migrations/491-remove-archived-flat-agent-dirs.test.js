import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveInstallRoot } from '../../server/lib/dataRoot.js';
import migration from './491-remove-archived-flat-agent-dirs.js';

let rootDir;
const agentsDir = (...parts) => join(rootDir, 'data', 'cos', 'agents', ...parts);
const bucket = '2026-01-01';

async function createRecord(parts, files) {
  const dir = agentsDir(...parts);
  await mkdir(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(dir, name), contents);
  }
}

async function createDuplicate(id, flatFiles, archiveFiles = { 'metadata.json': '{"status":"completed"}' }) {
  await createRecord([id], flatFiles);
  await createRecord([bucket, id], archiveFiles);
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'portos-flat-agent-migration-'));
  vi.stubEnv('PORTOS_DATA_ROOT', rootDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(rootDir, { recursive: true, force: true });
});

describe('remove archived duplicate flat agent directories', () => {
  const migrate = () => migration.up({ rootDir: resolveInstallRoot(join(rootDir, 'checkout')) });

  it('deletes only disposable flat artifacts that have an archived record', async () => {
    await createDuplicate('agent-duplicate', { 'output.txt': 'late output', 'metadata.json': '{"exitCode":137}' });
    await createDuplicate('agent-output-only', { 'output.txt': 'late output' });
    await createDuplicate('agent-raw', { 'output.txt': 'late output', 'raw.txt': 'original transcript' });
    await createDuplicate('agent-running', { 'metadata.json': '{"status":"running"}' });
    await createDuplicate('agent-malformed', { 'metadata.json': '{broken' });
    await createDuplicate('agent-no-archived-metadata', { 'output.txt': 'original output' }, {});
    await createRecord(['agent-unarchived'], { 'output.txt': 'original output' });
    await createRecord(['unexpected-bucket', 'agent-unarchived'], { 'metadata.json': '{"status":"completed"}' });

    await expect(migrate()).resolves.toEqual({ removed: 2 });

    expect((await readdir(agentsDir())).sort()).toEqual([
      bucket, 'agent-malformed', 'agent-no-archived-metadata', 'agent-raw', 'agent-running', 'agent-unarchived',
      'unexpected-bucket',
    ]);
    expect(await readFile(agentsDir('agent-raw', 'raw.txt'), 'utf8')).toBe('original transcript');
    expect(await readFile(agentsDir(bucket, 'agent-duplicate', 'metadata.json'), 'utf8')).toBe('{"status":"completed"}');
    await expect(migrate()).resolves.toEqual({ removed: 0 });
  });

  it('does not create an input tree on a fresh install', async () => {
    await expect(migrate()).resolves.toEqual({ removed: 0 });
    expect(await readdir(rootDir)).toEqual([]);
  });
});
