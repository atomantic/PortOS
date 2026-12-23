#!/usr/bin/env node
/**
 * Merge restored test-memo shard lineages into a single memo directory.
 *
 * `node scripts/merge-test-memo.js [--prune] <target> [source...]`.
 * A source that was not restored (no cache yet) is simply absent. With
 * `--prune`, bounds the merged store with `pruneMemoStore` (dropping expired
 * entries, capping entries per test, and removing records/entries for deleted
 * test files). Used by `publish-merged-memo` in `.github/workflows/ci.yml`;
 * see docs/internal/TEST_MEMO.md.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { writeStepOutput } from './lib/githubOutput.js';
import { mergeMemoStore, pruneMemoStore } from './lib/testMemoStore.js';

export function mergeTestMemoDirs(target, sources, { prune = false, repoRoot = null, now = Date.now() } = {}) {
  const total = { entries: 0, records: 0, sources: 0 };
  for (const source of sources) {
    if (!existsSync(source)) continue;
    const copied = mergeMemoStore(target, source, { now });
    total.entries += copied.entries;
    total.records += copied.records;
    total.sources += 1;
  }
  if (prune && total.sources > 0) {
    // CI checks out only the publisher's scripts and actions. Read the full
    // commit tree so tests outside that sparse checkout can keep their memo.
    const tracked = repoRoot ? new Set(execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    }).split('\0')) : null;
    const testExists = tracked ? (_workspace, test) => tracked.has(test) : null;
    total.pruned = pruneMemoStore(target, { now, testExists });
  }
  return total;
}

if (isDirectlyInvoked(import.meta.url)) {
  const args = process.argv.slice(2);
  const prune = args[0] === '--prune';
  const [target, ...sources] = prune ? args.slice(1) : args;
  if (!target) {
    console.error('❌ usage: merge-test-memo.js [--prune] <target> [source...]');
    process.exit(2);
  }
  const repoRoot = resolve(import.meta.dirname, '..');
  const total = mergeTestMemoDirs(target, sources, { prune, repoRoot });
  writeStepOutput('sources', String(total.sources));
  if (total.pruned) {
    const { entries, records, removedEntries, removedRecords } = total.pruned;
    console.log(`🧠 Test memo: merged ${total.records} records and ${total.entries} entries from ${total.sources} shard lineages; pruned to ${records} records and ${entries} entries (removed ${removedRecords} records, ${removedEntries} entries).`);
  } else {
    console.log(`🧠 Test memo: merged ${total.records} records and ${total.entries} entries from ${total.sources} shard lineages.`);
  }
}
