import { describe, expect, it } from 'vitest';
import { boundedToolResult, compactToolResultsToFit } from './persistentMindPromptBuilder.js';

const receiptId = n => String(n).repeat(64).slice(0, 64);
const job = n => ({ receiptId: receiptId(n), agentId: `agent-job${n}`, taskId: `task-${n}`, completedAt: '2026-01-01T00:00:00.000Z',
  taskIntent: 'Synthetic task', taskType: 'user', result: { success: true, validationPassed: true },
  provenance: { repositoryRevision: null, promptVersion: 'unknown', skillVersion: 'unknown', recoveryOrigin: null, followUp: null },
  signals: ['unknown-tool'], evidence: { state: 'truncated', excerpt: 'é'.repeat(2800), offset: 0, nextOffset: 5600, totalBytes: 20000 },
  outcome: null, trust: 'UNTRUSTED PRIVATE EVIDENCE. '.repeat(4) });
const batch = (count = 3) => ({ ok: true, jobs: Array.from({ length: count }, (_, i) => job(i + 1)), nextCursor: '2026-01-01/agent-job3',
  scan: { state: 'page-exhausted-more-pages', queueExhausted: false }, remainingJobsThisTurn: 0, missingMetadata: 0, limited: true });

describe.each(['reports.next', 'reports_next'])('boundedToolResult for %s', (name) => {
  it('keeps every receipt, the cursor and explicit truncation offsets', () => {
    const bounded = boundedToolResult(batch(), name);
    expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(4000);
    expect(bounded).toMatchObject({ truncated: true, nextCursor: '2026-01-01/agent-job3', remainingJobsThisTurn: 0, scan: { state: 'page-exhausted-more-pages' } });
    expect(bounded.jobs.map(j => j.receiptId)).toEqual([1, 2, 3].map(receiptId));
    for (const j of bounded.jobs) {
      expect(j.evidence).toMatchObject({ state: 'truncated', excerptTruncated: true });
      // 'é' is two bytes: the read offset resumes exactly where the kept excerpt ends.
      expect(j.evidence.readOffset).toBe(Buffer.byteLength(j.evidence.excerpt));
      expect(j.evidence.excerpt.length).toBeLessThan(2800);
    }
  });
  it('returns a batch that already fits unchanged', () => {
    const small = { ok: true, jobs: [{ receiptId: receiptId(1), evidence: { state: 'available', excerpt: 'x' } }], nextCursor: null };
    expect(boundedToolResult(small, name)).toBe(small);
  });
});

describe('constrained prompt compaction', () => {
  for (const name of ['reports.next', 'reports_next']) {
    it(`keeps receipts actionable at every cap for ${name}`, () => {
      const results = [{ requestId: 'r1', name, state: 'completed', result: boundedToolResult(batch(), name) }];
      for (const maxChars of [3000, 1200, 700, 450]) {
        const [kept] = compactToolResultsToFit(results, maxChars);
        const text = JSON.stringify(kept);
        for (const n of [1, 2, 3]) expect(text).toContain(receiptId(n));
        expect(text).toContain('2026-01-01/agent-job3');
      }
      // Below the smallest faithful stub, older results are omitted explicitly rather than cut mid-receipt.
      expect(compactToolResultsToFit(results, 40)).toEqual([{ omittedEarlierResults: 1 }]);
    });
  }
});
