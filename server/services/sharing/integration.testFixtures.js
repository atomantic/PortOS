// Shared fixtures for the integration.*.test.js suites (test-only helpers).

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

export const pngBytes = label => Buffer.concat([PNG, Buffer.from(label)]);

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export const tempBuckets = new Set();

// Rewrite a manifest's senderInstanceId on disk so the importer sees it as
// coming from a remote peer. The mocked `getInstanceId` returns the same
// id for both producer and consumer in these tests, but in production
// instance A publishes and instance B imports — `processManifest` now
// short-circuits self-authored manifests, so the round-trip tests must
// flip the sender to simulate a peer.
export function simulateRemoteSender(bucketPath, filename, peerId = 'remote-peer-id') {
  const p = join(bucketPath, 'manifests', filename);
  const m = JSON.parse(readFileSync(p, 'utf-8'));
  m.senderInstanceId = peerId;
  writeFileSync(p, JSON.stringify(m, null, 2));
}
