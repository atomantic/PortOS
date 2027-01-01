import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { pinPlatform, posixPath } from '../lib/testHelper.js';

// Hoisted mocks so promisify wraps the same fns we control in tests
const hoisted = vi.hoisted(() => ({
  execMock: vi.fn(),
  execFileMock: vi.fn()
}));

// Mock fs and child_process before importing
vi.mock('node:fs', () => ({
  existsSync: vi.fn()
}));
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn()
}));
vi.mock('../lib/fileCore.js', () => ({
  pathExists: vi.fn()
}));
vi.mock('../lib/childProcess.js', () => ({
  exec: hoisted.execMock,
  execFile: hoisted.execFileMock
}));
// promisify just returns the (already async) mock we control
vi.mock('node:util', () => ({
  promisify: (fn) => fn
}));

import {
  toBundleId, toTargetName, XCODE_BUNDLE_PREFIX, XCODE_TEAM_ID,
  checkScripts, installScripts,
  generateDeployScript, generateScreenshotScript, generateMacScreenshotScript
} from './xcodeScripts.js';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { pathExists } from '../lib/fileCore.js';

describe('xcodeScripts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('toBundleId', () => {
    it('should generate valid bundle ID from name', () => {
      expect(toBundleId('MyApp')).toBe(`${XCODE_BUNDLE_PREFIX}.MyApp`);
    });

    it('should strip non-alphanumeric characters', () => {
      expect(toBundleId('My App!')).toBe(`${XCODE_BUNDLE_PREFIX}.MyApp`);
    });

    it('should fall back to "app" when name has no alphanumeric characters', () => {
      expect(toBundleId('---')).toBe(`${XCODE_BUNDLE_PREFIX}.app`);
    });

    it('should handle empty string', () => {
      expect(toBundleId('')).toBe(`${XCODE_BUNDLE_PREFIX}.app`);
    });
  });

  describe('toTargetName', () => {
    it('should replace non-alphanumeric/underscore chars with underscore', () => {
      expect(toTargetName('My App')).toBe('My_App');
    });

    it('should preserve underscores', () => {
      expect(toTargetName('My_App')).toBe('My_App');
    });

    it('should handle already clean names', () => {
      expect(toTargetName('MyApp')).toBe('MyApp');
    });

    it('should produce a valid Swift identifier for names starting with digits', () => {
      const targetName = toTargetName('123App');
      expect(targetName).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
      expect(targetName).not.toBe('123App');
      expect(targetName).toContain('123App');
    });

    it('should produce a valid identifier for purely numeric names', () => {
      const targetName = toTargetName('123');
      expect(targetName).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    });

    it('should not sanitize names to only underscores', () => {
      const targetName = toTargetName('---');
      expect(targetName).toBe('App');
      expect(targetName).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    });

    it('should collapse runs of underscores from substituted characters', () => {
      // 'My!@#App' -> 'My___App' -> 'My_App'
      expect(toTargetName('My!@#App')).toBe('My_App');
    });

    it('should trim leading and trailing whitespace and underscores', () => {
      expect(toTargetName('  My App  ')).toBe('My_App');
      expect(toTargetName('___MyApp___')).toBe('MyApp');
    });

    it('should fall back to App for empty or null input', () => {
      expect(toTargetName('')).toBe('App');
      expect(toTargetName(null)).toBe('App');
      expect(toTargetName(undefined)).toBe('App');
    });
  });

  describe('checkScripts', () => {
    it('should return empty arrays for non-Xcode app types', async () => {
      const result = await checkScripts({ type: 'node', repoPath: '/tmp/test' });
      expect(result.missing).toHaveLength(0);
      expect(result.present).toHaveLength(0);
      expect(pathExists).not.toHaveBeenCalled();
    });

    it('should return empty arrays for swift (SPM) app type', async () => {
      const result = await checkScripts({ type: 'swift', repoPath: '/tmp/test' });
      expect(result.missing).toHaveLength(0);
      expect(result.present).toHaveLength(0);
      expect(pathExists).not.toHaveBeenCalled();
    });

    it('should return empty arrays when app has no repoPath', async () => {
      const result = await checkScripts({ type: 'xcode' });
      expect(result.missing).toHaveLength(0);
      expect(pathExists).not.toHaveBeenCalled();
    });

    it('should detect missing scripts for xcode apps', async () => {
      pathExists.mockImplementation(async (p) => posixPath(p) === '/tmp/test');
      const result = await checkScripts({ type: 'xcode', repoPath: '/tmp/test' });
      expect(result.missing.length).toBeGreaterThan(0);
      expect(result.present).toHaveLength(0);
      expect(existsSync).not.toHaveBeenCalled();
    });

    it('should detect present scripts for xcode apps', async () => {
      pathExists.mockResolvedValue(true);
      const result = await checkScripts({ type: 'xcode', repoPath: '/tmp/test' });
      expect(result.present.length).toBeGreaterThan(0);
      expect(result.missing).toHaveLength(0);
      expect(existsSync).not.toHaveBeenCalled();
    });

    it('recognizes a repo-specific iOS screenshot helper without claiming macOS support', async () => {
      const files = new Set(['/tmp/test', '/tmp/test/deploy.sh', '/tmp/test/scripts/screenshots.sh']);
      pathExists.mockImplementation(async (p) => files.has(posixPath(p)));
      const result = await checkScripts({ type: 'xcode', repoPath: '/tmp/test' });
      expect(result.present).toContainEqual({
        name: 'take_screenshots.sh',
        description: 'iOS/iPad screenshot automation',
        path: 'scripts/screenshots.sh',
      });
      expect(result.missing.map(script => script.name)).toEqual(['take_screenshots_macos.sh']);
      expect(existsSync).not.toHaveBeenCalled();
    });

    it('preserves alternative-path priority without calling existsSync', async () => {
      const files = new Set([
        '/tmp/test',
        '/tmp/test/deploy.sh',
        '/tmp/test/scripts/screenshots.sh',
        '/tmp/test/scripts/take_screenshots.sh',
        '/tmp/test/scripts/screenshots-macos.sh',
        '/tmp/test/scripts/screenshots_macos.sh',
      ]);
      pathExists.mockImplementation(async (p) => files.has(posixPath(p)));
      const result = await checkScripts({ type: 'xcode', repoPath: '/tmp/test' });
      expect(result.present).toEqual([
        { name: 'deploy.sh', description: 'TestFlight deployment', path: 'deploy.sh' },
        { name: 'take_screenshots.sh', description: 'iOS/iPad screenshot automation', path: 'scripts/take_screenshots.sh' },
        { name: 'take_screenshots_macos.sh', description: 'macOS screenshot automation', path: 'scripts/screenshots_macos.sh' },
      ]);
      expect(result.missing).toHaveLength(0);
      expect(existsSync).not.toHaveBeenCalled();
    });

    it('matches case-insensitive path resolution identically between checkScripts and installScripts', async () => {
      const caseInsensitiveEntries = new Set([
        '/tmp/test',
        '/tmp/test/Deploy.sh',
        '/tmp/test/Scripts/Screenshots.sh',
      ].map(p => p.toLowerCase()));
      pathExists.mockImplementation(async (p) => caseInsensitiveEntries.has(posixPath(p).toLowerCase()));
      existsSync.mockReturnValue(false);
      hoisted.execMock.mockResolvedValue({ stdout: '', stderr: '' });
      hoisted.execFileMock.mockResolvedValue({ stdout: '', stderr: '' });

      const app = { type: 'xcode', repoPath: '/tmp/test', name: 'MyApp' };
      const checked = await checkScripts(app);
      expect(checked.present).toEqual([
        { name: 'deploy.sh', description: 'TestFlight deployment', path: 'deploy.sh' },
        { name: 'take_screenshots.sh', description: 'iOS/iPad screenshot automation', path: 'scripts/screenshots.sh' },
      ]);
      expect(checked.missing.map(s => s.name)).toEqual(['take_screenshots_macos.sh']);

      const installed = await installScripts(app, ['deploy.sh', 'take_screenshots.sh']);
      expect(installed).toEqual({ installed: [], skipped: ['deploy.sh', 'take_screenshots.sh'], errors: [] });
    });

    it('should return empty arrays when repoPath does not exist', async () => {
      pathExists.mockResolvedValue(false);
      const result = await checkScripts({ type: 'xcode', repoPath: '/nonexistent' });
      expect(result.missing).toHaveLength(0);
      expect(result.present).toHaveLength(0);
    });

    it('should work for ios-native type', async () => {
      pathExists.mockImplementation(async (p) => posixPath(p) === '/tmp/test');
      const result = await checkScripts({ type: 'ios-native', repoPath: '/tmp/test' });
      expect(result.missing.length).toBeGreaterThan(0);
    });

    it('should work for macos-native type', async () => {
      pathExists.mockImplementation(async (p) => posixPath(p) === '/tmp/test');
      const result = await checkScripts({ type: 'macos-native', repoPath: '/tmp/test' });
      expect(result.missing.length).toBeGreaterThan(0);
    });

    it('should not require macOS screenshot script for ios-native apps', async () => {
      pathExists.mockImplementation(async (p) => posixPath(p) === '/tmp/test');
      const result = await checkScripts({ type: 'ios-native', repoPath: '/tmp/test' });
      const names = result.missing.map(m => m.name);
      expect(names).toContain('deploy.sh');
      expect(names).toContain('take_screenshots.sh');
      expect(names).not.toContain('take_screenshots_macos.sh');
    });

    it('should not require iOS screenshot script for macos-native apps', async () => {
      pathExists.mockImplementation(async (p) => posixPath(p) === '/tmp/test');
      const result = await checkScripts({ type: 'macos-native', repoPath: '/tmp/test' });
      const names = result.missing.map(m => m.name);
      expect(names).toContain('deploy.sh');
      expect(names).toContain('take_screenshots_macos.sh');
      expect(names).not.toContain('take_screenshots.sh');
    });

    it('should require all three scripts for multi-platform xcode apps', async () => {
      pathExists.mockImplementation(async (p) => posixPath(p) === '/tmp/test');
      const result = await checkScripts({ type: 'xcode', repoPath: '/tmp/test' });
      const names = result.missing.map(m => m.name);
      expect(names).toEqual(
        expect.arrayContaining(['deploy.sh', 'take_screenshots.sh', 'take_screenshots_macos.sh'])
      );
    });
  });

  describe('generateDeployScript', () => {
    it('should generate a bash script with target name', () => {
      const script = generateDeployScript('MyApp', 'net.test.MyApp');
      expect(script).toContain('#!/bin/bash');
      expect(script).toContain('MyApp');
      expect(script).toContain('--ios');
      expect(script).toContain('--macos');
      expect(script).toContain('--watch');
    });

    it('should include tilde expansion for KEY_PATH', () => {
      const script = generateDeployScript('MyApp', 'net.test.MyApp');
      // Must match a literal ~ (not \~), otherwise ~/... paths won't expand at runtime
      expect(script).toContain('KEY_PATH="${KEY_PATH/#~/$HOME}"');
    });

    it('should only run tests when building iOS', () => {
      const script = generateDeployScript('MyApp', 'net.test.MyApp');
      expect(script).toContain('$BUILD_IOS; then');
    });

    it('emits iOS unsigned archive, exportArchive auth flags, *.ipa check, and DAV altool upload', () => {
      const script = generateDeployScript('MyApp', 'net.test.MyApp');
      const iosStart = script.indexOf('# --- iOS Build & Upload ---');
      const macStart = script.indexOf('# --- macOS Build & Upload ---');
      const iosBlock = script.slice(iosStart, macStart);

      expect(iosBlock).toContain('if $BUILD_IOS; then');
      expect(iosBlock).toContain('ARCHIVE_IOS="$BUILD_DIR/${APP_NAME}_iOS.xcarchive"');
      expect(iosBlock).toContain("-destination 'generic/platform=iOS'");
      expect(iosBlock).toContain('CODE_SIGNING_ALLOWED=NO \\');
      expect(iosBlock).toContain('CODE_SIGN_IDENTITY="" \\');
      expect(iosBlock).toContain('CODE_SIGNING_REQUIRED=NO \\');
      expect(iosBlock).toContain('xcodebuild -exportArchive \\');
      expect(iosBlock).toContain('-allowProvisioningUpdates \\');
      expect(iosBlock).toContain('-authenticationKeyPath "$KEY_PATH" \\');
      expect(iosBlock).toContain('-authenticationKeyID "$APPSTORE_API_KEY_ID" \\');
      expect(iosBlock).toContain('-authenticationKeyIssuerID "$APPSTORE_ISSUER_ID" \\');
      expect(iosBlock).toContain('IPA_PATH=$(find "$EXPORT_IOS" -name "*.ipa" | head -1)');
      expect(iosBlock).toContain('echo "❌ iOS IPA not found in $EXPORT_IOS"\n        ls -la "$EXPORT_IOS/"\n        exit 1');
      expect(iosBlock).toContain('--type ios \\');
      expect(iosBlock).toContain('--transport DAV 2>&1 | tee "$IOS_UPLOAD_LOG"');
      expect(iosBlock).toContain('IOS_UPLOAD_STATUS=${PIPESTATUS[0]}');
      expect(iosBlock).toContain('grep -qE "$FAIL_MARKERS" "$IOS_UPLOAD_LOG"');
    });

    it('emits macOS provisioning archive, *.pkg check, and altool upload without DAV transport', () => {
      const script = generateDeployScript('MyApp', 'net.test.MyApp');
      const macStart = script.indexOf('# --- macOS Build & Upload ---');
      const watchStart = script.indexOf('# --- watchOS Build & Upload ---');
      const macBlock = script.slice(macStart, watchStart);

      expect(macBlock).toContain('if $BUILD_MACOS; then');
      expect(macBlock).toContain('ARCHIVE_MACOS="$BUILD_DIR/${APP_NAME}_macOS.xcarchive"');
      expect(macBlock).toContain("-destination 'generic/platform=macOS'");
      expect(macBlock).not.toContain('CODE_SIGNING_ALLOWED=NO');
      expect(macBlock).toContain('-archivePath "$ARCHIVE_MACOS" \\\n        -allowProvisioningUpdates \\');
      expect(macBlock).toContain('PKG_PATH=$(find "$EXPORT_MACOS" -name "*.pkg" | head -1)');
      expect(macBlock).toContain('echo "❌ macOS package not found in $EXPORT_MACOS"\n        ls -la "$EXPORT_MACOS/"\n        exit 1');
      expect(macBlock).toContain('--type macos \\');
      expect(macBlock).toContain('--apiIssuer "$APPSTORE_ISSUER_ID" 2>&1 | tee "$MACOS_UPLOAD_LOG"');
      expect(macBlock).not.toContain('--transport DAV');
      expect(macBlock).toContain('MACOS_UPLOAD_STATUS=${PIPESTATUS[0]}');
      expect(macBlock).toContain('grep -qE "$FAIL_MARKERS" "$MACOS_UPLOAD_LOG"');
    });

    it('emits watchOS provisioning archive, optional *.ipa skip branch, and DAV altool upload', () => {
      const script = generateDeployScript('MyApp', 'net.test.MyApp');
      const watchStart = script.indexOf('# --- watchOS Build & Upload ---');
      const submittedLine = script.indexOf('echo "✅ Build $NEW_BUILD submitted to TestFlight."');
      const watchBlock = script.slice(watchStart, submittedLine);

      expect(watchBlock).toContain('if $BUILD_WATCH; then');
      expect(watchBlock).toContain('ARCHIVE_WATCH="$BUILD_DIR/${APP_NAME}_watchOS.xcarchive"');
      expect(watchBlock).toContain("-destination 'generic/platform=watchOS'");
      expect(watchBlock).not.toContain('CODE_SIGNING_ALLOWED=NO');
      expect(watchBlock).toContain('WATCH_IPA=$(find "$EXPORT_WATCH" -name "*.ipa" | head -1)');
      expect(watchBlock).toContain(
        '    if [ -z "$WATCH_IPA" ]; then\n' +
        '        echo "ℹ️  No standalone watchOS IPA (bundled with iOS app) — skipping upload"\n' +
        '    else\n' +
        '        inter_upload_delay'
      );
      expect(watchBlock).not.toContain('ls -la "$EXPORT_WATCH/"');
      expect(watchBlock).toContain('--type ios \\');
      expect(watchBlock).toContain('--transport DAV 2>&1 | tee "$WATCH_UPLOAD_LOG"');
      expect(watchBlock).toContain('WATCH_UPLOAD_STATUS=${PIPESTATUS[0]}');
      expect(watchBlock).toContain('grep -qE "$FAIL_MARKERS" "$WATCH_UPLOAD_LOG"');
    });
  });

  describe('generateScreenshotScript', () => {
    it('should generate a bash script for iOS screenshots', () => {
      const script = generateScreenshotScript('MyApp', 'net.test.MyApp');
      expect(script).toContain('#!/bin/bash');
      expect(script).toContain('MyApp');
      expect(script).toContain('net.test.MyApp');
    });

    it('should include dynamic iOS version detection', () => {
      const script = generateScreenshotScript('MyApp', 'net.test.MyApp');
      expect(script).toContain('IOS_VERSION=');
      expect(script).toContain('simctl list runtimes');
    });
  });

  describe('generateMacScreenshotScript', () => {
    it('should generate a bash script for macOS screenshots', () => {
      const script = generateMacScreenshotScript('MyApp', 'net.test.MyApp');
      expect(script).toContain('#!/bin/bash');
      expect(script).toContain('MyApp');
    });

    // The five UI-automation helpers are built from the shared AppleScript
    // builders in xcodeScriptBuilders.js. These snapshot-style assertions pin
    // the exact emitted osascript fragments so a builder change that alters
    // the generated AppleScript fails loudly.
    it('emits setup_window with the System Events tell wrapper', () => {
      const script = generateMacScreenshotScript('MyApp', 'net.test.MyApp');
      expect(script).toContain(
        'setup_window() {\n' +
        '    osascript -e "\n' +
        '    tell application \\"System Events\\"\n' +
        '        tell process \\"MyApp\\"\n' +
        '            if (count of windows) > 0 then\n' +
        '                set position of first window to {100, 100}\n' +
        '                set size of first window to {${WINDOW_WIDTH}, ${WINDOW_HEIGHT}}\n' +
        '            end if\n' +
        '        end tell\n' +
        '    end tell" 2>/dev/null\n' +
        '}'
      );
    });

    it('emits click_sidebar with select row and || true redirect', () => {
      const script = generateMacScreenshotScript('MyApp', 'net.test.MyApp');
      expect(script).toContain(
        '    osascript -e "\n' +
        '    tell application \\"System Events\\"\n' +
        '        tell process \\"MyApp\\"\n' +
        '            tell outline 1 of scroll area 1 of group 1 of splitter group 1 of group 1 of window 1\n' +
        '                select row $row\n' +
        '            end tell\n' +
        '        end tell\n' +
        '    end tell" 2>/dev/null || true'
      );
    });

    it('emits click_at with a leading activate tell', () => {
      const script = generateMacScreenshotScript('MyApp', 'net.test.MyApp');
      expect(script).toContain(
        '    osascript -e "\n' +
        '    tell application \\"MyApp\\" to activate\n' +
        '    tell application \\"System Events\\"\n' +
        '        tell process \\"MyApp\\"\n' +
        '            set winPos to position of window 1\n' +
        '            set absX to (item 1 of winPos) + $x\n' +
        '            set absY to (item 2 of winPos) + $y\n' +
        '            click at {absX, absY}\n' +
        '        end tell\n' +
        '    end tell" 2>/dev/null || true'
      );
    });

    it('emits the single-quoted activate line in capture_window', () => {
      const script = generateMacScreenshotScript('MyApp', 'net.test.MyApp');
      expect(script).toContain(
        `    osascript -e 'tell application "MyApp" to activate' 2>/dev/null`
      );
    });

    it('interpolates the target name into all process tells', () => {
      const script = generateMacScreenshotScript('Cool_App', 'net.test.CoolApp');
      expect(script).toContain('tell process \\"Cool_App\\"');
      expect(script).not.toContain('tell process \\"MyApp\\"');
    });
  });

  describe('installScripts', () => {
    // installScripts and deriveProjectInfo both branch on the platform: Windows
    // has no chmod and short-circuits the project.yml parse entirely. Every case
    // here except the explicit win32 one below asserts the POSIX path, so pin
    // the platform rather than let the host decide which half runs. (Safe — the
    // module's deps are all mocked and none loads a native addon.)
    // Pinned in beforeEach, so a case that re-pins (the win32 one below) still
    // restores through this single afterEach.
    let restorePlatform = () => {};
    afterEach(() => restorePlatform());

    beforeEach(() => {
      restorePlatform = pinPlatform('darwin');
      hoisted.execMock.mockReset();
      hoisted.execFileMock.mockReset();
      readFile.mockReset();
      writeFile.mockReset();
      pathExists.mockReset();
      pathExists.mockResolvedValue(false);
      // Default: chmod succeeds, ls returns nothing
      hoisted.execFileMock.mockResolvedValue({ stdout: '', stderr: '' });
      hoisted.execMock.mockResolvedValue({ stdout: '', stderr: '' });
      writeFile.mockResolvedValue(undefined);
    });

    it('returns error for non-Xcode app type', async () => {
      const result = await installScripts({ type: 'node', repoPath: '/tmp/x' }, ['deploy.sh']);
      expect(result.installed).toHaveLength(0);
      expect(result.errors).toContain('Not an Xcode app');
    });

    it('returns error when app has no repoPath', async () => {
      const result = await installScripts({ type: 'xcode' }, ['deploy.sh']);
      expect(result.errors).toContain('Not an Xcode app');
    });

    it('reports unknown script names as errors', async () => {
      // No project.yml, no .xcodeproj — falls through to appName-based naming
      existsSync.mockImplementation(() => false);
      const result = await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'MyApp' },
        ['nonsense.sh']
      );
      expect(result.errors).toContain('Unknown script: nonsense.sh');
      expect(result.installed).toHaveLength(0);
    });

    it('refuses to install macOS screenshot script for ios-native app', async () => {
      existsSync.mockImplementation(() => false);
      const result = await installScripts(
        { type: 'ios-native', repoPath: '/tmp/x', name: 'MyApp' },
        ['take_screenshots_macos.sh']
      );
      expect(result.installed).toHaveLength(0);
      expect(result.errors.some(e => e.includes('does not apply to ios-native'))).toBe(true);
    });

    it('refuses to install iOS screenshot script for macos-native app', async () => {
      existsSync.mockImplementation(() => false);
      const result = await installScripts(
        { type: 'macos-native', repoPath: '/tmp/x', name: 'MyApp' },
        ['take_screenshots.sh']
      );
      expect(result.installed).toHaveLength(0);
      expect(result.errors.some(e => e.includes('does not apply to macos-native'))).toBe(true);
    });

    it('skips scripts that already exist (never overwrites)', async () => {
      // project.yml does not exist; deploy.sh DOES exist
      existsSync.mockImplementation(() => false);
      pathExists.mockImplementation(async (p) => String(p).endsWith('deploy.sh'));
      const result = await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'MyApp' },
        ['deploy.sh']
      );
      expect(result.skipped).toContain('deploy.sh');
      expect(result.installed).toHaveLength(0);
      expect(writeFile).not.toHaveBeenCalled();
    });

    it('skips installing a starter when the project already has a conventional replacement', async () => {
      existsSync.mockImplementation(() => false);
      pathExists.mockImplementation(async path => posixPath(path) === '/tmp/x/scripts/screenshots.sh');
      const result = await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'MyApp' },
        ['take_screenshots.sh']
      );
      expect(result).toEqual({ installed: [], skipped: ['take_screenshots.sh'], errors: [] });
      expect(writeFile).not.toHaveBeenCalled();
    });

    it('installs missing scripts and chmods them', async () => {
      // No project.yml, no existing scripts, no .env.example
      existsSync.mockImplementation(() => false);
      const result = await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'MyApp' },
        ['deploy.sh', 'take_screenshots.sh']
      );
      expect(result.installed).toEqual(['deploy.sh', 'take_screenshots.sh']);
      expect(result.skipped).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
      // writeFile called for each script + .env.example (since deploy.sh installed)
      expect(writeFile).toHaveBeenCalledTimes(3);
      expect(writeFile).toHaveBeenCalledWith(
        expect.stringMatching(/[\\/]\.env\.example$/),
        expect.stringContaining(`TEAM_ID=${XCODE_TEAM_ID}\n`)
      );
      // chmod called once with both installed paths
      const [chmodBin, chmodArgs] = hoisted.execFileMock.mock.calls[0];
      expect(chmodBin).toBe('chmod');
      expect(chmodArgs.map(posixPath)).toEqual(
        expect.arrayContaining(['+x', '/tmp/x/deploy.sh', '/tmp/x/take_screenshots.sh'])
      );
    });

    it('does not create .env.example when one already exists', async () => {
      existsSync.mockImplementation(() => false);
      pathExists.mockImplementation(async (p) => String(p).endsWith('.env.example'));
      await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'MyApp' },
        ['deploy.sh']
      );
      // writeFile only called once (deploy.sh) — not for .env.example
      expect(writeFile).toHaveBeenCalledTimes(1);
      const calls = writeFile.mock.calls.map(c => c[0]);
      expect(posixPath(calls)).not.toContain('/tmp/x/.env.example');
    });

    it('derives target name and bundle id from project.yml', async () => {
      existsSync.mockImplementation((p) => String(p).endsWith('project.yml'));
      readFile.mockResolvedValue([
        'name: CustomTarget',
        'targets:',
        '  CustomTarget:',
        '    settings:',
        '      PRODUCT_BUNDLE_IDENTIFIER: net.example.CustomTarget',
        '  CustomTargetTests:',
        '    settings:',
        '      PRODUCT_BUNDLE_IDENTIFIER: net.example.CustomTargetTests'
      ].join('\n'));

      await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'IgnoredAppName' },
        ['deploy.sh']
      );

      // First writeFile call is the deploy script
      const deployScript = writeFile.mock.calls[0][1];
      expect(deployScript).toContain('CustomTarget');
      // Test target bundle id should be skipped — verify the non-test one is used
      expect(deployScript).not.toContain('IgnoredAppName');
    });

    it('skips watchkitapp and Tests bundle ids in project.yml parsing', async () => {
      existsSync.mockImplementation((p) => String(p).endsWith('project.yml'));
      readFile.mockResolvedValue([
        'name: MyApp',
        '    PRODUCT_BUNDLE_IDENTIFIER: net.example.MyAppTests',
        '    PRODUCT_BUNDLE_IDENTIFIER: net.example.MyApp.watchkitapp',
        '    PRODUCT_BUNDLE_IDENTIFIER: net.example.MyApp'
      ].join('\n'));

      await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'MyApp' },
        ['take_screenshots.sh']
      );

      const screenshotScript = writeFile.mock.calls[0][1];
      // The non-Tests, non-watchkit id should be selected
      expect(screenshotScript).toContain('net.example.MyApp');
      expect(screenshotScript).not.toContain('watchkitapp');
    });

    it('strips wrapping quotes from project.yml scalar values', async () => {
      existsSync.mockImplementation((p) => String(p).endsWith('project.yml'));
      readFile.mockResolvedValue([
        'name: "QuotedName"',
        '    PRODUCT_BUNDLE_IDENTIFIER: "net.example.Quoted"'
      ].join('\n'));

      await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'IgnoredAppName' },
        ['deploy.sh']
      );

      const script = writeFile.mock.calls[0][1];
      // Quotes should be stripped before interpolation — header comment uses
      // raw target name, so it should appear as `QuotedName`, not `"QuotedName"`.
      expect(script).toContain('# QuotedName - Local TestFlight Deploy');
    });

    it('rejects unsafe target names from project.yml and falls back to app name', async () => {
      existsSync.mockImplementation((p) => String(p).endsWith('project.yml'));
      // Name with shell metacharacters should be rejected by the safety regex
      readFile.mockResolvedValue('name: "Bad$Name;rm"\n');

      await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'SafeApp' },
        ['deploy.sh']
      );

      const script = writeFile.mock.calls[0][1];
      expect(script).toContain('SafeApp');
      expect(script).not.toContain('Bad$Name');
    });

    it('falls back to .xcodeproj directory name when project.yml absent', async () => {
      // No project.yml; deriveProjectInfo executes `ls -d *.xcodeproj`
      existsSync.mockImplementation(() => false);
      hoisted.execMock.mockResolvedValue({ stdout: 'FoundProject.xcodeproj\n', stderr: '' });

      await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'IgnoredAppName' },
        ['deploy.sh']
      );

      const script = writeFile.mock.calls[0][1];
      expect(script).toContain('FoundProject');
      expect(script).not.toContain('IgnoredAppName');
    });

    it('falls back to app name when neither project.yml nor .xcodeproj is present', async () => {
      existsSync.mockImplementation(() => false);
      hoisted.execMock.mockResolvedValue({ stdout: '', stderr: '' });

      await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'BareApp' },
        ['deploy.sh']
      );

      const script = writeFile.mock.calls[0][1];
      expect(script).toContain('BareApp');
    });

    it('reports chmod failure as a non-fatal error', async () => {
      existsSync.mockImplementation(() => false);
      hoisted.execFileMock.mockRejectedValue(new Error('permission denied'));

      const result = await installScripts(
        { type: 'xcode', repoPath: '/tmp/x', name: 'MyApp' },
        ['deploy.sh']
      );

      expect(result.installed).toContain('deploy.sh');
      expect(result.errors.some(e => e.includes('chmod failed'))).toBe(true);
    });

    it('emits Windows-specific message when running on win32', async () => {
      // Re-pin over the block's darwin default; the block's afterEach restores
      // the pristine descriptor either way, so no state leaks on a failure.
      pinPlatform('win32');
      existsSync.mockImplementation(() => false);
      const result = await installScripts(
        { type: 'xcode', repoPath: 'C:/tmp/x', name: 'MyApp' },
        ['deploy.sh']
      );
      // deriveProjectInfo short-circuits on win32 — uses appName directly
      expect(result.installed).toContain('deploy.sh');
      expect(result.errors.some(e => e.includes('chmod is not supported on Windows'))).toBe(true);
      // execFile should NOT have been called for chmod on Windows
      expect(hoisted.execFileMock).not.toHaveBeenCalled();
    });
  });
});
