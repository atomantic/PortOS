import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './500-retire-goal-fidelity-follow-up-settings.js';

describe('migration 500: retire goal-fidelity follow-up settings', () => {
  let rootDir;
  const settingsPath = () => join(rootDir, 'data', 'settings.json');
  const readSettings = () => JSON.parse(readFileSync(settingsPath(), 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-500-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('strips the three retired keys, keeping the rest', async () => {
    writeFileSync(settingsPath(), JSON.stringify({
      theme: 'dark',
      codeReview: {
        reviewers: ['ollama'],
        goalFidelity: { enabled: true, backend: 'ollama', model: 'example-model', fileIssue: true, queueTask: true, followUpOn: 'any-finding' },
      },
    }));
    expect(await migration.up({ rootDir })).toEqual({ settings: true });

    const after = readSettings();
    expect(after).toEqual({
      theme: 'dark',
      codeReview: { reviewers: ['ollama'], goalFidelity: { enabled: true, backend: 'ollama', model: 'example-model' } },
    });
  });

  it('writes nothing when no retired key is stored, and nothing on a second run', async () => {
    writeFileSync(settingsPath(), JSON.stringify({ codeReview: { goalFidelity: { enabled: false } } }));
    const mtime = statSync(settingsPath()).mtimeMs;
    expect(await migration.up({ rootDir })).toEqual({ settings: false });
    expect(statSync(settingsPath()).mtimeMs).toBe(mtime);

    writeFileSync(settingsPath(), JSON.stringify({ codeReview: { goalFidelity: { queueTask: false } } }));
    expect(await migration.up({ rootDir })).toEqual({ settings: true });
    expect(await migration.up({ rootDir })).toEqual({ settings: false });
  });

  it('tolerates a missing or malformed settings file', async () => {
    expect(await migration.up({ rootDir })).toEqual({ settings: false });
    writeFileSync(settingsPath(), JSON.stringify({ codeReview: { goalFidelity: 'x' } }));
    expect(await migration.up({ rootDir })).toEqual({ settings: false });
  });
});
