/**
 * Test for migration 521 — list the current Claude models on the Claude Code providers.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './521-claude-current-models.js';

describe('migration 521 — current Claude models', () => {
  let rootDir;
  const path = () => join(rootDir, 'data/providers.json');
  const write = (providers) => writeFileSync(path(), `${JSON.stringify({ providers }, null, 2)}\n`);
  const raw = () => readFileSync(path(), 'utf-8');

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'mig521-'));
    mkdirSync(join(rootDir, 'data'));
  });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('appends only missing ids, keeps an edited default and pins, and changes nothing on a second run', async () => {
    const edited = { models: ['my-model', 'claude-haiku-5-5'], defaultModel: 'my-model', heavyModel: 'claude-opus-5', ultraModel: 'my-model' };
    write({ 'claude-code': edited, 'claude-code-tui': { models: [] }, other: { models: ['x'] } });

    expect((await migration.up({ rootDir })).updated).toBe(1);
    const { providers } = JSON.parse(raw());
    expect(providers['claude-code']).toEqual({
      ...edited,
      models: ['my-model', 'claude-haiku-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2'],
    });
    expect(providers['claude-code-tui']).toEqual({ models: [] });
    expect(providers.other).toEqual({ models: ['x'] });

    const after = raw();
    expect((await migration.up({ rootDir })).reason).toBe('already-current');
    expect(raw()).toBe(after);
  });

  it('has nothing to add on a fresh install, whose seed already defaults to the current Opus', async () => {
    const seed = readFileSync(new URL('../../data.reference/providers.json', import.meta.url), 'utf-8');
    writeFileSync(path(), seed);
    expect((await migration.up({ rootDir })).reason).toBe('already-current');
    for (const id of ['claude-code', 'claude-code-tui']) {
      expect(JSON.parse(seed).providers[id].defaultModel).toBe('claude-opus-5-6');
    }
  });
});
