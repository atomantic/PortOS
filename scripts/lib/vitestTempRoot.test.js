// test-memo: git-fixture — git only ever runs in repositories this suite creates under the temp directory (docs/internal/TEST_MEMO.md#git-fixtures).
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VITEST = fileURLToPath(new URL('../../server/node_modules/vitest/vitest.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'inherited-git-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('bootstrapVitestTempRoot', () => {
  it('keeps a suite\'s `git init` out of the repository an inherited GIT_DIR names', () => {
    const primary = join(scratch, 'primary');
    const suite = join(scratch, 'suite');
    for (const dir of [primary, suite]) mkdirSync(dir);
    const git = (...args) => execFileSync('git', args, { cwd: primary, stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.name=Test User', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'initial');
    git('worktree', 'add', '-q', '../linked');
    const configFile = join(primary, '.git', 'config');
    const before = readFileSync(configFile, 'utf8');

    writeFileSync(join(suite, 'vitest.config.mjs'), `
      import { bootstrapVitestTempRoot } from ${JSON.stringify(new URL('./vitestTempRoot.js', import.meta.url).href)};
      bootstrapVitestTempRoot();
      export default { test: { globals: true, include: ['*.test.mjs'] } };
    `);
    writeFileSync(join(suite, 'fixture.test.mjs'), `
      import { execFileSync } from 'node:child_process';
      import { existsSync } from 'node:fs';
      import { join } from 'node:path';
      test('creates its own repository', () => {
        execFileSync('git', ['init', '-q', 'repo'], { cwd: ${JSON.stringify(suite)} });
        expect(existsSync(join(${JSON.stringify(suite)}, 'repo', '.git'))).toBe(true);
      });
    `);
    const run = spawnSync(process.execPath, [VITEST, 'run', '--configLoader', 'native', '--root', suite], {
      cwd: suite, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, GIT_DIR: join(primary, '.git', 'worktrees', 'linked') },
    });
    expect(readFileSync(configFile, 'utf8')).toBe(before);
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  }, 25000);
});
