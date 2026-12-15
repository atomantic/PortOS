import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditFindingSchema, auditFindingsCheckpointAgentId, auditFindingsCheckpointPath, parseAuditFindings } from './auditFindings.js';

describe('audit finding issue URLs', () => {
  it.each([
    ['http://example.test/issues/1', true],
    ['https://example.test/issues/1', true],
    ['javascript:placeholder', false],
    ['data:,placeholder', false],
  ])('requires HTTP(S) in parsed findings (%s)', (url, valid) => {
    const finding = {
      key: 'sample', title: 'Sample finding', path: 'server/sample.js', severity: 2,
      confidence: 'high', evidence: 'Sample evidence', classification: 'actionable',
      disposition: { kind: 'issue', url },
    };
    const result = auditFindingSchema.safeParse(finding);
    expect(result.success).toBe(valid);
    if (!result.success) expect(result.error.issues[0].path).toEqual(['disposition', 'url']);

    const report = { version: 1, findings: [finding] };
    expect(parseAuditFindings(`AUDIT_FINDINGS_JSON: ${JSON.stringify(report)}`)).toEqual(valid ? report : null);
  });
});

describe('auditFindingsCheckpointAgentId', () => {
  it('round-trips valid checkpoint filenames produced by auditFindingsCheckpointPath', () => {
    for (const id of ['agent-1a2b3c', 'agent_1', 'Agent-42']) {
      const path = auditFindingsCheckpointPath('/tmp/workspace', id);
      expect(auditFindingsCheckpointAgentId(basename(path))).toBe(id);
    }
  });

  it('rejects non-checkpoint or malformed filenames', () => {
    expect(auditFindingsCheckpointAgentId('.agent-audit-findings-.json')).toBeNull();
    expect(auditFindingsCheckpointAgentId('.agent-audit-findings.json')).toBeNull();
    expect(auditFindingsCheckpointAgentId('.agent-audit-findings-a.b.json')).toBeNull();
    expect(auditFindingsCheckpointAgentId('.agent-audit-findings-agent-1.json.bak')).toBeNull();
    expect(auditFindingsCheckpointAgentId('.agent-done-agent-1')).toBeNull();
    expect(auditFindingsCheckpointAgentId(null)).toBeNull();
  });
});
