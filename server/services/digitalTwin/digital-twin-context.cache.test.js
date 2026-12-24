/**
 * Cache and ENOENT behavior tests for Digital Twin document readers (#21401):
 * - readTwinDoc stores { mtimeMs, content, sha256 } in docContentCache
 * - sha256Text computes once per mtime change (not on cache hits)
 * - getDigitalTwinContextWithDocs skips ENOENT docs while preserving priority order and budget truncation
 * - exportDigitalTwin reuses readTwinDoc / docContentCache
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { UNTRUSTED_REFERENCE_NOTICE } from '../../lib/promptFencing.js';

const tempRoot = createTempDataRoot('portos-dt-context-cache-');
const twinDir = join(tempRoot, 'digital-twin');

const spies = vi.hoisted(() => ({
  sha256Calls: [],
  readCalls: [],
}));

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});

vi.mock('../../lib/fileCore.js', async () => {
  const actual = await vi.importActual('../../lib/fileCore.js');
  return {
    ...actual,
    sha256Text: (text) => {
      spies.sha256Calls.push(text);
      return actual.sha256Text(text);
    },
  };
});

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual('node:fs/promises');
  return {
    ...actual,
    readFile: async (path, ...args) => {
      spies.readCalls.push(String(path));
      return actual.readFile(path, ...args);
    },
  };
});

const { sha256Text } = await vi.importActual('../../lib/fileCore.js');
const { saveMeta } = await import('./digital-twin-meta.js');
const cacheModule = await import('./digital-twin-cache.js');
const { getDigitalTwinContextWithDocs, readTwinDoc } = await import('./digital-twin-context.js');
const { exportDigitalTwin } = await import('./digital-twin-export.js');

async function seedDocs(docs) {
  mkdirSync(twinDir, { recursive: true });
  const metaDocs = docs.map((doc, idx) => {
    const filePath = join(twinDir, doc.filename);
    if (doc.content !== null) {
      writeFileSync(filePath, doc.content, 'utf-8');
      if (doc.mtime) utimesSync(filePath, doc.mtime, doc.mtime);
    }
    return {
      id: `doc-${idx + 1}`,
      filename: doc.filename,
      title: doc.title ?? doc.filename,
      category: doc.category ?? 'core',
      enabled: doc.enabled ?? true,
      weight: doc.weight ?? 5,
      priority: doc.priority ?? idx,
      ...(doc.operatorContentSha ? { operatorContentSha: doc.operatorContentSha } : {}),
    };
  });
  await saveMeta({
    version: '1.0.0',
    documents: metaDocs,
    deletedDocuments: [],
    personas: [],
    deletedPersonas: [],
    settings: { maxContextTokens: 4000 },
  });
}

beforeEach(() => {
  rmSync(twinDir, { recursive: true, force: true });
  cacheModule.invalidateDigitalTwinCaches();
  spies.sha256Calls.length = 0;
  spies.readCalls.length = 0;
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('readTwinDoc & docContentCache (#21401)', () => {
  it('computes sha256Text once per mtimeMs change and reuses { mtimeMs, content, sha256 } across context and export cache hits', async () => {
    const ownerText = 'Prefer direct feedback and concise summaries.';
    const ownerSha = sha256Text(ownerText);
    const t1 = new Date('2026-01-01T00:00:00.000Z');
    const t2 = new Date('2026-01-01T00:05:00.000Z');

    await seedDocs([
      { filename: 'OWNER.md', weight: 10, priority: 0, content: ownerText, mtime: t1, operatorContentSha: ownerSha },
    ]);

    const filePath = join(twinDir, 'OWNER.md');
    spies.sha256Calls.length = 0;
    spies.readCalls.length = 0;

    // First call: cache miss -> reads file once and hashes once
    const first = await getDigitalTwinContextWithDocs({ includePrivacyContext: false });
    expect(first.documentsUsed).toEqual(['OWNER.md']);
    expect(first.content).toContain(ownerText);
    expect(first.content).not.toContain(UNTRUSTED_REFERENCE_NOTICE);
    expect(spies.sha256Calls).toHaveLength(1);
    expect(spies.readCalls.filter(p => p === filePath)).toHaveLength(1);
    expect(cacheModule.docContentCache.get(filePath)).toEqual({
      mtimeMs: t1.getTime(),
      content: ownerText,
      sha256: ownerSha,
    });

    // Second call (same mtime): cache hit -> no readFile, no sha256Text
    const second = await getDigitalTwinContextWithDocs({ includePrivacyContext: false });
    expect(second).toEqual(first);
    expect(spies.sha256Calls).toHaveLength(1);
    expect(spies.readCalls.filter(p => p === filePath)).toHaveLength(1);

    // Export also reuses the warm docContentCache entry without re-reading
    const exported = await exportDigitalTwin('system_prompt');
    expect(exported.content).toContain(ownerText);
    expect(spies.sha256Calls).toHaveLength(1);
    expect(spies.readCalls.filter(p => p === filePath)).toHaveLength(1);

    // Update file and advance mtime: recomputes hash once and invalidates attestation match
    const modifiedText = 'Modified external content.';
    writeFileSync(filePath, modifiedText, 'utf-8');
    utimesSync(filePath, t2, t2);

    const third = await getDigitalTwinContextWithDocs({ includePrivacyContext: false });
    expect(third.content).toContain(UNTRUSTED_REFERENCE_NOTICE);
    expect(third.content).toContain(modifiedText);
    expect(spies.sha256Calls).toHaveLength(2);
    expect(spies.readCalls.filter(p => p === filePath)).toHaveLength(2);
    expect(cacheModule.docContentCache.get(filePath)).toEqual({
      mtimeMs: t2.getTime(),
      content: modifiedText,
      sha256: sha256Text(modifiedText),
    });
  });

  it('skips ENOENT documents while preserving priority ordering and budget truncation', async () => {
    await seedDocs([
      { filename: 'MISSING.md', weight: 10, priority: 0, content: null },
      { filename: 'FIRST.md', weight: 9, priority: 1, content: 'FIRST_MARKER ' + 'a'.repeat(1200) },
      { filename: 'SECOND.md', weight: 8, priority: 2, content: 'SECOND_MARKER ' + 'b'.repeat(1500) },
      { filename: 'THIRD.md', weight: 7, priority: 3, content: 'THIRD_MARKER should be cut by budget' },
    ]);

    const result = await getDigitalTwinContextWithDocs({ maxTokens: 700, includePrivacyContext: false });
    expect(result.documentsUsed).toEqual(['FIRST.md', 'SECOND.md']);
    expect(result.content).toContain('FIRST_MARKER');
    expect(result.content).toContain('SECOND_MARKER');
    expect(result.content).toContain('[Truncated due to token limit]');
    expect(result.content).not.toContain('THIRD_MARKER');
    expect(result).toMatchObject({ truncated: true, documentsOmitted: 1, limit: expect.any(Number) });
    expect(result.content.indexOf('FIRST_MARKER')).toBeLessThan(result.content.indexOf('SECOND_MARKER'));
  });

  it('puts the named document first, and changes nothing when it is missing or switched off', async () => {
    await seedDocs([
      { filename: 'SOUL.md', weight: 10, content: 'SOUL_MARKER ' + 'a'.repeat(1200) },
      { filename: 'MEMORIES.md', content: 'MEMORIES_MARKER ' + 'b'.repeat(1500) },
      { filename: 'OFF.md', enabled: false, content: 'OFF_MARKER' },
      { filename: 'VALUES.md', content: 'VALUES_MARKER' },
    ]);
    const read = (firstDocument) => getDigitalTwinContextWithDocs({ maxTokens: 700, includePrivacyContext: false, firstDocument });

    const usual = await read();
    expect(usual.documentsUsed).toEqual(['SOUL.md', 'MEMORIES.md']);
    expect((await read('VALUES.md')).documentsUsed).toEqual(['VALUES.md', 'SOUL.md', 'MEMORIES.md']);
    expect(await read('OFF.md')).toEqual(usual);
    expect(await read('BOOKS.md')).toEqual(usual);
  });

  it('returns null for ENOENT and rethrows non-ENOENT errors from readTwinDoc', async () => {
    mkdirSync(twinDir, { recursive: true });
    await expect(readTwinDoc(join(twinDir, 'DOES_NOT_EXIST.md'))).resolves.toBeNull();

    const dirAsDoc = join(twinDir, 'IS_A_DIR.md');
    mkdirSync(dirAsDoc, { recursive: true });
    await expect(readTwinDoc(dirAsDoc)).rejects.toMatchObject({ code: 'EISDIR' });
  });
});
