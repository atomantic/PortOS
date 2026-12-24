/**
 * Rule: only an operator action may let a peer's CoS tasks run here (#25249).
 * Why: a paired peer can turn `fullSync` on by itself through the reciprocal callback,
 * and an imported pending task is an agent run with host privileges.
 * Fix: grant `runsPeerTasks` only in peerCrud.js, and gate an import of runnable work
 * on `peerTasksMayRunHere(peer)`, never on `peer.fullSync` alone.
 */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';
import { announceSchema, reciprocalSyncSchema } from '../../../lib/instancesValidation.js';
import { peerTasksMayRunHere, redactPeerForWire } from '../../../services/instances/peerRecord.js';

const SERVER_ROOT = join(REPO_ROOT, 'server');
const OPERATOR_WRITER = 'services/instances/peerCrud.js';
const sources = trackedFiles(SERVER_ROOT, ['*.js', '*.mjs'])
  .filter((file) => file && !file.includes('.test.') && !file.startsWith('test/'))
  .map((file) => ({ file, code: readText(join(SERVER_ROOT, file)).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1') }));

// `x.runsPeerTasks = …` or `{ runsPeerTasks: … }` storing anything but a literal false. Comparisons,
// schema fields and the redaction rename are not writes.
const GRANT_WRITE = /\brunsPeerTasks\s*(?:=(?!=)|:(?!\s*(?:_runsPeerTasks|z\.)))(?!\s*false\b)/;
const TASK_IMPORT = /\bmergePeerTasks\((?!taskType)[^)]*\)/g;

describe('peer task execution grant (#25249)', () => {
  it('is granted only by the operator-side registry writer', () => {
    expect(sources.filter(({ code }) => GRANT_WRITE.test(code)).map(({ file }) => file)).toEqual([OPERATOR_WRITER]);
  });

  it('gates every import of peer tasks on the grant', () => {
    const importers = sources.filter(({ code }) => code.match(TASK_IMPORT));
    expect(importers.map(({ file }) => file)).toEqual(['services/sharing/peerCosSync.js']);
    for (const { code } of importers) {
      expect(code.match(TASK_IMPORT).filter((call) => !call.includes('claimsOnly'))).toEqual([]);
      expect(code).toContain('const claimsOnly = !peerTasksMayRunHere(peer)');
    }
    expect(peerTasksMayRunHere({ fullSync: true })).toBe(false);
    expect(peerTasksMayRunHere({ fullSync: false, runsPeerTasks: true })).toBe(false);
    expect(peerTasksMayRunHere({ fullSync: true, runsPeerTasks: true })).toBe(true);
  });

  it('keeps the grant off the peer wire in both directions', () => {
    const instanceId = '11111111-1111-4111-8111-111111111111';
    for (const [schema, body] of [[reciprocalSyncSchema, { instanceId, syncCategories: {} }], [announceSchema, { instanceId, port: 5555 }]]) {
      expect(schema.parse({ ...body, runsPeerTasks: true })).not.toHaveProperty('runsPeerTasks');
    }
    expect(redactPeerForWire({ id: 'p', runsPeerTasks: true })).toEqual({ id: 'p' });
  });
});
