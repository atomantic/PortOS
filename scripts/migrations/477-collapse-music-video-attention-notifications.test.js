import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import migration from './477-collapse-music-video-attention-notifications.js';

let rootDir, path;
beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'standing-notifications-'));
  await mkdir(join(rootDir, 'data'));
  path = join(rootDir, 'data', 'notifications.json');
});
afterEach(async () => rm(rootDir, { recursive: true, force: true }));

it('keeps the newest alert per project and preserves the bytes of all surviving records', async () => {
  const attention = (projectId, timestamp) => JSON.stringify({
    type: 'music_video_attention', timestamp, metadata: { projectId },
  });
  const older = attention('example-a', '2025-04-02T00:00:00Z');
  const newest = attention('example-a', '2025-04-03T00:00:00Z');
  const otherProject = attention('example-b', '2025-04-01T00:00:00Z');
  const unrelated = String.raw`{ "metadata":{"projectId":"example-a"}, "type": "code_review", "title": "\u0041, \"[{}]\"" }`;
  const raw = '{ "extra": { "notifications": [1, 2] }, "notifications": [';
  const end = '], "version": 1 }\n';
  await writeFile(path, raw + [older, unrelated, newest, older, otherProject].join(',') + end);
  await migration.up({ rootDir });
  const expected = raw + [unrelated, newest, otherProject].join(',') + end;
  expect(await readFile(path, 'utf8')).toBe(expected);
  const first = await stat(path);
  await migration.up({ rootDir });
  const second = await stat(path);
  expect(second.ino).toBe(first.ino);
  expect(await readFile(path, 'utf8')).toBe(expected);
});

it('leaves an absent notification store absent', async () => {
  await migration.up({ rootDir });
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});
