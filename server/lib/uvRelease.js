// Single owner of the pinned uv release: version and per-target archive digests.
// Import-free on purpose: scripts/setup-reactor.js runs as a subprocess at render time.
// 0.13.4 is the floor for the compromised-CA and wheel-extraction advisories.
// Keep in step with scripts/ml/requirements/requirements-uv-bootstrap.txt (parity test: pythonLockProfiles.test.js).
export const UV_VERSION = '0.13.7';

// Official uv release digests (target -> [triple, sha256]); verify an archive before executing its binary.
export const UV_RELEASE_ARCHIVES = Object.freeze({
  'darwin-arm64': Object.freeze(['aarch64-apple-darwin', '81b811b57e4624df7ed3aac148e0359100d9962f3d9dce00aec533dc2e086731']),
  'darwin-x64': Object.freeze(['x86_64-apple-darwin', '20c47e4c1f630b8abaff8c291fa9b9aa300fef92c4fbff95adf198b55287cda7']),
  'linux-arm64': Object.freeze(['aarch64-unknown-linux-gnu', '71279f8d3c67241e807b9d8db872d1bf541579fb9f08b7d1eb1682196d1e57dc']),
  'linux-x64': Object.freeze(['x86_64-unknown-linux-gnu', 'c5221ff41b7892bfc223543883600125f6a47fe845093e0f5bdff4f359196d83']),
  'win32-x64': Object.freeze(['x86_64-pc-windows-msvc', '0cdc5b38fe5a8168ed6a25814f5ba43c21d313dd3187314fccb37b7cec46e021']),
});
