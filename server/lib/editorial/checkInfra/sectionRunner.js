/**
 * Shared runner for deterministic per-section editorial checks.
 */

import { sectionIssue } from './proseDensity.js';

// Shared driver for deterministic per-section checks (dialogue, slop, prose style).
// Guards `ctx.sections`, enforces `maxFindings`, resolves `{ number, location }`
// via `sectionIssue`, and stamps finding defaults (`severity`, `category`,
// `location`, `issueNumber`) through an `emit(fields)` callback that returns
// whether capacity remains.
export function runSectionCheck(ctx, { category, defaultMax = 20, visit }) {
  const cfg = ctx.config || {};
  const max = cfg.maxFindings ?? defaultMax;
  const sections = Array.isArray(ctx.sections) ? ctx.sections : [];
  const findings = [];
  for (const s of sections) {
    if (findings.length >= max) break;
    const text = s?.content || '';
    const { number, location } = sectionIssue(s);
    const emit = (fields) => {
      if (findings.length >= max) return false;
      findings.push({
        category,
        location,
        issueNumber: number,
        ...fields,
        severity: fields?.severity ?? ctx.severityDefault,
      });
      return findings.length < max;
    };
    visit(s, emit, { text, number, location, cfg });
  }
  return findings;
}
