#!/usr/bin/env node
// Fail setup when the installed Git lacks the `merge-tree` support PortOS needs.
import { assertGitMergeTree } from '../lib/gitMergeTree.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

if (isDirectlyInvoked(import.meta.url)) {
  try {
    assertGitMergeTree(process.cwd());
  } catch (error) {
    console.error(`❌ check git version: ${error.message}`);
    process.exitCode = 1;
  }
}
