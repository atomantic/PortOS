import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './508-post-learn-session-module.js';

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function seededRoot(content) {
  const rootDir = await mkdtemp(join(tmpdir(), 'post-learn-module-'));
  roots.push(rootDir);
  const path = join(rootDir, 'data', 'meatspace', 'post-config.json');
  await mkdir(join(rootDir, 'data', 'meatspace'), { recursive: true });
  if (content !== undefined) await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
  return { rootDir, read: () => readFile(path, 'utf8') };
}

describe('POST Learn session module migration', () => {
  it('adds Learn once and keeps every other setting', async () => {
    const { rootDir, read } = await seededRoot({ sessionModules: ['mental-math', 'memory'], quickDurationMin: 10 });
    expect(await migration.up({ rootDir })).toEqual({ updated: 1 });
    expect(JSON.parse(await read())).toEqual({ sessionModules: ['mental-math', 'memory', 'learn'], quickDurationMin: 10 });
    expect(await migration.up({ rootDir })).toMatchObject({ updated: 0 });
  });

  it.each([
    ['a deliberate empty list', { sessionModules: [] }],
    ['a config that never set the list', { quickDurationMin: 5 }],
    ['unreadable JSON', '{"sessionModules":'],
  ])('leaves %s alone', async (_name, content) => {
    const { rootDir, read } = await seededRoot(content);
    const before = await read();
    expect(await migration.up({ rootDir })).toMatchObject({ updated: 0 });
    expect(await read()).toBe(before);
  });

  it('does nothing on an install without a POST config', async () => {
    const { rootDir } = await seededRoot();
    expect(await migration.up({ rootDir })).toMatchObject({ updated: 0 });
  });
});
