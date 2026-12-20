import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SENTINEL_SERIALIZER, buildSentinelWriteSteps } from './completionFlows.js';
import { parseSentinelPayload } from '../../lib/agent/agentSentinel.js';
import { evaluateAuditQualityReport } from '../../lib/auditQuality.js';

describe('completion sentinel serializer', () => {
  it('emits a parseable envelope from raw text containing quotes, backticks and backslashes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-'));
    try {
      const summary = 'Fixed `foo("bar")` in C:\\path\nsecond "line"';
      const report = { version: 2, category: 'security', slice: 'server', sliceScore: 80, worstSeverity: 2,
        coverage: 'partial', confidence: 'medium', summary: 'Prose with "quotes" and `code`.', scannedFiles: 10, totalFiles: 100 };
      writeFileSync(join(dir, 'summary.md'), `${summary}\n`);
      writeFileSync(join(dir, 'reason.txt'), 'reason "x"\n');
      writeFileSync(join(dir, 'audit.json'), JSON.stringify(report, null, 2));
      const sentinel = join(dir, '.agent-done');
      execFileSync(process.execPath, ['-e', SENTINEL_SERIALIZER, sentinel, dir, 'completed']);
      const parsed = parseSentinelPayload(readFileSync(sentinel, 'utf8'));
      expect(parsed.summary).toBe(summary);
      expect(parsed.taskOutcome).toMatchObject({ status: 'completed', reason: 'reason "x"' });
      expect(evaluateAuditQualityReport(parsed.summary, 'security', parsed.auditQuality).report).toMatchObject({ category: 'security', sliceScore: 80 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prescribes programmatic serialization, not a hand-escaped JSON heredoc', () => {
    const text = buildSentinelWriteSteps(1, '/w/.agent-done', 'x').join('\n');
    expect(text).toContain('JSON.stringify');
    expect(text).not.toContain('{"summary":');
  });
});
