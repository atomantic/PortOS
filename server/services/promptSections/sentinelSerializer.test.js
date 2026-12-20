import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = fileURLToPath(new URL('../../scripts/write-completion-sentinel.mjs', import.meta.url));
import { fileURLToPath } from 'node:url';
import { buildSentinelWriteSteps } from './completionFlows.js';
import { parseSentinelPayload } from '../../lib/agent/agentSentinel.js';
import { evaluateAuditQualityReport } from '../../lib/auditQuality.js';

describe('completion sentinel serializer', () => {
  it('emits a parseable envelope from raw text containing quotes, backticks and backslashes', () => {
    const root = mkdtempSync(join(tmpdir(), 'sentinel-'));
    const dir = join(root, 'parts');
    mkdirSync(dir);
    try {
      const summary = 'Fixed `foo("bar")` in C:\\path\nsecond "line"';
      const report = { version: 2, category: 'security', slice: 'server', sliceScore: 80, worstSeverity: 2,
        coverage: 'partial', confidence: 'medium', summary: 'Prose with "quotes" and `code`.', scannedFiles: 10, totalFiles: 100 };
      writeFileSync(join(dir, 'summary.md'), `${summary}\n`);
      writeFileSync(join(dir, 'reason.txt'), 'reason "x"\n');
      writeFileSync(join(dir, 'audit.json'), JSON.stringify(report, null, 2));
      const sentinel = join(root, '.agent-done');
      execFileSync(process.execPath, [SCRIPT, sentinel, dir, 'completed']);
      const parsed = parseSentinelPayload(readFileSync(sentinel, 'utf8'));
      expect(parsed.summary).toBe(summary);
      expect(existsSync(dir)).toBe(false);
      expect(parsed.taskOutcome).toMatchObject({ status: 'completed', reason: 'reason "x"' });
      expect(evaluateAuditQualityReport(parsed.summary, 'security', parsed.auditQuality).report).toMatchObject({ category: 'security', sliceScore: 80 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prescribes programmatic serialization, not a hand-escaped JSON heredoc', () => {
    const text = buildSentinelWriteSteps(1, '/w/.agent-done', 'x').join('\n');
    expect(text).toContain('write-completion-sentinel.mjs');
    expect(text).not.toContain('{"summary":');
  });
});
