#!/usr/bin/env node
// Assembles the `.agent-done` completion envelope with JSON.stringify so agents never hand-escape JSON.
// Usage: write-completion-sentinel.mjs <sentinel-path> <dir> <status>
// <dir> holds plain-text summary.md and reason.txt, plus an optional audit.json (a raw report object, emitted as the
// top-level `auditQuality` key; a malformed one aborts before the sentinel is written).
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const [sentinelPath, dir, status] = process.argv.slice(2);
const read = (name) => readFileSync(join(dir, name), 'utf8').trim();

const envelope = { summary: read('summary.md'), taskOutcome: { status, reason: read('reason.txt') } };
try {
  envelope.auditQuality = JSON.parse(read('audit.json'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}
writeFileSync(sentinelPath, JSON.stringify(envelope));
rmSync(dir, { recursive: true, force: true });
