import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';
import { CHANNELED_RECORD_KINDS, NO_CLIENT_CHANNEL, isKnownRecordKind } from '../../../services/sharing/clientRecordChannels.js';
import { emitRecordDeleted, emitRecordInvalidated, emitRecordUpdated } from '../../../services/sharing/recordEvents.js';
import { RECORD_KIND_CHANNELS } from '../../../services/socket/domainBridges.js';
import { SOCKET_EVENT_CONTRACTS } from '../../../lib/socketEventContracts.js';

const SERVER_ROOT = join(REPO_ROOT, 'server');
const isProduction = (file) => !/\.(test|guard)\.js$/.test(file) && !file.includes('/test/');
const EMIT_CALL = /\bemitRecord(?:Updated|Invalidated|Deleted)\(\s*(?:'([A-Za-z]+)'|"([A-Za-z]+)"|([A-Z][A-Z_]*_KIND))\s*,/g;
const KIND_CONSTANT = /\bconst\s+([A-Z][A-Z_]*_KIND)\s*=\s*'([A-Za-z]+)'/g;

function emittedKinds() {
  const files = trackedFiles(SERVER_ROOT, ['*.js']).filter(isProduction).map((file) => [file, readText(join(SERVER_ROOT, file))]);
  const constants = new Map();
  for (const [, source] of files) for (const [, name, value] of source.matchAll(KIND_CONSTANT)) constants.set(name, value);
  const kinds = new Map();
  for (const [file, source] of files) {
    for (const [, single, double, constant] of source.matchAll(EMIT_CALL)) {
      const kind = single || double || constants.get(constant);
      if (kind) kinds.set(kind, file);
    }
  }
  return kinds;
}

describe('record kinds announced through recordEvents', () => {
  it('gives every emitted kind a client channel or a reason it has none', () => {
    const unregistered = [...emittedKinds()].filter(([kind]) => !isKnownRecordKind(kind)).map(([kind, file]) => `${kind} (${file})`);
    expect(unregistered, 'add each kind to CHANNELED_RECORD_KINDS (and domainBridges) or NO_CLIENT_CHANNEL in clientRecordChannels.js').toEqual([]);
  });

  it('keeps the channel map in domainBridges in step with the channeled kinds', () => {
    expect(Object.keys(RECORD_KIND_CHANNELS).sort()).toEqual([...CHANNELED_RECORD_KINDS].sort());
  });

  it('keeps the two tables disjoint and every reason a one-line sentence', () => {
    expect(Object.keys(NO_CLIENT_CHANNEL).filter((kind) => CHANNELED_RECORD_KINDS.includes(kind))).toEqual([]);
    for (const [kind, reason] of Object.entries(NO_CLIENT_CHANNEL)) {
      expect(reason.trim().length, kind).toBeGreaterThan(10);
      expect(reason, kind).not.toContain('\n');
    }
  });

  it('declares a contract for every channel and lists no stale kind', () => {
    for (const channel of Object.values(RECORD_KIND_CHANNELS)) expect(SOCKET_EVENT_CONTRACTS[channel], channel).toBeDefined();
    const emitted = emittedKinds();
    const dormant = [...CHANNELED_RECORD_KINDS, ...Object.keys(NO_CLIENT_CHANNEL)].filter((kind) => !emitted.has(kind));
    // Kinds emitted through a variable (Writers Room) are invisible to the scan above.
    expect(dormant.filter((kind) => !kind.startsWith('writersRoom'))).toEqual([]);
  });

  it('throws under tests when an unregistered kind is emitted, naming it', () => {
    for (const emit of [emitRecordUpdated, emitRecordInvalidated, emitRecordDeleted]) {
      expect(() => emit('unlistedKind', 'x1')).toThrow(/Unknown record kind "unlistedKind"/);
    }
    expect(() => emitRecordUpdated('deck', 'd1')).not.toThrow();
  });
});
