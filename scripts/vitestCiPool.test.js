import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { cosWorkerBudget } from './lib/cosWorkerBudget.js';
import {
  EXCLUSIVE_CAPTURE_TESTS, EXCLUSIVE_TESTS, GUARD_AGGREGATE_RUNNERS, applyRunnerSelection, exclusiveTestsFor,
  vitestCaptureProjects, vitestCiPool, vitestRunnerSelection,
} from './vitestCiPool.js';

describe('vitestCiPool', () => {
  const original = process.env.CI;
  const originalCi = process.env.PORTOS_CI_MAX_WORKERS;
  const originalPregate = process.env.PORTOS_PREGATE_MAX_WORKERS;
  const restore = (key, value) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  // The Windows CI job exports the override; tests must not inherit it.
  beforeEach(() => {
    delete process.env.PORTOS_CI_MAX_WORKERS;
  });

  afterEach(() => {
    restore('CI', original);
    restore('PORTOS_PREGATE_MAX_WORKERS', originalPregate);
    restore('PORTOS_CI_MAX_WORKERS', originalCi);
  });

  it('lets a CI job lower the cap but never raise it or use a malformed value', () => {
    process.env.CI = 'true';
    process.env.PORTOS_CI_MAX_WORKERS = '2';
    expect(vitestCiPool()).toEqual({ maxWorkers: 2 });
    process.env.PORTOS_CI_MAX_WORKERS = '16';
    expect(vitestCiPool()).toEqual({ maxWorkers: 4 });
    for (const bad of ['0', 'abc', '2.5', '']) {
      process.env.PORTOS_CI_MAX_WORKERS = bad;
      expect(vitestCiPool()).toEqual({ maxWorkers: 4 });
    }
  });

  it('bounds local pregate workers, never above the workspace cap', () => {
    delete process.env.CI;
    process.env.PORTOS_PREGATE_MAX_WORKERS = '3';
    expect(vitestCiPool()).toEqual({ maxWorkers: 3 });
    expect(vitestCiPool({ maxWorkers: 2 })).toEqual({ maxWorkers: 2 });
    process.env.PORTOS_PREGATE_MAX_WORKERS = '16';
    expect(vitestCiPool()).toEqual({ maxWorkers: 4 });
  });

  it('ignores a malformed pregate budget and lets CI win', () => {
    delete process.env.CI;
    for (const bad of ['0', '-1', 'abc', '2.5', '']) {
      process.env.PORTOS_PREGATE_MAX_WORKERS = bad;
      expect(vitestCiPool()).toEqual({ maxWorkers: Math.min(4, cosWorkerBudget()) });
    }
    process.env.CI = 'true';
    process.env.PORTOS_PREGATE_MAX_WORKERS = '1';
    expect(vitestCiPool()).toEqual({ maxWorkers: 4 });
  });

  it('bounds local runs by the CoS-derived budget when no handoff is set', () => {
    delete process.env.CI;
    delete process.env.PORTOS_PREGATE_MAX_WORKERS;
    expect(vitestCiPool()).toEqual({ maxWorkers: Math.min(4, cosWorkerBudget()) });
  });

  it('matches the four CPUs on public GitHub-hosted runners', () => {
    process.env.CI = 'true';
    expect(vitestCiPool()).toEqual({ maxWorkers: 4 });
  });

  it('treats CI=1 as CI', () => {
    process.env.CI = '1';
    expect(vitestCiPool()).toEqual({ maxWorkers: 4 });
  });

  it('allows a workspace to retain a lower evidence-based cap', () => {
    process.env.CI = 'true';
    expect(vitestCiPool({ maxWorkers: 2 })).toEqual({ maxWorkers: 2 });
  });
});

