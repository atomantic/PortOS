import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

// Keep project generation at its external-process boundary.
vi.mock('../lib/runCliBounded.js', () => ({
  runCliBounded: vi.fn().mockResolvedValue({ code: 0, stdout: 'Created project', stderr: '' }),
}));
import { runCliBounded } from '../lib/runCliBounded.js';

/** Every emitted file, repo-relative with POSIX separators, sorted. */
async function listFiles(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter(e => e.isFile())
    .map(e => relative(root, join(e.parentPath ?? e.path, e.name)).split(sep).join('/'))
    .sort();
}

describe('scaffoldXcode', () => {
  let repoPath;
  let scaffoldXcode;
  const steps = [];
  const addStep = (name, status) => steps.push([name, status]);

  beforeEach(async () => {
    vi.stubEnv('XCODE_TEAM_ID', undefined);
    vi.stubEnv('XCODE_BUNDLE_PREFIX', undefined);
    vi.resetModules();
    ({ scaffoldXcode } = await import('./xcodeScaffold.js'));
    steps.length = 0;
    repoPath = await mkdtemp(join(tmpdir(), 'portos-xcode-scaffold-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(repoPath, { recursive: true, force: true });
  });

  it('bounds xcodegen and records a timeout without losing emitted project files', async () => {
    runCliBounded.mockResolvedValueOnce({ code: -1, stdout: '', stderr: 'timed out' });
    await scaffoldXcode(repoPath, 'Sample App', 'sample-app', addStep, { platforms: ['ios'] });
    expect(runCliBounded).toHaveBeenLastCalledWith('xcodegen', ['generate'], {
      cwd: repoPath, timeoutMs: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(steps).toContainEqual(['Generate Xcode project', 'error']);
    expect(await listFiles(repoPath)).toContain('project.yml');
  });

  it('emits an iOS-only project for platforms: ["ios"]', async () => {
    await scaffoldXcode(repoPath, 'Sample App', 'sample-app', addStep, { platforms: ['ios'] });

    expect(await listFiles(repoPath)).toEqual([
      '.env.example',
      'AGENTS.md', 'CLAUDE.md', // AGENTS.md is canonical; CLAUDE.md is its one-line bridge
      'Sample_App/Assets.xcassets/AppIcon.appiconset/Contents.json',
      'Sample_App/Assets.xcassets/Contents.json',
      'Sample_App/ContentView.swift',
      'Sample_App/Info.plist',
      'Sample_App/Preview Content/PreviewAssets.xcassets/Contents.json',
      'Sample_App/Sample_AppApp.swift',
      'Sample_AppTests/Sample_AppTests.swift',
      'deploy.sh',
      'project.yml',
    ]);

    const projectYml = await readFile(join(repoPath, 'project.yml'), 'utf8');
    expect(projectYml).toContain('  Sample_App:\n    type: application\n    platform: iOS');
    expect(projectYml).toContain('bundleIdPrefix: com.example');
    expect(projectYml).toContain('DEVELOPMENT_TEAM: YOUR_TEAM_ID');
    expect(projectYml).toContain('PRODUCT_BUNDLE_IDENTIFIER: com.example.SampleApp');
    expect(await readFile(join(repoPath, '.env.example'), 'utf8')).toContain('TEAM_ID=YOUR_TEAM_ID\n');
    expect(projectYml).toContain('  Sample_AppTests:');
    expect(projectYml).not.toContain('macOS');
    expect(projectYml).not.toContain('watchOS');
    expect(projectYml).not.toContain('UITests');
    // No Shared module means ContentView must not reference AppConstants.
    expect(await readFile(join(repoPath, 'Sample_App/ContentView.swift'), 'utf8'))
      .not.toContain('AppConstants');
    expect(steps).toContainEqual(['Create iOS project', 'done']);
  });

  it('uses configured signing and bundle defaults throughout the scaffold', async () => {
    vi.stubEnv('XCODE_TEAM_ID', 'EXAMPLE123');
    vi.stubEnv('XCODE_BUNDLE_PREFIX', 'org.example');
    vi.resetModules();
    ({ scaffoldXcode } = await import('./xcodeScaffold.js'));
    await scaffoldXcode(repoPath, 'Sample App', 'sample-app', addStep, { platforms: ['ios'] });

    const projectYml = await readFile(join(repoPath, 'project.yml'), 'utf8');
    expect(projectYml).toContain('bundleIdPrefix: org.example');
    expect(projectYml).toContain('DEVELOPMENT_TEAM: EXAMPLE123');
    expect(projectYml).toContain('PRODUCT_BUNDLE_IDENTIFIER: org.example.SampleApp');
    expect(await readFile(join(repoPath, '.env.example'), 'utf8')).toContain('TEAM_ID=EXAMPLE123\n');
  });

  it('emits iOS + macOS + watchOS targets by default', async () => {
    await scaffoldXcode(repoPath, 'Sample App', 'sample-app', addStep);

    const files = await listFiles(repoPath);
    expect(files).toContain('Shared/AppConstants.swift');
    expect(files).toContain('Sample_App_Watch/WatchContentView.swift');
    expect(files).toContain('Sample_App-macOS.entitlements');
    expect(files).toContain('Sample_AppUITests/ScreenshotTests.swift');
    expect(files).toContain('take_screenshots.sh');
    expect(files).toContain('take_screenshots_macos.sh');

    const projectYml = await readFile(join(repoPath, 'project.yml'), 'utf8');
    expect(projectYml).toContain('  Sample_App:\n    type: application\n    platform: iOS');
    expect(projectYml).toContain('  Sample_App macOS:\n    type: application\n    platform: macOS');
    expect(projectYml).toContain('  Sample_App_Watch:\n    type: application\n    platform: watchOS');
    expect(projectYml).toContain('  Sample_AppTests:');
    expect(projectYml).toContain('  Sample_AppUITests:');
    expect(steps).toContainEqual(['Create multi-platform Xcode project', 'done']);
  });
});
