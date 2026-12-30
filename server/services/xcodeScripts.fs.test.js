import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, onTestFinished } from 'vitest';
import { checkScripts } from './xcodeScripts.js';

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'portos-xcode-scripts-fs-'));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe('xcodeScripts.checkScripts real-filesystem semantics', () => {
  it('treats a dangling deploy.sh symlink as missing and a valid symlink as present', async () => {
    const dir = makeTempRepo();
    const linkPath = join(dir, 'deploy.sh');
    symlinkSync(join(dir, 'nonexistent-target.sh'), linkPath);

    expect(existsSync(linkPath)).toBe(false);
    const danglingResult = await checkScripts({ type: 'xcode', repoPath: dir });
    expect(danglingResult.present.map(s => s.name)).not.toContain('deploy.sh');
    expect(danglingResult.missing.map(s => s.name)).toContain('deploy.sh');

    const targetPath = join(dir, 'nonexistent-target.sh');
    writeFileSync(targetPath, '#!/bin/bash\n');
    expect(existsSync(linkPath)).toBe(true);
    const resolvedResult = await checkScripts({ type: 'xcode', repoPath: dir });
    expect(resolvedResult.present).toContainEqual({
      name: 'deploy.sh',
      description: 'TestFlight deployment',
      path: 'deploy.sh',
    });
  });

  it('matches host filesystem case-sensitivity semantics for mixed-case script paths', async () => {
    const dir = makeTempRepo();
    writeFileSync(join(dir, 'Deploy.sh'), '#!/bin/bash\n');
    mkdirSync(join(dir, 'Scripts'));
    writeFileSync(join(dir, 'Scripts', 'Screenshots.sh'), '#!/bin/bash\n');

    const deployResolves = existsSync(join(dir, 'deploy.sh'));
    const nestedResolves = existsSync(join(dir, 'scripts', 'screenshots.sh'));

    const result = await checkScripts({ type: 'xcode', repoPath: dir });
    expect(result.present.some(s => s.name === 'deploy.sh')).toBe(deployResolves);
    expect(
      result.present.some(s => s.name === 'take_screenshots.sh' && s.path === 'scripts/screenshots.sh')
    ).toBe(nestedResolves);
  });

  it('resolves scripts inside unreadable-but-searchable directories on POSIX', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;

    const dir = makeTempRepo();
    const scriptsDir = join(dir, 'scripts');
    mkdirSync(scriptsDir);
    writeFileSync(join(dir, 'deploy.sh'), '#!/bin/bash\n');
    writeFileSync(join(scriptsDir, 'screenshots.sh'), '#!/bin/bash\n');

    chmodSync(scriptsDir, 0o111);
    chmodSync(dir, 0o111);
    onTestFinished(() => {
      chmodSync(dir, 0o755);
      chmodSync(scriptsDir, 0o755);
    });

    expect(existsSync(join(dir, 'deploy.sh'))).toBe(true);
    expect(existsSync(join(scriptsDir, 'screenshots.sh'))).toBe(true);

    const result = await checkScripts({ type: 'xcode', repoPath: dir });
    expect(result.present).toEqual([
      { name: 'deploy.sh', description: 'TestFlight deployment', path: 'deploy.sh' },
      { name: 'take_screenshots.sh', description: 'iOS/iPad screenshot automation', path: 'scripts/screenshots.sh' },
    ]);
    expect(result.missing.map(s => s.name)).toEqual(['take_screenshots_macos.sh']);
  });
});
