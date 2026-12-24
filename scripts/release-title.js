#!/usr/bin/env node
// Print the GitHub release title (and optionally write the notes body) from a changelog.

import { readFileSync, writeFileSync } from 'node:fs';
import { prepareGitHubReleaseNotes } from './lib/releaseTitle.js';

const [version, changelogPath, bodyPath] = process.argv.slice(2);

if (!version || !changelogPath) {
  console.error('Usage: node scripts/release-title.js <version> <changelog-path> [body-output-path]');
  process.exit(2);
}

try {
  const changelog = readFileSync(changelogPath, 'utf8');
  const { title, body } = prepareGitHubReleaseNotes(changelog, version);
  if (bodyPath) writeFileSync(bodyPath, body, 'utf8');
  console.log(title);
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exit(1);
}
