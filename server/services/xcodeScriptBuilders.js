/**
 * Script fragment builders for generated Xcode helper scripts in
 * `xcodeScripts.js`: AppleScript `osascript -e "…"` snippets for macOS
 * screenshots and parameterized TestFlight deploy pipeline blocks.
 */

const PROVISIONING_AUTH_FLAGS = [
  '-allowProvisioningUpdates',
  '-authenticationKeyPath "$KEY_PATH"',
  '-authenticationKeyID "$APPSTORE_API_KEY_ID"',
  '-authenticationKeyIssuerID "$APPSTORE_ISSUER_ID"'
];

// Single-line single-quoted `osascript -e 'tell application "<target>" to activate'`; the caller adds redirection.
export function activateAppLine(targetName) {
  return `osascript -e 'tell application "${targetName}" to activate'`;
}

/**
 * Build an `osascript -e "…"` block that runs an AppleScript body inside a
 * `tell process "<target>"` / `tell application "System Events"` wrapper.
 *
 * Options: `body` (statements nested in the process tell, 8-space indented),
 * `activate` (prefix `tell application "<target>" to activate`), `redirect`
 * (shell redirection after the closing quote). The result is double-quoted, so
 * inner string literals use `\"` escapes.
 */
export function osascriptSystemEvents(targetName, { body, activate = false, redirect = '' } = {}) {
  const lines = [];
  lines.push('    osascript -e "');
  if (activate) {
    lines.push(`    tell application \\"${targetName}\\" to activate`);
  }
  lines.push('    tell application \\"System Events\\"');
  lines.push(`        tell process \\"${targetName}\\"`);
  for (const bodyLine of body) {
    lines.push(bodyLine);
  }
  lines.push('        end tell');
  lines.push(`    end tell"${redirect}`);
  return lines.join('\n');
}

/**
 * Build a platform archive/export/upload bash block for `generateDeployScript`.
 *
 * Parameterizes the shared TestFlight pipeline across iOS, macOS, and watchOS:
 * guard `if $<guardVar>; then`, `xcodebuild archive`, `xcodebuild -exportArchive`,
 * exported artifact lookup via `find`, optional vs. required missing-artifact
 * handling, `inter_upload_delay`, `xcrun altool --upload-app` with
 * `PIPESTATUS[0]` and `FAIL_MARKERS` checks, and `UPLOADED_ONE=true`.
 */
export function buildDeployPlatformBlock({
  label,
  exportLabel = label,
  varPrefix,
  guardVar = `BUILD_${varPrefix}`,
  schemeVar = `SCHEME_${varPrefix}`,
  archiveVar = `ARCHIVE_${varPrefix}`,
  exportVar = `EXPORT_${varPrefix}`,
  uploadLogVar = `${varPrefix}_UPLOAD_LOG`,
  uploadStatusVar = `${varPrefix}_UPLOAD_STATUS`,
  destination,
  archiveSigningFlags = PROVISIONING_AUTH_FLAGS,
  artifactVar,
  artifactGlob,
  missingArtifactMessage,
  optionalArtifact = false,
  altoolType,
  altoolTransport = null,
  altoolComment = null,
  headerComments = []
}) {
  const lowerLabel = label.toLowerCase();
  const lines = [
    `# --- ${label} Build & Upload ---`,
    ...headerComments,
    `if $${guardVar}; then`,
    `    ${archiveVar}="$BUILD_DIR/\${APP_NAME}_${label}.xcarchive"`,
    `    ${exportVar}="$BUILD_DIR/export_${lowerLabel}"`,
    '',
    `    echo "📦 Archiving ${label}..."`,
    '    xcodebuild archive \\',
    '        -project "$PROJECT" \\',
    `        -scheme "$${schemeVar}" \\`,
    '        -configuration Release \\',
    `        -destination '${destination}' \\`,
    `        -archivePath "$${archiveVar}" \\`,
    ...archiveSigningFlags.map((flag) => `        ${flag} \\`),
    '        -quiet',
    `    echo "✅ ${label} archive complete"`,
    '',
    `    echo "📤 Exporting ${exportLabel}..."`,
    '    xcodebuild -exportArchive \\',
    `        -archivePath "$${archiveVar}" \\`,
    '        -exportOptionsPlist "$EXPORT_PLIST" \\',
    `        -exportPath "$${exportVar}" \\`,
    ...PROVISIONING_AUTH_FLAGS.map((flag) => `        ${flag} \\`),
    '        -quiet',
    '',
    `    ${artifactVar}=$(find "$${exportVar}" -name "${artifactGlob}" | head -1)`
  ];

  const uploadIndent = optionalArtifact ? '        ' : '    ';
  const altoolArgs = [
    `--file "$${artifactVar}"`,
    `--type ${altoolType}`,
    '--apiKey "$APPSTORE_API_KEY_ID"',
    '--apiIssuer "$APPSTORE_ISSUER_ID"'
  ];
  if (altoolTransport) {
    altoolArgs.push(`--transport ${altoolTransport}`);
  }

  const uploadLines = [
    `${uploadIndent}inter_upload_delay`,
    `${uploadIndent}echo "🚀 Uploading ${label} to TestFlight..."`,
    `${uploadIndent}${uploadLogVar}="$BUILD_DIR/${lowerLabel}_upload.log"`,
    `${uploadIndent}set +e`,
    ...(altoolComment ? [`${uploadIndent}${altoolComment}`] : []),
    `${uploadIndent}xcrun altool --upload-app \\`,
    ...altoolArgs.map((arg, index) => (
      index < altoolArgs.length - 1
        ? `${uploadIndent}    ${arg} \\`
        : `${uploadIndent}    ${arg} 2>&1 | tee "$${uploadLogVar}"`
    )),
    `${uploadIndent}${uploadStatusVar}=\${PIPESTATUS[0]}`,
    `${uploadIndent}set -e`,
    `${uploadIndent}if [ "$${uploadStatusVar}" -ne 0 ] || grep -qE "$FAIL_MARKERS" "$${uploadLogVar}"; then`,
    `${uploadIndent}    echo "❌ ${label} upload failed — see errors above"`,
    `${uploadIndent}    exit 1`,
    `${uploadIndent}fi`,
    `${uploadIndent}echo "✅ ${label} upload complete!"`,
    `${uploadIndent}UPLOADED_ONE=true`
  ];

  if (optionalArtifact) {
    lines.push(
      `    if [ -z "$${artifactVar}" ]; then`,
      `        echo "${missingArtifactMessage}"`,
      '    else',
      ...uploadLines,
      '    fi'
    );
  } else {
    lines.push(
      `    if [ -z "$${artifactVar}" ]; then`,
      `        echo "${missingArtifactMessage}"`,
      `        ls -la "$${exportVar}/"`,
      '        exit 1',
      '    fi',
      '',
      ...uploadLines
    );
  }

  lines.push('fi');
  return lines.join('\n');
}
