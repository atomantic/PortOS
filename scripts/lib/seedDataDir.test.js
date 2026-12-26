import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedDataDir } from './seedDataDir.js';

const repoRoot = join(import.meta.dirname, '..', '..');

describe('seedDataDir migration safety', () => {
  let root;
  let referenceDir;
  let dataDir;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'portos-seed-data-'));
    referenceDir = join(root, 'data.reference');
    dataDir = join(root, 'data');
    mkdirSync(join(referenceDir, 'cos'), { recursive: true });
    // Simulate an accidentally reintroduced seed for migration 339's output.
    writeFileSync(join(referenceDir, 'cos/config.json'), 'shipped default');
    writeFileSync(join(referenceDir, 'cos/starter.json'), 'starter content');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each(['fresh', 'existing'])('never creates a migration-owned file in a %s install', (install) => {
    if (install === 'existing') mkdirSync(dataDir);
    seedDataDir({ referenceDir, dataDir });
    expect(existsSync(join(dataDir, 'cos/config.json'))).toBe(false);
  });

  it('preserves the bytes of an existing migration-owned file', () => {
    mkdirSync(join(dataDir, 'cos'), { recursive: true });
    const original = Buffer.from([0, 255, 10, 123, 125]);
    writeFileSync(join(dataDir, 'cos/config.json'), original);
    seedDataDir({ referenceDir, dataDir });
    expect(readFileSync(join(dataDir, 'cos/config.json'))).toEqual(original);
  });

  // The table is read in place from data.reference/; a copy in data/ would go stale (#16090).
  it.each(['fresh', 'existing'])('never copies the shipped prompt-hash table into a %s install', (install) => {
    if (install === 'existing') mkdirSync(dataDir);
    mkdirSync(join(referenceDir, 'prompts', 'stages'), { recursive: true });
    writeFileSync(join(referenceDir, 'prompts', 'shipped-hashes.json'), '{}');
    writeFileSync(join(referenceDir, 'prompts', 'stages', 'a.md'), '# a');
    seedDataDir({ referenceDir, dataDir });
    expect(existsSync(join(dataDir, 'prompts', 'shipped-hashes.json'))).toBe(false);
    expect(existsSync(join(dataDir, 'prompts', 'stages', 'a.md'))).toBe(true);
  });

  it.each(['fresh', 'existing'])('leaves the Alba assets for the catalog to publish on a %s install', (install) => {
    if (install === 'existing') mkdirSync(dataDir);
    mkdirSync(join(referenceDir, 'catalog', 'alba'), { recursive: true });
    writeFileSync(join(referenceDir, 'catalog', 'alba', 'depth.png'), 'sample');
    writeFileSync(join(referenceDir, 'catalog', 'sibling.json'), '{}');
    seedDataDir({ referenceDir, dataDir });
    expect(existsSync(join(dataDir, 'catalog', 'alba'))).toBe(false);
    expect(existsSync(join(dataDir, 'catalog', 'sibling.json'))).toBe(true);
  });

  it('copies a missing ordinary file without replacing customized content on upgrade', () => {
    mkdirSync(join(dataDir, 'cos'), { recursive: true });
    writeFileSync(join(referenceDir, 'cos/custom.json'), 'shipped customization');
    writeFileSync(join(dataDir, 'cos/custom.json'), 'user customization');
    seedDataDir({ referenceDir, dataDir });
    expect(readFileSync(join(dataDir, 'cos/starter.json'), 'utf8')).toBe('starter content');
    expect(readFileSync(join(dataDir, 'cos/custom.json'), 'utf8')).toBe('user customization');
  });
});

describe('data.reference seeds', () => {
  it('ships no retired agents key in data.reference/cos/state.json (#12814)', () => {
    const stateSeed = JSON.parse(readFileSync(join(repoRoot, 'data.reference', 'cos', 'state.json'), 'utf8'));
    expect(Object.hasOwn(stateSeed, 'agents')).toBe(false);
  });
});
