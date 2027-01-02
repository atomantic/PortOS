import { describe, it, expect } from 'vitest';
import {
  ACTIVE_AUDIT_DOMAIN_IDS,
  AUDIT_DOMAIN_ALIASES,
  PRIORITY_EXEMPT_AUDIT_DOMAINS,
  QUALITY_HEALTHY_THRESHOLD,
  isPriorityExemptAuditType,
  scoreForWorstSeverity,
} from './auditDomains.js';

describe('isPriorityExemptAuditType', () => {
  const exempt = ['security', 'privacy', 'data-integrity-safety', 'data-safety', 'data-integrity', 'upgrade-rehearsal'];

  it('exempts the security, privacy and data-safety audits, including their folded task ids', () => {
    for (const id of exempt) expect(isPriorityExemptAuditType(id), id).toBe(true);
  });

  it('leaves every other active audit domain subject to priority', () => {
    const others = ACTIVE_AUDIT_DOMAIN_IDS.filter((id) => !PRIORITY_EXEMPT_AUDIT_DOMAINS.includes(id));
    expect(others.length).toBeGreaterThan(0);
    for (const id of others) expect(isPriorityExemptAuditType(id), id).toBe(false);
  });

  it('decides folded task ids through their domain', () => {
    const folded = Object.keys(AUDIT_DOMAIN_ALIASES).filter((id) => !exempt.includes(id));
    for (const id of folded) expect(isPriorityExemptAuditType(id), id).toBe(false);
  });

  it('is false for an unknown task type', () => {
    expect(isPriorityExemptAuditType('not-an-audit')).toBe(false);
  });
});

describe('scoreForWorstSeverity', () => {
  it('gives 100 when only polish is open and puts every counted finding under the healthy threshold', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(scoreForWorstSeverity)).toEqual([100, 100, 100, 100, 84, 80, 74, 66, 58, 40, 40]);
    expect(scoreForWorstSeverity(4)).toBeLessThan(QUALITY_HEALTHY_THRESHOLD);
  });

  it('has no score for an unknown severity, so an absent one never reads as clean', () => {
    for (const unknown of [undefined, null, NaN, '3']) expect(scoreForWorstSeverity(unknown)).toBeNull();
  });
});
