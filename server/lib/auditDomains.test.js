import { describe, it, expect } from 'vitest';
import {
  ACTIVE_AUDIT_DOMAIN_IDS,
  AUDIT_DOMAIN_ALIASES,
  PRIORITY_EXEMPT_AUDIT_DOMAINS,
  QUALITY_HEALTHY_THRESHOLD,
  QUALITY_TARGET_MAX,
  QUALITY_RECENCY_HALF_LIFE_DAYS,
  isPriorityExemptAuditType,
  maxScoreForWorstSeverity,
} from './auditDomains.js';
import { QUALITY_RECENCY_HALF_LIFE_DAYS as qualityHalfLife } from './auditQuality.js';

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

describe('QUALITY_RECENCY_HALF_LIFE_DAYS', () => {
  it('uses the same seven-day decay in the quality rollup', () => {
    expect(QUALITY_RECENCY_HALF_LIFE_DAYS).toBe(7);
    expect(qualityHalfLife).toBe(QUALITY_RECENCY_HALF_LIFE_DAYS);
  });
});

describe('maxScoreForWorstSeverity', () => {
  it('caps scores by severity tier and tops out at QUALITY_TARGET_MAX without chasing 100', () => {
    expect(QUALITY_HEALTHY_THRESHOLD).toBe(85);
    expect(QUALITY_TARGET_MAX).toBe(95);
    expect(maxScoreForWorstSeverity(0)).toBe(95);
    expect(maxScoreForWorstSeverity(1)).toBe(89);
    expect(maxScoreForWorstSeverity(3)).toBe(89);
    expect(maxScoreForWorstSeverity(4)).toBe(82);
    expect(maxScoreForWorstSeverity(6)).toBe(82);
    expect(maxScoreForWorstSeverity(7)).toBe(68);
    expect(maxScoreForWorstSeverity(8)).toBe(68);
    expect(maxScoreForWorstSeverity(9)).toBe(45);
    expect(maxScoreForWorstSeverity(10)).toBe(45);
  });
});
