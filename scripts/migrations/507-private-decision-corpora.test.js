import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './507-private-decision-corpora.js';

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const newRoot = async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'decision-corpora-'));
  roots.push(rootDir);
  return rootDir;
};

describe('private decision corpora migration', () => {
  it('drops the account-less notification corpus, tightens the rest, and is safe to run again', async () => {
    const rootDir = await newRoot();
    const corpora = join(rootDir, 'data', 'jev', 'decision-corpora');
    for (const decisionId of ['github-notification-sort', 'brain-destination']) {
      const dir = join(corpora, decisionId);
      await mkdir(dir, { recursive: true });
      await chmod(dir, 0o755);
      for (const name of ['train.jsonl', 'gold.jsonl', 'manifest.json']) {
        await writeFile(join(dir, name), '{}');
        await chmod(join(dir, name), 0o644);
      }
    }

    await migration.up({ rootDir });
    await migration.up({ rootDir });

    await expect(stat(join(corpora, 'github-notification-sort'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (process.platform === 'win32') return;
    expect((await stat(join(corpora, 'brain-destination'))).mode & 0o777).toBe(0o700);
    for (const name of ['train.jsonl', 'gold.jsonl', 'manifest.json']) {
      expect((await stat(join(corpora, 'brain-destination', name))).mode & 0o777).toBe(0o600);
    }
  });

  it('creates nothing on an install with no corpora', async () => {
    const rootDir = await newRoot();
    await migration.up({ rootDir });
    await expect(stat(join(rootDir, 'data'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
