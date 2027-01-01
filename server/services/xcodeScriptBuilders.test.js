import { describe, it, expect } from 'vitest';
import {
  activateAppLine,
  buildDeployPlatformBlock,
  osascriptSystemEvents
} from './xcodeScriptBuilders.js';

describe('xcodeScriptBuilders', () => {
  describe('activateAppLine', () => {
    it('emits a single-quoted osascript activate line', () => {
      expect(activateAppLine('MyApp')).toBe(
        `osascript -e 'tell application "MyApp" to activate'`
      );
    });

    it('interpolates the target name verbatim (no sanitizing)', () => {
      expect(activateAppLine('My_App')).toBe(
        `osascript -e 'tell application "My_App" to activate'`
      );
    });
  });

  describe('osascriptSystemEvents', () => {
    it('wraps the body in a System Events / process tell block (escaped, double-quoted)', () => {
      const out = osascriptSystemEvents('MyApp', {
        redirect: ' 2>/dev/null',
        body: ['            select row 1']
      });
      expect(out).toBe(
        '    osascript -e "\n' +
        '    tell application \\"System Events\\"\n' +
        '        tell process \\"MyApp\\"\n' +
        '            select row 1\n' +
        '        end tell\n' +
        '    end tell" 2>/dev/null'
      );
    });

    it('prepends an activate tell when activate is true', () => {
      const out = osascriptSystemEvents('MyApp', {
        activate: true,
        redirect: ' 2>/dev/null || true',
        body: ['            click at {1, 2}']
      });
      expect(out).toBe(
        '    osascript -e "\n' +
        '    tell application \\"MyApp\\" to activate\n' +
        '    tell application \\"System Events\\"\n' +
        '        tell process \\"MyApp\\"\n' +
        '            click at {1, 2}\n' +
        '        end tell\n' +
        '    end tell" 2>/dev/null || true'
      );
    });

    it('defaults to no activate and no redirect', () => {
      const out = osascriptSystemEvents('MyApp', { body: ['            beep'] });
      expect(out).not.toContain('to activate');
      expect(out.endsWith('end tell"')).toBe(true);
    });

    it('emits one line per body entry in order', () => {
      const out = osascriptSystemEvents('MyApp', {
        body: ['            line one', '            line two']
      });
      expect(out).toContain('            line one\n            line two');
    });
  });

  describe('buildDeployPlatformBlock', () => {
    it('renders unsigned archive flags, required artifact exit, and DAV transport', () => {
      const out = buildDeployPlatformBlock({
        label: 'iOS',
        exportLabel: 'iOS IPA',
        varPrefix: 'IOS',
        destination: 'generic/platform=iOS',
        archiveSigningFlags: [
          'CODE_SIGNING_ALLOWED=NO',
          'CODE_SIGN_IDENTITY=""',
          'CODE_SIGNING_REQUIRED=NO'
        ],
        artifactVar: 'IPA_PATH',
        artifactGlob: '*.ipa',
        missingArtifactMessage: '❌ iOS IPA not found in $EXPORT_IOS',
        altoolType: 'ios',
        altoolTransport: 'DAV'
      });

      expect(out).toContain('# --- iOS Build & Upload ---\nif $BUILD_IOS; then');
      expect(out).toContain('ARCHIVE_IOS="$BUILD_DIR/${APP_NAME}_iOS.xcarchive"');
      expect(out).toContain('EXPORT_IOS="$BUILD_DIR/export_ios"');
      expect(out).toContain('        CODE_SIGNING_ALLOWED=NO \\\n        CODE_SIGN_IDENTITY="" \\\n        CODE_SIGNING_REQUIRED=NO \\');
      expect(out).toContain('    echo "📤 Exporting iOS IPA..."');
      expect(out).toContain('    IPA_PATH=$(find "$EXPORT_IOS" -name "*.ipa" | head -1)');
      expect(out).toContain(
        '    if [ -z "$IPA_PATH" ]; then\n' +
        '        echo "❌ iOS IPA not found in $EXPORT_IOS"\n' +
        '        ls -la "$EXPORT_IOS/"\n' +
        '        exit 1\n' +
        '    fi\n\n' +
        '    inter_upload_delay'
      );
      expect(out).toContain(
        '        --apiIssuer "$APPSTORE_ISSUER_ID" \\\n' +
        '        --transport DAV 2>&1 | tee "$IOS_UPLOAD_LOG"'
      );
      expect(out).toContain('    IOS_UPLOAD_STATUS=${PIPESTATUS[0]}');
      expect(out.endsWith('\nfi')).toBe(true);
    });

    it('defaults to provisioning API key archive flags and omits --transport when unset', () => {
      const out = buildDeployPlatformBlock({
        label: 'macOS',
        exportLabel: 'macOS pkg',
        varPrefix: 'MACOS',
        destination: 'generic/platform=macOS',
        artifactVar: 'PKG_PATH',
        artifactGlob: '*.pkg',
        missingArtifactMessage: '❌ macOS package not found in $EXPORT_MACOS',
        altoolType: 'macos'
      });

      expect(out).toContain(
        '        -archivePath "$ARCHIVE_MACOS" \\\n' +
        '        -allowProvisioningUpdates \\\n' +
        '        -authenticationKeyPath "$KEY_PATH" \\\n' +
        '        -authenticationKeyID "$APPSTORE_API_KEY_ID" \\\n' +
        '        -authenticationKeyIssuerID "$APPSTORE_ISSUER_ID" \\\n' +
        '        -quiet'
      );
      expect(out).toContain('    PKG_PATH=$(find "$EXPORT_MACOS" -name "*.pkg" | head -1)');
      expect(out).toContain('        --type macos \\');
      expect(out).toContain('        --apiIssuer "$APPSTORE_ISSUER_ID" 2>&1 | tee "$MACOS_UPLOAD_LOG"');
      expect(out).not.toContain('--transport');
    });

    it('renders optional artifact skip branch with nested else upload and comments', () => {
      const out = buildDeployPlatformBlock({
        label: 'watchOS',
        varPrefix: 'WATCH',
        destination: 'generic/platform=watchOS',
        artifactVar: 'WATCH_IPA',
        artifactGlob: '*.ipa',
        missingArtifactMessage: 'ℹ️  No standalone watchOS IPA (bundled with iOS app) — skipping upload',
        optionalArtifact: true,
        altoolType: 'ios',
        altoolTransport: 'DAV',
        altoolComment: '# altool --type for standalone watchOS is still "ios"',
        headerComments: ['# Standalone watch apps only.']
      });

      expect(out).toContain('# --- watchOS Build & Upload ---\n# Standalone watch apps only.\nif $BUILD_WATCH; then');
      expect(out).toContain('    echo "📤 Exporting watchOS..."');
      expect(out).toContain(
        '    if [ -z "$WATCH_IPA" ]; then\n' +
        '        echo "ℹ️  No standalone watchOS IPA (bundled with iOS app) — skipping upload"\n' +
        '    else\n' +
        '        inter_upload_delay'
      );
      expect(out).toContain('        # altool --type for standalone watchOS is still "ios"');
      expect(out).toContain('        WATCH_UPLOAD_STATUS=${PIPESTATUS[0]}');
      expect(out).toContain('        UPLOADED_ONE=true\n    fi\nfi');
      expect(out).not.toContain('ls -la');
    });

    it('supports explicit guardVar and schemeVar overrides', () => {
      const out = buildDeployPlatformBlock({
        label: 'tvOS',
        varPrefix: 'TVOS',
        guardVar: 'BUILD_CUSTOM_TV',
        schemeVar: 'SCHEME_CUSTOM_TV',
        destination: 'generic/platform=tvOS',
        artifactVar: 'TV_IPA',
        artifactGlob: '*.ipa',
        missingArtifactMessage: '❌ tvOS IPA missing',
        altoolType: 'appletvos'
      });

      expect(out).toContain('if $BUILD_CUSTOM_TV; then');
      expect(out).toContain('-scheme "$SCHEME_CUSTOM_TV" \\');
      expect(out).toContain('--type appletvos \\');
    });
  });
});
