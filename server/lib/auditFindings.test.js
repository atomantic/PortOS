import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditFindingsCheckpointAgentId, auditFindingsCheckpointPath } from './auditFindings.js';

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
