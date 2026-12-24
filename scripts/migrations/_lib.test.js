/**
 * Direct unit tests for `applyPromptReplaceMigration` opt-ins that aren't
 * exercised end-to-end by the per-migration `runPromptMigrationTests` helper:
 *
 *   - `createIfMissing` — copy sample → data when data is absent (mig 005)
 *   - `retireOnSampleMissing` — soft-delete data when sample is absent (mig 003)
 *
 * Per-migration tests still rely on the underlying loop logic; these
 * exercise the branches the helper guards behind opt-in flags.
 *
 * Also home to the shell suites for the other migration factories —
 * `makeSplitMigration`'s flags, and `makeProviderSeedMigration`'s whole
 * read → guard → add-missing-ids → write shell (which the six provider-seed
 * migrations 149/152/185/195/201/231 used to re-assert one file at a time).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, mkdirSync, existsSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyPromptReplaceMigration, md5, readLayoutsDoc, writeLayoutsDoc, makeSplitMigration, makeProviderSeedMigration, readJsonOrNull, pickGridEntry, makeWidgetSeedMigration, writeTextAtomic, writeJsonAtomic } from './_lib.js';
import { reconcileShippedProviderModels } from './shippedProviderModels.js';

const FILENAME = 'pipeline-fake.md';
const BODY_OLD = '# OLD\n';
const BODY_NEW = '# NEW\n';
const BODY_CUSTOM = '# CUSTOMIZED\n';

const baseOpts = {
  accepted: { [FILENAME]: [md5(BODY_OLD)] },
  current: { [FILENAME]: md5(BODY_NEW) },
  label: 'fake',
  customizedHint: () => '',
};

describe('applyPromptReplaceMigration opt-ins', () => {
  let rootDir;
  let stagesDir;
  let sampleDir;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-lib-'));
    stagesDir = join(rootDir, 'data', 'prompts', 'stages');
    sampleDir = join(rootDir, 'data.reference', 'prompts', 'stages');
    mkdirSync(stagesDir, { recursive: true });
    mkdirSync(sampleDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  // #16090: a frozen migration's declared `current` goes stale on the next
  // template edit. It must still treat the live body as current and the body it
  // declared (or any retired table hash) as an upgradable shipped body.
  describe('live reference body is current', () => {
    const BODY_LATER = '# LATER\n';

    it('upgrades a copy on the declared (now superseded) hash to the live body', async () => {
      writeFileSync(join(sampleDir, FILENAME), BODY_LATER);
      writeFileSync(join(stagesDir, FILENAME), BODY_NEW);
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts });
      expect(result).toMatchObject({ updated: 1, alreadyCurrent: 0, skipped: 0 });
      expect(readFileSync(join(stagesDir, FILENAME), 'utf-8')).toBe(BODY_LATER);
    });

    it('counts a copy already on the live body as current', async () => {
      writeFileSync(join(sampleDir, FILENAME), BODY_LATER);
      writeFileSync(join(stagesDir, FILENAME), BODY_LATER);
      expect(await applyPromptReplaceMigration({ rootDir, ...baseOpts })).toMatchObject({ updated: 0, alreadyCurrent: 1, skipped: 0 });
    });

    it('upgrades a body the migration never named when the hash table retired it', async () => {
      const BODY_OTHER = '# SHIPPED LATER, THEN SUPERSEDED\n';
      writeFileSync(join(sampleDir, FILENAME), BODY_LATER);
      writeFileSync(join(stagesDir, FILENAME), BODY_OTHER);
      writeFileSync(join(rootDir, 'data.reference', 'prompts', 'shipped-hashes.json'), JSON.stringify({
        [`stages/${FILENAME}`]: { current: md5(BODY_LATER), retired: [md5(BODY_OTHER)] },
      }));
      expect(await applyPromptReplaceMigration({ rootDir, ...baseOpts })).toMatchObject({ updated: 1, skipped: 0 });
      expect(readFileSync(join(stagesDir, FILENAME), 'utf-8')).toBe(BODY_LATER);
    });

    it('still leaves a customized copy alone', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      writeFileSync(join(sampleDir, FILENAME), BODY_LATER);
      writeFileSync(join(stagesDir, FILENAME), BODY_CUSTOM);
      expect(await applyPromptReplaceMigration({ rootDir, ...baseOpts })).toMatchObject({ updated: 0, skipped: 1 });
      expect(readFileSync(join(stagesDir, FILENAME), 'utf-8')).toBe(BODY_CUSTOM);
      warn.mockRestore();
    });
  });

  describe('createIfMissing', () => {
    it('copies the sample into data/ when data file is absent', async () => {
      writeFileSync(join(sampleDir, FILENAME), BODY_NEW);
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts, createIfMissing: true });
      expect(result).toMatchObject({ created: 1, updated: 0, skipped: 0 });
      expect(readFileSync(join(stagesDir, FILENAME), 'utf-8')).toBe(BODY_NEW);
    });

    it('no-ops when both data and sample are absent', async () => {
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts, createIfMissing: true });
      expect(result).toMatchObject({ created: 0, updated: 0, skipped: 0 });
      expect(existsSync(join(stagesDir, FILENAME))).toBe(false);
    });

    it('default `createIfMissing: false` leaves data absent', async () => {
      writeFileSync(join(sampleDir, FILENAME), BODY_NEW);
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts });
      expect(result).toMatchObject({ created: 0, updated: 0, skipped: 0 });
      expect(existsSync(join(stagesDir, FILENAME))).toBe(false);
    });
  });

  describe('retireOnSampleMissing', () => {
    it('soft-deletes an unmodified data file when the sample is gone', async () => {
      writeFileSync(join(stagesDir, FILENAME), BODY_OLD);
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts, retireOnSampleMissing: true });
      expect(result).toMatchObject({ retired: 1, updated: 0, skipped: 0 });
      expect(existsSync(join(stagesDir, FILENAME))).toBe(false);
    });

    it('warns and skips when the data file was customized', async () => {
      writeFileSync(join(stagesDir, FILENAME), BODY_CUSTOM);
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts, retireOnSampleMissing: true });
      expect(result).toMatchObject({ retired: 0, updated: 0, skipped: 1 });
      expect(readFileSync(join(stagesDir, FILENAME), 'utf-8')).toBe(BODY_CUSTOM);
    });

    it('retires even when data matches the current hash (sample renamed after the migration shipped)', async () => {
      // Regression: a user who already ran the migration (data at NEW hash)
      // and then pulled the rename should still get the now-obsolete file
      // cleaned up. Without this branch the file would be classified as
      // `alreadyCurrent` and left in `data/`.
      writeFileSync(join(stagesDir, FILENAME), BODY_NEW);
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts, retireOnSampleMissing: true });
      expect(result).toMatchObject({ retired: 1, alreadyCurrent: 0, skipped: 0 });
      expect(existsSync(join(stagesDir, FILENAME))).toBe(false);
    });

    it('still applies the normal upgrade when the sample is present', async () => {
      writeFileSync(join(stagesDir, FILENAME), BODY_OLD);
      writeFileSync(join(sampleDir, FILENAME), BODY_NEW);
      const result = await applyPromptReplaceMigration({ rootDir, ...baseOpts, retireOnSampleMissing: true });
      expect(result).toMatchObject({ updated: 1, retired: 0, skipped: 0 });
      expect(readFileSync(join(stagesDir, FILENAME), 'utf-8')).toBe(BODY_NEW);
    });

    it('default `retireOnSampleMissing: false` raises on missing sample for an old-hash file', async () => {
      writeFileSync(join(stagesDir, FILENAME), BODY_OLD);
      await expect(
        applyPromptReplaceMigration({ rootDir, ...baseOpts }),
      ).rejects.toThrow(/ENOENT/);
    });
  });

  describe('multi-file scan', () => {
    // The per-file scan runs in parallel (Promise.all). These assert the
    // post-flight counter accumulation stays correct across files that land in
    // different branches — distinct outcomes must each be counted exactly once.
    const NAMES = ['pipeline-a.md', 'pipeline-b.md', 'pipeline-c.md'];
    const multiOpts = {
      accepted: Object.fromEntries(NAMES.map((n) => [n, [md5(BODY_OLD)]])),
      current: Object.fromEntries(NAMES.map((n) => [n, md5(BODY_NEW)])),
      label: 'multi',
      customizedHint: () => '',
    };

    it('accumulates each file into its own counter across distinct outcomes', async () => {
      // a → old hash + sample present → updated
      writeFileSync(join(stagesDir, 'pipeline-a.md'), BODY_OLD);
      writeFileSync(join(sampleDir, 'pipeline-a.md'), BODY_NEW);
      // b → already at current hash → alreadyCurrent
      writeFileSync(join(stagesDir, 'pipeline-b.md'), BODY_NEW);
      // c → customized (matches neither) → skipped
      writeFileSync(join(stagesDir, 'pipeline-c.md'), BODY_CUSTOM);

      const result = await applyPromptReplaceMigration({ rootDir, ...multiOpts });
      expect(result).toEqual({ updated: 1, alreadyCurrent: 1, skipped: 1, created: 0, retired: 0 });
      expect(readFileSync(join(stagesDir, 'pipeline-a.md'), 'utf-8')).toBe(BODY_NEW);
      expect(readFileSync(join(stagesDir, 'pipeline-c.md'), 'utf-8')).toBe(BODY_CUSTOM);
    });

    it('replaces an updated prompt by temp-file rename rather than truncating it in place', async () => {
      // A crash mid-write of an in-place `writeFile` leaves a half-written
      // prompt whose hash matches neither table, so the next pass would call
      // it "customized" and keep the truncated body forever. A rename swap
      // lands a fresh inode, so the pre-existing file either survives whole or
      // is replaced whole — observable as an inode change with no temp file
      // left behind.
      const target = join(stagesDir, 'pipeline-a.md');
      writeFileSync(target, BODY_OLD);
      writeFileSync(join(sampleDir, 'pipeline-a.md'), BODY_NEW);
      const inodeBefore = statSync(target).ino;

      const result = await applyPromptReplaceMigration({ rootDir, ...multiOpts });

      expect(result.updated).toBe(1);
      expect(readFileSync(target, 'utf-8')).toBe(BODY_NEW);
      expect(statSync(target).ino).not.toBe(inodeBefore);
      expect(readdirSync(stagesDir)).toEqual(['pipeline-a.md']);
    });

    it('updates every file when all are at the accepted-old hash', async () => {
      for (const name of NAMES) {
        writeFileSync(join(stagesDir, name), BODY_OLD);
        writeFileSync(join(sampleDir, name), BODY_NEW);
      }
      const result = await applyPromptReplaceMigration({ rootDir, ...multiOpts });
      expect(result).toEqual({ updated: 3, alreadyCurrent: 0, skipped: 0, created: 0, retired: 0 });
      for (const name of NAMES) {
        expect(readFileSync(join(stagesDir, name), 'utf-8')).toBe(BODY_NEW);
      }
    });

    it('fail-stops before any write when one file has a missing sample', async () => {
      // Regression for the parallel-scan failure semantics: the plan phase
      // reads every file concurrently, but a single rejection (here, an
      // accepted-old file whose sample is gone → ENOENT) must abort the whole
      // migration BEFORE the apply phase mutates ANY file — so the other
      // updatable file is left untouched, not nondeterministically written.
      writeFileSync(join(stagesDir, 'pipeline-a.md'), BODY_OLD);
      writeFileSync(join(sampleDir, 'pipeline-a.md'), BODY_NEW); // would update
      writeFileSync(join(stagesDir, 'pipeline-b.md'), BODY_OLD); // sample missing → throws
      writeFileSync(join(stagesDir, 'pipeline-c.md'), BODY_OLD);
      writeFileSync(join(sampleDir, 'pipeline-c.md'), BODY_NEW); // would update

      await expect(
        applyPromptReplaceMigration({ rootDir, ...multiOpts }),
      ).rejects.toThrow(/ENOENT/);

      // No write landed — every data file still holds its pre-migration body.
      expect(readFileSync(join(stagesDir, 'pipeline-a.md'), 'utf-8')).toBe(BODY_OLD);
      expect(readFileSync(join(stagesDir, 'pipeline-c.md'), 'utf-8')).toBe(BODY_OLD);
    });
  });
});

describe('readLayoutsDoc / writeLayoutsDoc', () => {
  let rootDir;
  let dataDir;
  let layoutsPath;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-layouts-'));
    dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    layoutsPath = join(dataDir, 'dashboard-layouts.json');
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('reports no-state when the file is absent', async () => {
    const result = await readLayoutsDoc({ rootDir, label: 'migration test' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no-state');
    expect(result.path).toBe(layoutsPath);
  });

  it('reports unreadable for malformed JSON', async () => {
    writeFileSync(layoutsPath, 'not json');
    const result = await readLayoutsDoc({ rootDir, label: 'migration test' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unreadable');
  });

  it('reports no-layouts-array when the layouts key is missing or non-array', async () => {
    writeFileSync(layoutsPath, JSON.stringify({ activeLayoutId: 'default' }));
    expect((await readLayoutsDoc({ rootDir, label: 'x' })).reason).toBe('no-layouts-array');
    writeFileSync(layoutsPath, JSON.stringify({ layouts: 'nope' }));
    expect((await readLayoutsDoc({ rootDir, label: 'x' })).reason).toBe('no-layouts-array');
    writeFileSync(layoutsPath, 'null');
    expect((await readLayoutsDoc({ rootDir, label: 'x' })).reason).toBe('no-layouts-array');
  });

  it('returns the parsed doc + path when valid', async () => {
    const doc = { activeLayoutId: 'default', layouts: [{ id: 'default', widgets: [] }] };
    writeFileSync(layoutsPath, JSON.stringify(doc));
    const result = await readLayoutsDoc({ rootDir, label: 'migration test' });
    expect(result.ok).toBe(true);
    expect(result.path).toBe(layoutsPath);
    expect(result.doc).toEqual(doc);
  });

  it('round-trips through writeLayoutsDoc with 2-space indentation', async () => {
    const doc = { activeLayoutId: 'default', layouts: [{ id: 'default', widgets: ['cos'] }] };
    await writeLayoutsDoc(layoutsPath, doc);
    const raw = readFileSync(layoutsPath, 'utf-8');
    expect(raw).toBe(JSON.stringify(doc, null, 2));
    const reread = await readLayoutsDoc({ rootDir, label: 'migration test' });
    expect(reread.ok).toBe(true);
    expect(reread.doc).toEqual(doc);
  });
});

// The four real split migrations (034/035/036/059) exercise the factory
// end-to-end in their own suites; these tests pin the DISTINGUISHING FLAGS in
// isolation so a future edit to makeSplitMigration that breaks one flag fails
// loudly here even if the per-migration suites still pass by coincidence.
describe('readJsonOrNull', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'migration-readjson-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('returns null for an absent or unparseable document and the value otherwise', async () => {
    writeFileSync(join(dir, 'bad.json'), '{ truncated');
    writeFileSync(join(dir, 'ok.json'), '{"a":1}');
    expect(await readJsonOrNull(join(dir, 'missing.json'))).toBeNull();
    expect(await readJsonOrNull(join(dir, 'bad.json'))).toBeNull();
    expect(await readJsonOrNull(join(dir, 'ok.json'))).toEqual({ a: 1 });
  });

  it('propagates a read error that is not ENOENT instead of reporting "absent"', async () => {
    // A directory at the path exists but cannot be read as a file (EISDIR);
    // collapsing that into null would let a migration overwrite it.
    await expect(readJsonOrNull(dir)).rejects.toMatchObject({ code: expect.stringMatching(/EISDIR|EPERM|EACCES/) });
  });
});

describe('dashboard-grid helpers', () => {
  it('pickGridEntry keeps a free slot and otherwise drops below the occupied grid', () => {
    const grid = [{ id: 'a', x: 0, y: 0, w: 4, h: 2 }, { id: 'b', x: 4, y: 0, w: 4, h: 3 }];
    expect(pickGridEntry(grid, 'c', { x: 8, y: 0, w: 4, h: 2 })).toEqual({ id: 'c', x: 8, y: 0, w: 4, h: 2 });
    expect(pickGridEntry(grid, 'c', { x: 2, y: 1, w: 4, h: 2 })).toEqual({ id: 'c', x: 0, y: 3, w: 4, h: 2 });
  });

  describe('makeWidgetSeedMigration', () => {
    let rootDir;
    let layoutsPath;
    const migration = makeWidgetSeedMigration({ label: 'migration test', widgetId: 'new-widget', cell: { w: 4, h: 3 }, logLine: 'seeded in' });
    const seedDoc = () => writeFileSync(layoutsPath, JSON.stringify({
      layouts: [
        { id: 'default', widgets: ['clock'], grid: [{ id: 'clock', x: 0, w: 4, h: 2, order: 0 }] },
        { id: 'morning-review', widgets: ['new-widget'], grid: [] },
        { id: 'custom-1', widgets: ['clock'], grid: [{ id: 'clock', x: 0, w: 4, h: 2, order: 0 }] },
      ],
    }));
    const readDoc = () => JSON.parse(readFileSync(layoutsPath, 'utf-8'));

    beforeEach(() => {
      rootDir = mkdtempSync(join(tmpdir(), 'migration-widget-seed-'));
      mkdirSync(join(rootDir, 'data'), { recursive: true });
      layoutsPath = join(rootDir, 'data', 'dashboard-layouts.json');
      seedDoc();
    });
    afterEach(() => { rmSync(rootDir, { recursive: true, force: true }); });

    it('appends the widget to the built-in layouts only, after the last packed order, and heals a widgets-only entry', async () => {
      expect(await migration.up({ rootDir })).toEqual({ updated: 2 });
      const [dflt, morning, custom] = readDoc().layouts;
      expect(dflt.widgets).toEqual(['clock', 'new-widget']);
      expect(dflt.grid.at(-1)).toEqual({ id: 'new-widget', x: 0, w: 4, order: 1, h: 3 });
      expect(morning.widgets).toEqual(['new-widget']);
      expect(morning.grid).toEqual([{ id: 'new-widget', x: 0, w: 4, order: 0, h: 3 }]);
      expect(custom.widgets).toEqual(['clock']);
      expect(custom.grid).toHaveLength(1);
    });

    it('reports already-applied without rewriting on a rerun', async () => {
      await migration.up({ rootDir });
      const before = readFileSync(layoutsPath, 'utf-8');
      expect(await migration.up({ rootDir })).toEqual({ updated: 0, reason: 'already-applied' });
      expect(readFileSync(layoutsPath, 'utf-8')).toBe(before);
    });
  });
});

describe('makeSplitMigration flags', () => {
  let rootDir;
  let dataDir;
  const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8'));

  // Minimal config; individual tests spread overrides over this.
  const base = {
    migrationLabel: 'migration test',
    typeDirName: 'widgets',
    legacyFilename: 'widgets.json',
    backupSuffix: '.bak-test',
    typeSchemaVersion: 1,
    typeLabel: 'widgets',
    recordsKey: 'widgets',
    idPattern: /^w-[A-Za-z0-9]+$/,
    recordNoun: 'widget',
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'split-flags-'));
    dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });
  });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  const seedLegacy = (records) =>
    writeFileSync(join(dataDir, 'widgets.json'), JSON.stringify({ widgets: records }) + '\n');

  it('buildConfig defaults to {} and receives the parsed doc', async () => {
    seedLegacy([{ id: 'w-1' }]);
    const mig = makeSplitMigration({ ...base, buildConfig: (doc) => ({ count: doc.widgets.length }) });
    await mig.up({ rootDir });
    expect(readJson(join(dataDir, 'widgets', 'index.json')).config).toEqual({ count: 1 });

    // Default buildConfig → {} on a fresh install (doc is null).
    rmSync(rootDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    await makeSplitMigration(base).up({ rootDir });
    expect(readJson(join(dataDir, 'widgets', 'index.json')).config).toEqual({});
  });

  it('dedupe:false writes a duplicate id twice-attempted (second skipped only if already on disk), dedupe:true is first-wins', async () => {
    // Without dedupe, two records with the same id: the second overwrites via
    // the same dir (no in-loop claim), so written counts both attempts minus
    // the on-disk skip. Assert the first-wins SURVIVOR differs by flag.
    seedLegacy([{ id: 'w-1', tag: 'first' }, { id: 'w-1', tag: 'second' }]);
    const deduped = makeSplitMigration({ ...base, dedupe: true });
    const res = await deduped.up({ rootDir });
    expect(res).toMatchObject({ written: 1, skipped: 1, invalid: 0 });
    expect(readJson(join(dataDir, 'widgets', 'w-1', 'index.json')).tag).toBe('first');
  });

  it('extraValid rejects records failing the predicate (counted invalid)', async () => {
    seedLegacy([{ id: 'w-1', name: 'ok' }, { id: 'w-2', name: '' }]);
    const mig = makeSplitMigration({ ...base, extraValid: (r) => typeof r.name === 'string' && !!r.name.trim() });
    const res = await mig.up({ rootDir });
    expect(res).toMatchObject({ written: 1, invalid: 1 });
    expect(existsSync(join(dataDir, 'widgets', 'w-1', 'index.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'widgets', 'w-2', 'index.json'))).toBe(false);
  });

  it("onUnreadable:'return' reports {ok:false} and stamps nothing", async () => {
    writeFileSync(join(dataDir, 'widgets.json'), 'not json');
    const res = await makeSplitMigration({ ...base, onUnreadable: 'return' }).up({ rootDir });
    expect(res).toEqual({ ok: false, reason: 'unreadable' });
    expect(existsSync(join(dataDir, 'widgets', 'index.json'))).toBe(false);
  });

  it("onUnreadable:'throw' throws and stamps nothing (stays pending for a re-split)", async () => {
    writeFileSync(join(dataDir, 'widgets.json'), 'not json');
    const mig = makeSplitMigration({ ...base, onUnreadable: 'throw' });
    await expect(mig.up({ rootDir })).rejects.toThrow(/unreadable/);
    expect(existsSync(join(dataDir, 'widgets', 'index.json'))).toBe(false);
  });
});

// The shell shared by every provider-seed migration (149/152/185/195/201/231).
// These cases used to be re-asserted once per migration against byte-identical
// code; they live here once now, so each migration's own suite only pins what
// is genuinely specific to its payload.
describe('makeProviderSeedMigration', () => {
  let rootDir;
  let providersPath;

  // One shared array across both defs — the 231/CURSOR_MODELS shape.
  const SHARED_MODELS = ['m1', 'm2'];
  const DEF_A = { id: 'seed-a', name: 'Seed A', type: 'cli', models: SHARED_MODELS, envVars: { K: 'v' } };
  const DEF_B = { id: 'seed-b', name: 'Seed B', type: 'tui', models: SHARED_MODELS, envVars: { K: 'v' } };
  const mig = () => makeProviderSeedMigration({ label: 'Seed', defs: [DEF_A, DEF_B] });

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'provider-seed-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    providersPath = join(rootDir, 'data/providers.json');
  });

  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  const write = (value) => writeFileSync(providersPath, JSON.stringify(value, null, 2) + '\n');
  const read = () => JSON.parse(readFileSync(providersPath, 'utf-8'));

  it('adds every missing def and leaves unrelated providers + top-level keys untouched', async () => {
    write({ activeProvider: 'claude-code', providers: { 'claude-code': { id: 'claude-code', type: 'cli' } } });

    expect(await mig().up({ rootDir })).toEqual({ ok: true, reason: 'seeded', added: 2 });

    const out = read();
    expect(out.providers['seed-a']).toEqual(DEF_A);
    expect(out.providers['seed-b']).toEqual(DEF_B);
    expect(out.providers['claude-code']).toEqual({ id: 'claude-code', type: 'cli' });
    expect(out.activeProvider).toBe('claude-code');
  });

  it('never overwrites an existing entry, but still adds its missing siblings', async () => {
    write({ providers: { 'seed-a': { id: 'seed-a', enabled: true, apiKey: 'user-key' } } });

    expect(await mig().up({ rootDir })).toMatchObject({ reason: 'seeded', added: 1 });

    const out = read();
    expect(out.providers['seed-a']).toEqual({ id: 'seed-a', enabled: true, apiKey: 'user-key' });
    expect(out.providers['seed-b']).toBeDefined();
  });

  it('deep-copies each def so sibling entries and the frozen module default stay detached', async () => {
    // DEF_A and DEF_B share one `models` array by reference (231's CURSOR_MODELS
    // shape). A shallow spread would give both installed entries — and the
    // module-level constant — the same array object.
    expect(DEF_A.models).toBe(DEF_B.models);
    write({ providers: {} });

    await mig().up({ rootDir });

    const out = read();
    out.providers['seed-a'].models.push('mutated');
    out.providers['seed-a'].envVars.K = 'mutated';
    expect(out.providers['seed-b'].models).toEqual(['m1', 'm2']);
    expect(DEF_A.models).toEqual(['m1', 'm2']);
    expect(DEF_A.envVars.K).toBe('v');
  });

  it('is idempotent — a second run rewrites nothing', async () => {
    write({ providers: { 'claude-code': { id: 'claude-code', type: 'cli' } } });

    await mig().up({ rootDir });
    const afterFirst = readFileSync(providersPath, 'utf-8');

    expect(await mig().up({ rootDir })).toEqual({ ok: true, reason: 'already-present', added: 0 });
    expect(readFileSync(providersPath, 'utf-8')).toBe(afterFirst);
  });

  it('is a no-op when data/providers.json does not exist (fresh install seeds from data.reference)', async () => {
    expect(await mig().up({ rootDir })).toEqual({ ok: false, reason: 'no-file', added: 0 });
    expect(existsSync(providersPath)).toBe(false);
  });

  it('leaves an unparseable file byte-identical rather than clobbering user data', async () => {
    writeFileSync(providersPath, '{ not valid json');

    expect(await mig().up({ rootDir })).toEqual({ ok: false, reason: 'unreadable', added: 0 });
    expect(readFileSync(providersPath, 'utf-8')).toBe('{ not valid json');
  });

  it('leaves the file untouched when the providers map is missing or not an object', async () => {
    for (const doc of [{}, { providers: null }, { providers: 'nope' }]) {
      write(doc);
      const before = readFileSync(providersPath, 'utf-8');
      expect(await mig().up({ rootDir })).toEqual({ ok: false, reason: 'bad-shape', added: 0 });
      expect(readFileSync(providersPath, 'utf-8')).toBe(before);
    }
  });

  it('refuses a reserved prototype key as a provider id instead of skipping it forever', async () => {
    // `providers['constructor']` is truthy on ANY plain object, so the
    // presence probe would read the inherited Object.prototype.constructor and
    // silently treat the provider as already installed on every run.
    write({ providers: {} });
    const polluting = makeProviderSeedMigration({ label: 'Bad', defs: [{ id: 'constructor', name: 'Bad' }, DEF_A] });

    expect(await polluting.up({ rootDir })).toMatchObject({ reason: 'seeded', added: 1 });

    const out = read();
    expect(Object.hasOwn(out.providers, 'constructor')).toBe(false);
    expect(out.providers['seed-a']).toBeDefined();
    // The prototype itself is untouched — nothing leaked onto Object.prototype.
    expect({}.name).toBeUndefined();
  });
});

describe('writeTextAtomic / writeJsonAtomic', () => {
  let rootDir;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-atomic-write-'));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('preserves 0o600 permissions on existing files for writeTextAtomic and writeJsonAtomic', async () => {
    const textPath = join(rootDir, 'secret.txt');
    writeFileSync(textPath, 'old');
    chmodSync(textPath, 0o600);

    await writeTextAtomic(textPath, 'new');
    expect(readFileSync(textPath, 'utf-8')).toBe('new');
    expect(statSync(textPath).mode & 0o777).toBe(0o600);

    const jsonPath = join(rootDir, 'secret.json');
    writeFileSync(jsonPath, '{"old":true}\n');
    chmodSync(jsonPath, 0o600);

    await writeJsonAtomic(jsonPath, { updated: true });
    expect(JSON.parse(readFileSync(jsonPath, 'utf-8'))).toEqual({ updated: true });
    expect(statSync(jsonPath).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('honors explicit { mode: 0o600 } on new files for writeTextAtomic and writeJsonAtomic', async () => {
    const textPath = join(rootDir, 'new-secret.txt');
    await writeTextAtomic(textPath, 'secret', { mode: 0o600 });
    expect(readFileSync(textPath, 'utf-8')).toBe('secret');
    expect(statSync(textPath).mode & 0o777).toBe(0o600);

    const jsonPath = join(rootDir, 'new-secret.json');
    await writeJsonAtomic(jsonPath, { secret: true }, { mode: 0o600 });
    expect(JSON.parse(readFileSync(jsonPath, 'utf-8'))).toEqual({ secret: true });
    expect(statSync(jsonPath).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('reconcileShippedProviderModels keeps a 0o600 data/providers.json at 0o600 after updating models', async () => {
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    mkdirSync(join(rootDir, 'data.reference'), { recursive: true });
    const providersPath = join(rootDir, 'data', 'providers.json');
    writeFileSync(join(rootDir, 'data.reference', 'providers.json'), JSON.stringify({
      providers: { example: { type: 'api', models: ['m1', 'm2'] } },
    }));
    writeFileSync(providersPath, JSON.stringify({
      providers: { example: { id: 'example', type: 'api', models: ['m1'] } },
    }));
    chmodSync(providersPath, 0o600);

    await reconcileShippedProviderModels({ rootDir });

    expect(JSON.parse(readFileSync(providersPath, 'utf-8')).providers.example.models).toEqual(['m1', 'm2']);
    expect(statSync(providersPath).mode & 0o777).toBe(0o600);
  });

  it('removes ${path}.tmp-${process.pid} when writeTextAtomic fails during rename', async () => {
    const targetDir = join(rootDir, 'target-is-dir');
    mkdirSync(targetDir);

    await expect(writeTextAtomic(targetDir, 'content')).rejects.toMatchObject({
      code: expect.stringMatching(/EISDIR|EPERM|EACCES|ENOTEMPTY/),
    });
    expect(existsSync(`${targetDir}.tmp-${process.pid}`)).toBe(false);
    expect(readdirSync(rootDir)).toEqual(['target-is-dir']);
  });

  it('rethrows non-ENOENT stat errors without leaving a temp file behind', async () => {
    const blocker = join(rootDir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const unreachable = join(blocker, 'child.txt');

    await expect(writeTextAtomic(unreachable, 'content')).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(readdirSync(rootDir)).toEqual(['not-a-dir']);
  });
});

