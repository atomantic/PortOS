import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  BIOME_BIN,
  LINT_MODES,
  SERVER_LINT_ARGS,
  SHARED_LINT_ARGS,
  UI_COPY_CHECK,
  UI_COPY_GLOSSARY,
  UI_COPY_TRIGGER_FILES,
  buildLintArgs,
  buildServerLintArgs,
  buildSharedLintArgs,
  selectClientFiles,
  selectServerFiles,
  selectSharedFiles,
  touchesClientLintConfig,
  touchesLintConfig,
  triggersFullUiCopyCheck,
} from './run-ci-lint.js';

// Full-tree runs also execute the runtime lint fixture from the copied repo root.
// The copies stand in for the real repo, so each provides a passing one.
// Drops the node --test reporter lines from the fixture run; their timings vary per run.
function stdoutLines(stdout) {
  return stdout.trim().split(/\r?\n/).filter(line => !/^(?:✔|ℹ) /u.test(line));
}

function writePassingRuntimeFixture(dir) {
  mkdirSync(join(dir, 'scripts', 'fixtures', 'biome'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'fixtures', 'biome', 'runtime-lint.mjs'), '');
}

function copyLintRunnerFiles(dir) {
  for (const file of ['run-ci-lint.js', 'check-ui-copy.js', 'lib/directInvocation.js', 'lib/serverLintSurface.js']) {
    cpSync(join(import.meta.dirname, file), join(dir, 'scripts', file));
  }
  cpSync(
    join(import.meta.dirname, '..', 'server', 'lib', 'ui', 'copyGlossary.js'),
    join(dir, 'server', 'lib', 'ui', 'copyGlossary.js'),
  );
}

