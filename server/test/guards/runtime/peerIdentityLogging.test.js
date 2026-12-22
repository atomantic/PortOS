/** Protect runtime console templates from persisting peer machine identity. */
import { describe, expect, it } from 'vitest';
import { findConsoleCalls } from '../../../../scripts/lib/consoleCallScan.js';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';
import { blankLiterals } from '../../../lib/sourceScan.js';

const IDENTITY = /\b(?:peer\s*(?:\?\.|\.)\s*(?:name|host|address|instanceId|id)|peerName|peerId|peerLabel|senderInstanceId|originInstanceId|sourceInstanceId)\b/;
const INTERPOLATION = /\$\{([^}]*)\}/g;

function peerIdentityLogLines(source) {
  if (!source.includes('console') || !source.includes('${') || !IDENTITY.test(source)) return [];
  return findConsoleCalls(source)
    .filter(({ args }) => args.some((arg) => {
      const code = blankLiterals(arg);
      // Strings, template text and comments are masked, while expression
      // code inside interpolation holes remains at its original offsets.
      return [...arg.matchAll(INTERPOLATION)].some((match) => (
        IDENTITY.test(code.slice(match.index + 2, match.index + match[0].length - 1))
      ));
    }))
    .map(({ line }) => line);
}

describe('peer identities stay out of server console templates', () => {
  it('flags identity interpolations in direct console calls', () => {
    const source = [
      'console.log(`Connected to ${peer.name}`);',
      'console.warn(',
      '  `Unreachable ${peer?.host || peer.address}`',
      ');',
      'console.error(`Rejected ${peer.instanceId || peerId}`);',
      'console.info(`Synced with ${peerName} (${senderInstanceId}, ${originInstanceId})`);',
      'console.warn(`Snapshot from ${source?.peerId ?? "unknown"}`);',
      'console.log(`Connected to ${peerLabel(peer)}`);',
    ].join('\n');
    expect(peerIdentityLogLines(source)).toEqual([1, 2, 5, 6, 7, 8]);
  });

  it('allows generic labels and ignores strings, comments and non-logging templates', () => {
    const source = [
      'console.log(`Connected to ${peerLogLabel(ordinal)}`);',
      'console.log("Use ${peer.name} in the UI");',
      'console.log(`Peer status: ${peer.status}`);',
      '// console.log(`Connected to ${peer.name}`);',
      'publish(`Connected to ${peer.name}`);',
    ].join('\n');
    expect(peerIdentityLogLines(source)).toEqual([]);
  });

  it('finds no peer identity interpolations in non-test server modules', () => {
    const files = trackedFiles(REPO_ROOT, ['server/*.js', 'server/*.mjs', 'server/*.cjs'])
      .filter((file) => !file.startsWith('server/test/') && !file.includes('.test.'));
    expect(files).toContain('server/services/peer/peerSocketRelay.js');
    const violations = files.flatMap((file) => peerIdentityLogLines(readText(file)).map((line) => `${file}:${line}`));
    expect(violations, 'Log peerLogLabel() in place of raw machine identity').toEqual([]);
  });
});