// Real workers catch inheritance/array-merging mistakes that can duplicate or
// drop suites, or defeat exclusion, despite correct-looking config objects.
it.concurrent.each([1, 2])('runs parallel units before exclusive, nonduplicated captures and cutover proofs with %i worker(s)', async maxWorkers => {
  const scratch = mkdtempSync(join(tmpdir(), 'portos-capture-schedule-'));
  const fixture = join(scratch, 'fixture');
  const server = fileURLToPath(new URL('../server/', import.meta.url));
  try {
    mkdirSync(fixture);
    symlinkSync(join(server, 'node_modules'), join(fixture, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const put = (name, source) => {
      const path = join(fixture, name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, source);
    };
    put('vitest.setup.js', "if (process.env.NODE_ENV !== 'test') throw Error('unsafe worker env');");
    put('test/runTempRoot.js', `export { setup } from ${JSON.stringify(new URL('../server/test/runTempRoot.js', import.meta.url).href)};`);
    const common = `
      import { test, expect } from 'vitest';
      import { appendFileSync, existsSync, openSync, closeSync, unlinkSync, writeFileSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      const root = ${JSON.stringify(fixture)};
      const marker = name => root + '/' + name;
      const record = name => appendFileSync(marker('events'), name + '\\n');
      async function waitFor(name) {
        const until = Date.now() + 5000;
        while (!existsSync(marker(name))) {
          if (Date.now() > until) throw Error('parallel unit handshake failed');
          await delay(10);
        }
      }
    `;
    for (const name of ['unit-a', 'unit-b']) {
      put(`${name}.test.js`, `${common}test('${name}', async () => {
        expect(existsSync(marker('capture-lock'))).toBe(false);
        writeFileSync(marker('${name}-started'), '');
        await delay(10);
        writeFileSync(marker('${name}-done'), '');
        record('${name}');
      });`);
    }
    for (const [name, path] of [
      ['film-look', 'lib/film/filmLook.browser.test.js'],
      ['animatic', 'services/musicVideo/animaticCapture.browser.test.js'],
      ['greybox', 'routes/catalogGreyboxViewer.browser.test.js'],
      ['poster', 'services/codeAnimation/poster.realBrowser.test.js'],
      ['html', 'services/htmlComposition/index.test.js'],
      ['music', 'services/musicVideo/composition/documentRender.browser.test.js'],
      ['music-generation', 'services/musicVideo/composition/documentRenderGeneration.browser.test.js'],
      ['cutover', 'services/databaseMaintenanceCutover.test.js'],
      ['ownership-recheck', 'routes/cosAgentRoutes.ownershipResponse.test.js'],
      ['assembly', 'services/creativeDirector/videoAssembly.test.js'],
      ['workspace-caches', '../scripts/workspaceCaches.test.js'],
      ['shared-git-recovery', 'services/git.sharedRecovery.test.js'],
    ]) {
      put(path, `${common}test('${name}', async ({ task }) => {
        expect(task.file.projectName).toBe('capture');
        expect(existsSync(marker('unit-a-done')) && existsSync(marker('unit-b-done'))).toBe(true);
        const lock = openSync(marker('capture-lock'), 'wx');
        try {
          record('${name}');
          await delay(20);
        } finally { closeSync(lock); unlinkSync(marker('capture-lock')); }
      });`);
    }
    put('services/voice/profiles.db.test.js', "throw Error('DB suite must stay excluded');");
    const env = { ...process.env, NODE_ENV: 'development', TMPDIR: scratch, TMP: scratch, TEMP: scratch };
    delete env.PORTOS_TEST_TEMP_ROOT;
    delete env.VITEST_FAST;
    delete env.PORTOS_CI_BROWSER_OWNER;
    // Hosted Linux shortens the one-at-a-time list; prove the full one on every host.
    delete env.CI;
    const config = join(scratch, 'vitest.config.js');
    const baseConfig = fileURLToPath(new URL('../server/vitest.config.js', import.meta.url));
    writeFileSync(config, `import config from ${JSON.stringify(baseConfig)};
config.test.projects = config.test.projects.map(project => ({
  ...project,
  test: { ...project.test, maxWorkers: project.test.name === 'parallel' ? Math.max(1, ${maxWorkers} - 1) : 1 },
}));
export default config;
`);
    const { stdout, stderr } = await execFileAsync(process.execPath, [join(server, 'node_modules/vitest/vitest.mjs'), 'run', '--configLoader', 'native',
      '--config', config, '--root', fixture, '--maxWorkers', String(maxWorkers),
    ], { cwd: server, env, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
    expect(stripVTControlCharacters(stdout), `${stdout}\n${stderr}`).toMatch(/Isolate\s+14 workers spawned/);
    const events = readFileSync(join(fixture, 'events'), 'utf8').trim().split('\n');
    expect(events.slice(0, 2).sort()).toEqual(['unit-a', 'unit-b']);
    expect(events.slice(2).sort()).toEqual(['animatic', 'assembly', 'cutover', 'film-look', 'greybox', 'html', 'music', 'music-generation', 'ownership-recheck', 'poster', 'shared-git-recovery', 'workspace-caches']);
    expect(events).toHaveLength(14);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 35000);

describe('vitestRunnerSelection', () => {
  let dir;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  it('keeps the config globs without a selection and applies a file selection on top of them', () => {
    expect(vitestRunnerSelection({})).toEqual({ include: null, exclude: [] });
    dir = mkdtempSync(join(tmpdir(), 'portos-selection-'));
    const path = join(dir, 'selection.json');
    writeFileSync(path, JSON.stringify({ include: ['lib/a.test.js', '../scripts/b.test.js'], exclude: ['lib/c.test.js'] }));
    const selection = vitestRunnerSelection({ PORTOS_CI_TEST_SELECTION: path });
    expect(applyRunnerSelection({ include: ['**/*.test.js'], exclude: ['**/node_modules/**'] }, selection))
      .toEqual({ include: ['lib/a.test.js', '../scripts/b.test.js'], exclude: ['**/node_modules/**', 'lib/c.test.js'] });
    // An exclude-only selection (a memo-trimmed full run) keeps the globs; an absent exclude stays absent.
    writeFileSync(path, JSON.stringify({ include: null, exclude: ['lib/c.test.js'] }));
    expect(applyRunnerSelection({ include: ['**/*.test.js'] }, vitestRunnerSelection({ PORTOS_CI_TEST_SELECTION: path })))
      .toEqual({ include: ['**/*.test.js'], exclude: ['lib/c.test.js'] });
    expect(applyRunnerSelection({ include: ['x'] }, { include: null, exclude: [] })).toEqual({ include: ['x'] });
    // The capture project narrows to the selection too, instead of running every exclusive suite.
    const [parallel, capture] = vitestCaptureProjects({ include: ['lib/a.test.js', EXCLUSIVE_CAPTURE_TESTS[0]], exclude: [] },
      { selection: { include: ['lib/a.test.js', EXCLUSIVE_CAPTURE_TESTS[0]], exclude: [] } });
    expect(capture.test.include).toEqual([EXCLUSIVE_CAPTURE_TESTS[0]]);
    expect(parallel.test.exclude).toContain(EXCLUSIVE_CAPTURE_TESTS[0]);
    expect(vitestCaptureProjects({ include: ['**/*.test.js'], exclude: [] })[1].test.include.length).toBeGreaterThan(1);
    // Client-owned process fixtures use the same ordering without importing
    // the server's exclusive file list or widening a scoped/memo selection.
    for (const selection of [{ include: null, exclude: [] }, { include: ['src/unit.test.js'], exclude: [] }]) {
      const projects = vitestCaptureProjects({ include: ['src/**/*.test.js'], exclude: selection.exclude }, {
        selection, exclusiveTests: ['src/test/workspaceCaches.test.js'],
      });
      expect(projects[0].test.exclude).toEqual(['src/test/workspaceCaches.test.js']);
      expect(projects[1].test.include).toEqual(selection.include === null ? ['src/test/workspaceCaches.test.js'] : []);
      expect(projects[1].test.fileParallelism).toBe(false);
    }
  });

  it.each([
    ['macOS', { CI: 'true' }, 'darwin'],
    ['Windows', { CI: 'true' }, 'win32'],
    ['a local Linux run', {}, 'linux'],
    ['the guard budget pass', { CI: 'true', PORTOS_GUARD_LOAD_LOG: 'guard-loads.jsonl' }, 'linux'],
  ])('keeps the whole one-at-a-time list on %s, including in focused runs', (_host, env, platform) => {
    const exclusiveTests = exclusiveTestsFor(env, platform);
    expect(exclusiveTests).toEqual(EXCLUSIVE_TESTS);
    for (const include of [null, ['lib/a.test.js', ...GUARD_AGGREGATE_RUNNERS]]) {
      const [parallel, capture] = vitestCaptureProjects({ include: include ?? ['**/*.test.js'], exclude: [] },
        { selection: { include, exclude: [] }, exclusiveTests });
      expect(parallel.test.exclude).toEqual(expect.arrayContaining([...GUARD_AGGREGATE_RUNNERS]));
      expect(capture.test.include).toEqual(include === null ? EXCLUSIVE_TESTS : GUARD_AGGREGATE_RUNNERS);
      expect(capture.test.fileParallelism).toBe(false);
    }
  });

  it('runs the guard runners and scripts suites beside other tests on hosted Linux', () => {
    const exclusiveTests = exclusiveTestsFor({ CI: 'true' }, 'linux');
    const exempt = '../scripts/run-ci-tests.ctcAndTimings.test.js';
    const shared = [...GUARD_AGGREGATE_RUNNERS, ...EXCLUSIVE_TESTS.filter(file => file.startsWith('../scripts/') && file !== exempt)];
    expect(exclusiveTests).toContain(exempt);
    expect(shared.length).toBeGreaterThan(GUARD_AGGREGATE_RUNNERS.length);
    // Only those move: captures, ffmpeg and process-deadline suites stay.
    expect(exclusiveTests).toEqual(EXCLUSIVE_TESTS.filter(file => !shared.includes(file)));
    // A full plan has no selection; related and light plans name their files.
    for (const include of [null, [...shared, EXCLUSIVE_CAPTURE_TESTS[0]]]) {
      const [parallel, capture] = vitestCaptureProjects({ include: include ?? ['**/*.test.js'], exclude: [] },
        { selection: { include, exclude: [] }, exclusiveTests });
      expect(parallel.test.include).toEqual(include ?? ['**/*.test.js']);
      expect(parallel.test.exclude.filter(file => shared.includes(file))).toEqual([]);
      expect(capture.test.include).toEqual(include === null ? exclusiveTests : [EXCLUSIVE_CAPTURE_TESTS[0]]);
    }
  });

  it('picks the list for the current host by default', () => {
    expect(vitestCaptureProjects({ include: [], exclude: [] })[1].test.include).toEqual(exclusiveTestsFor());
  });

  it('refuses a selection it cannot read rather than widening to the whole suite', () => {
    dir = mkdtempSync(join(tmpdir(), 'portos-selection-'));
    const path = join(dir, 'selection.json');
    writeFileSync(path, '{ not json');
    expect(() => vitestRunnerSelection({ PORTOS_CI_TEST_SELECTION: path })).toThrow();
    writeFileSync(path, JSON.stringify({ include: ['ok', 42] }));
    expect(() => vitestRunnerSelection({ PORTOS_CI_TEST_SELECTION: path })).toThrow(/include/);
    expect(() => vitestRunnerSelection({ PORTOS_CI_TEST_SELECTION: join(dir, 'missing.json') })).toThrow();
  });
});