describe('CI lint runner', () => {
  it('runs the workspaces concurrently and reports each result in order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'biome-runner-'));
    try {
      copyLintRunnerFiles(dir);

      const fakeBiome = join(dir, 'client', 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
      mkdirSync(dirname(fakeBiome), { recursive: true });
      writePassingRuntimeFixture(dir);
      writeFileSync(fakeBiome, `
        const { readdirSync, writeFileSync } = require('node:fs');
        const { basename, join } = require('node:path');
        const { setTimeout: sleep } = require('node:timers/promises');

        async function main() {
          const workspace = basename(process.cwd());
          const scope = ['client', 'server'].includes(workspace) ? workspace : 'shared';
          const root = process.env.LINT_FIXTURE_ROOT;
          console.log(scope + ' started');
          writeFileSync(join(root, scope + '.ready'), '');
          // No workspace can finish until all three have started.
          const deadline = Date.now() + 5500;
          while (readdirSync(root).filter(name => name.endsWith('.ready')).length < 3) {
            if (Date.now() >= deadline) throw new Error('Lint workspaces did not start together.');
            await sleep(10);
          }
          console.log(scope + ' finished');
          if (scope === 'server') {
            console.error('server lint failure');
            process.exitCode = 7;
          }
        }

        main();
      `);

      const result = spawnSync(process.execPath, [join(dir, 'scripts', 'run-ci-lint.js')], {
        cwd: dir,
        env: { ...process.env, CI_LINT_MODE: 'full', CI_LINT_FILES: '[]', LINT_FIXTURE_ROOT: dir },
        encoding: 'utf8',
        timeout: 7_000,
      });

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(7);
      expect(result.stderr.trim()).toBe('server lint failure');
      expect(stdoutLines(result.stdout)).toEqual([
        'Running client lint in full mode.',
        'client started',
        'client finished',
        'Running server lint (whole tree).',
        'server started',
        'server finished',
        'Running scripts, lib, autofixer, and browser lint.',
        'shared started',
        'shared finished',
        'Running runtime lint fixtures.',
        'Running UI copy check.',
        '✅ UI copy check passed (0 JS/JSX file(s) checked).',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 8_000);

  it('runs the runtime lint fixture only when its file or the full server tree is selected', () => {
    const dir = mkdtempSync(join(tmpdir(), 'biome-fixture-'));
    try {
      copyLintRunnerFiles(dir);
      const fakeBiome = join(dir, 'client', 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
      mkdirSync(dirname(fakeBiome), { recursive: true });
      writeFileSync(fakeBiome, 'process.exitCode = 0;\n');
      const marker = join(dir, 'fixture.ran');
      mkdirSync(join(dir, 'scripts', 'fixtures', 'biome'), { recursive: true });
      writeFileSync(join(dir, 'scripts', 'fixtures', 'biome', 'runtime-lint.mjs'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`);
      const run = (files) => {
        rmSync(marker, { force: true });
        const result = spawnSync(process.execPath, [join(dir, 'scripts', 'run-ci-lint.js')], {
          cwd: dir,
          env: { ...process.env, CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify(files) },
          encoding: 'utf8',
          timeout: 20_000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        return existsSync(marker);
      };

      expect(run(['client/src/pages/Dashboard.jsx'])).toBe(false);
      expect(run(['scripts/fixtures/biome/runtime-lint.mjs'])).toBe(true);
      expect(run(['biome.rules.jsonc'])).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('lints the whole client workspace in full mode', () => {
    expect(buildLintArgs({ mode: 'full' })).toEqual(['lint', '--error-on-warnings', '.']);
  });

  it('lints only the changed files in files mode, tolerating unmatched paths, unless client lint config changed', () => {
    expect(buildLintArgs({
      mode: 'files',
      clientFiles: ['src/pages/Dashboard.jsx', 'src/lib/uuid.js'],
    })).toEqual([
      'lint',
      '--error-on-warnings',
      '--no-errors-on-unmatched',
      'src/pages/Dashboard.jsx',
      'src/lib/uuid.js',
    ]);
    expect(buildLintArgs({
      mode: 'files',
      clientFiles: ['src/pages/Dashboard.jsx'],
      configChanged: true,
    })).toEqual(['lint', '--error-on-warnings', '.']);
  });

  it('keeps client/src, client/public, client/test JavaScript and owned root client/*.js, stripping the workspace prefix', () => {
    expect(selectClientFiles([
      'client/src/pages/Dashboard.jsx',
      'client/src/lib/uuid.js',
      'client/src/components/Deep/Nested.JSX',
      'client/public/sw.js',
      'client/public/voice-rig/head-audio/headworklet.mjs',
      'client/test/fixtures/realtimeServer.js',
      'client/test/helpers/Harness.jsx',
      'server/services/backup.js',
      'client/vite.config.js',
      'client/vite.reactRefreshRuntime.js',
      'client/src/styles.css',
      'client/src/types.ts',
      'docs/DEPS.md',
    ])).toEqual([
      'src/pages/Dashboard.jsx',
      'src/lib/uuid.js',
      'src/components/Deep/Nested.JSX',
      'public/sw.js',
      'public/voice-rig/head-audio/headworklet.mjs',
      'test/fixtures/realtimeServer.js',
      'test/helpers/Harness.jsx',
      'vite.config.js',
    ]);
  });

  it('supports exactly the two documented modes', () => {
    expect(LINT_MODES).toEqual(['files', 'full']);
  });

  // Regression guard for the ESLint -> Biome migration: the runner must not go
  // looking for the removed eslint bin, and must not pass eslint-only flags
  // (`--ext` is not a Biome flag and makes it exit non-zero).
  it('invokes biome, not eslint', () => {
    expect(BIOME_BIN).toContain('@biomejs');
    expect(BIOME_BIN).not.toContain('eslint');
    for (const mode of LINT_MODES) {
      const args = buildLintArgs({ mode, clientFiles: ['src/a.js'] });
      expect(args).not.toContain('--ext');
      expect(args[0]).toBe('lint');
    }
  });

  // The server has no other static check: a removed declaration (the `d is not
  // defined` storyboard crash) only fails when a test happens to run that line.
  // scripts/, lib/ and autofixer/ share that rule set (#14509). lib/slashdo is
  // a submodule and stays out, as do dependency trees.
  it('lints the server and shared rule-set trees with warnings promoted to errors', () => {
    expect(SERVER_LINT_ARGS).toContain('--error-on-warnings');
    expect(SHARED_LINT_ARGS).toContain('--error-on-warnings');
  });

  it('splits server sources, shared root sources, and lint config changes', () => {
    const mixed = [
      'server/services/a.js',
      'server/lib/b.mjs',
      'server/scripts/c.cjs',
      'server/node_modules/x/index.js',
      'server/README.md',
      'server/biome.jsonc',
      'scripts/ci-test-plan.js',
      'scripts/node_modules/pkg/index.js',
      'lib/portosAuthCore.js',
      'lib/slashdo/lib/example.js',
      'autofixer/runner.cjs',
      'autofixer/node_modules/pkg/index.js',
      'browser/server.js',
      'ecosystem.config.cjs',
      'biome.rules.jsonc',
      'client/src/App.jsx',
      'client/biome.jsonc',
    ];
    expect(selectServerFiles(mixed)).toEqual(['services/a.js', 'lib/b.mjs', 'scripts/c.cjs']);
    expect(selectSharedFiles(mixed)).toEqual([
      'scripts/ci-test-plan.js',
      'lib/portosAuthCore.js',
      'autofixer/runner.cjs',
      'browser/server.js',
      'ecosystem.config.cjs',
    ]);
    for (const cfg of [
      'biome.jsonc',
      'biome.rules.jsonc',
      'server/biome.jsonc',
      'lint-no-raw-pm2-jlist.grit',
      'server/lint-glab-list-flags.grit',
    ]) {
      expect(touchesLintConfig([cfg]), cfg).toBe(true);
    }
    for (const cfg of [
      'client/biome.jsonc',
      'client/lint-no-random-uuid.grit',
      'biome.rules.jsonc',
      'lint-no-file-url-to-path-import-meta.grit',
    ]) {
      expect(touchesClientLintConfig([cfg]), cfg).toBe(true);
    }
    expect(touchesClientLintConfig(['client/src/App.jsx', 'server/biome.jsonc', 'server/lint-pg-json.grit', 'biome.jsonc', 'ruff.toml'])).toBe(false);
    expect(touchesLintConfig(['server/services/a.js', 'scripts/a.js', 'client/biome.jsonc', 'client/lint-no-random-uuid.grit'])).toBe(false);

    expect(buildServerLintArgs({ mode: 'files', serverFiles: ['services/a.js'] })).toEqual([
      'lint', '--error-on-warnings', '--max-diagnostics=20', '--no-errors-on-unmatched', 'services/a.js',
    ]);
    expect(buildServerLintArgs({ mode: 'files', serverFiles: ['services/a.js'], configChanged: true })).toEqual(SERVER_LINT_ARGS);
    expect(buildServerLintArgs({ mode: 'full' })).toEqual(SERVER_LINT_ARGS);

    expect(buildSharedLintArgs({ mode: 'files', sharedFiles: ['scripts/a.js'] })).toEqual([
      'lint', '--error-on-warnings', '--max-diagnostics=20', '--no-errors-on-unmatched', 'scripts/a.js',
    ]);
    expect(buildSharedLintArgs({ mode: 'files', sharedFiles: ['scripts/a.js'], configChanged: true })).toEqual(SHARED_LINT_ARGS);
    expect(buildSharedLintArgs({ mode: 'full' })).toEqual(SHARED_LINT_ARGS);
  });

  it('scopes server and shared workspaces independently in files mode unless lint config changed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'biome-scoped-'));
    try {
      copyLintRunnerFiles(dir);
      const fakeBiome = join(dir, 'client', 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
      mkdirSync(dirname(fakeBiome), { recursive: true });
      writePassingRuntimeFixture(dir);
      writeFileSync(fakeBiome, `
        const { basename } = require('node:path');
        const ws = basename(process.cwd());
        const scope = ['client', 'server'].includes(ws) ? ws : 'shared';
        console.log(scope + ':' + JSON.stringify(process.argv.slice(2)));
      `);

      const run = (files) => spawnSync(process.execPath, [join(dir, 'scripts', 'run-ci-lint.js')], {
        cwd: dir,
        env: { ...process.env, CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify(files) },
        encoding: 'utf8',
        timeout: 7_000,
      });

      const serverOnly = run(['server/services/a.js']);
      expect(serverOnly.status, serverOnly.stderr).toBe(0);
      expect(serverOnly.stdout.trim().split(/\r?\n/)).toEqual([
        'Running server lint in files mode (1 file(s)).',
        'server:["lint","--error-on-warnings","--max-diagnostics=20","--no-errors-on-unmatched","services/a.js"]',
      ]);

      const sharedOnly = run(['scripts/ci-test-plan.js', 'ecosystem.config.cjs']);
      expect(sharedOnly.status, sharedOnly.stderr).toBe(0);
      expect(sharedOnly.stdout.trim().split(/\r?\n/)).toEqual([
        'Running shared lint in files mode (2 file(s)).',
        'shared:["lint","--error-on-warnings","--max-diagnostics=20","--no-errors-on-unmatched","scripts/ci-test-plan.js","ecosystem.config.cjs"]',
      ]);

      const configEdit = run(['server/biome.jsonc']);
      expect(configEdit.status, configEdit.stderr).toBe(0);
      expect(stdoutLines(configEdit.stdout)).toEqual([
        'Running server lint (whole tree).',
        `server:${JSON.stringify(SERVER_LINT_ARGS)}`,
        'Running scripts, lib, autofixer, and browser lint.',
        `shared:${JSON.stringify(SHARED_LINT_ARGS)}`,
        'Running runtime lint fixtures.',
      ]);

      for (const clientCfg of ['client/biome.jsonc', 'client/lint-no-random-uuid.grit']) {
        const clientConfigEdit = run([clientCfg]);
        expect(clientConfigEdit.status, clientConfigEdit.stderr).toBe(0);
        expect(stdoutLines(clientConfigEdit.stdout), clientCfg).toEqual([
          'Running client lint (whole tree).',
          'client:["lint","--error-on-warnings","."]',
        ]);
      }

      for (const sharedCfg of ['biome.rules.jsonc', 'lint-no-file-url-to-path-import-meta.grit']) {
        const sharedConfigEdit = run([sharedCfg]);
        expect(sharedConfigEdit.status, sharedConfigEdit.stderr).toBe(0);
        expect(stdoutLines(sharedConfigEdit.stdout), sharedCfg).toEqual([
          'Running client lint (whole tree).',
          'client:["lint","--error-on-warnings","."]',
          'Running server lint (whole tree).',
          `server:${JSON.stringify(SERVER_LINT_ARGS)}`,
          'Running scripts, lib, autofixer, and browser lint.',
          `shared:${JSON.stringify(SHARED_LINT_ARGS)}`,
          'Running runtime lint fixtures.',
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers full UI copy checks when the checker or copyGlossary.js changes', () => {
    expect(UI_COPY_TRIGGER_FILES).toEqual([UI_COPY_CHECK, UI_COPY_GLOSSARY]);
    expect(triggersFullUiCopyCheck(['scripts/check-ui-copy.js'])).toBe(true);
    expect(triggersFullUiCopyCheck(['server/lib/ui/copyGlossary.js'])).toBe(true);
    expect(triggersFullUiCopyCheck(['server/lib/ui/copyGlossary.js', 'client/src/components/GoodCopy.jsx'])).toBe(true);
    expect(triggersFullUiCopyCheck(['server/services/a.js', 'client/src/components/App.jsx'])).toBe(false);
  });

  it('fails client lint when banned internal terms are added to standard JSX text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'biome-uicopy-'));
    try {
      copyLintRunnerFiles(dir);
      const fakeBiome = join(dir, 'client', 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
      mkdirSync(dirname(fakeBiome), { recursive: true });
      writeFileSync(fakeBiome, 'process.exitCode = 0;\n');
      mkdirSync(join(dir, 'client', 'src', 'components'), { recursive: true });
      writeFileSync(
        join(dir, 'client', 'src', 'components', 'BadCopy.jsx'),
        'export default function BadCopy() { return <p>Check CoS tasks</p>; }\n',
      );
      writeFileSync(
        join(dir, 'client', 'src', 'components', 'GoodCopy.jsx'),
        'export default function GoodCopy() { return <p>Check Chief of Staff tasks</p>; }\n',
      );

      const run = (files) => spawnSync(process.execPath, [join(dir, 'scripts', 'run-ci-lint.js')], {
        cwd: dir,
        env: { ...process.env, CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify(files) },
        encoding: 'utf8',
        timeout: 7_000,
      });

      const badCopyEdit = run(['client/src/components/BadCopy.jsx']);
      expect(badCopyEdit.status).toBe(1);
      expect(badCopyEdit.stderr).toContain('BadCopy.jsx:1 [CoS]');

      const glossaryEdit = run(['server/lib/ui/copyGlossary.js']);
      expect(glossaryEdit.status).toBe(1);
      expect(glossaryEdit.stdout).toContain('Running server lint in files mode (1 file(s)).');
      expect(glossaryEdit.stdout).toContain('Running UI copy check.');
      expect(glossaryEdit.stderr).toContain('BadCopy.jsx:1 [CoS]');

      const glossaryWithCleanJsx = run(['server/lib/ui/copyGlossary.js', 'client/src/components/GoodCopy.jsx']);
      expect(glossaryWithCleanJsx.status).toBe(1);
      expect(glossaryWithCleanJsx.stdout).toContain('Running UI copy check.');
      expect(glossaryWithCleanJsx.stderr).toContain('BadCopy.jsx:1 [CoS]');

      const checkerEdit = run(['scripts/check-ui-copy.js']);
      expect(checkerEdit.status).toBe(1);
      expect(checkerEdit.stdout).toContain('Running UI copy check.');
      expect(checkerEdit.stderr).toContain('BadCopy.jsx:1 [CoS]');

      const unrelatedServerEdit = run(['server/services/a.js']);
      expect(unrelatedServerEdit.status, unrelatedServerEdit.stderr).toBe(0);
      expect(unrelatedServerEdit.stdout).toContain('Running server lint in files mode (1 file(s)).');
      expect(unrelatedServerEdit.stdout).not.toContain('Running UI copy check.');

      mkdirSync(join(dir, 'client', 'src', 'hooks'), { recursive: true });
      mkdirSync(join(dir, 'client', 'src', 'test'), { recursive: true });
      writeFileSync(
        join(dir, 'client', 'src', 'hooks', 'useBadCopy.js'),
        "export const ERROR_TEXT = 'PM2 status unavailable';\n",
      );
      writeFileSync(
        join(dir, 'client', 'src', 'test', 'helper.js'),
        "export const FIXTURE = 'CoS test helper';\n",
      );

      const badJsEdit = run(['client/src/hooks/useBadCopy.js']);
      expect(badJsEdit.status).toBe(1);
      expect(badJsEdit.stdout).toContain('Running UI copy check.');
      expect(badJsEdit.stderr).toContain('useBadCopy.js:1 [PM2]');

      const testHelperEdit = run(['client/src/test/helper.js']);
      expect(testHelperEdit.status, testHelperEdit.stderr).toBe(0);
      expect(testHelperEdit.stdout).not.toContain('Running UI copy check.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
