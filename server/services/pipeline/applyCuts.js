/**
 * Pipeline — Mechanical Cut Applier (#2168)
 *
 * Applies adversarial-cut findings to manuscript text with a multi-tier matching
 * strategy. Autonovel's signature editing technique: the cuts the LLM identified
 * ARE the revision plan. Safe cut types (OVER-EXPLAIN, REDUNDANT) can be batch-
 * applied with no human review; other types remain advisory findings.
 *
 * Matching tiers:
 *   1. Exact string match — verbatim substring.
 *   2. Whitespace-normalized regex — tokens joined by \s+, handles reflow.
 *   3. Refuse ambiguous — more than 1 occurrence → manual review.
 *   4. Refuse short — < 25 chars → too risky for mechanical removal.
 *
 * Applied through the serialized stage-write path (updateStagesWithLatest) with
 * runHistory snapshot for undo, same as manuscriptFix.js.
 */

import { randomUUID } from 'node:crypto';
import { updateStagesWithLatest } from './issues.js';
import { collectManuscriptSections } from './arcPlanner.js';
import { SAFE_CUT_TYPES, CUT_TYPES } from '../../lib/editorial/checkInfra/craftStages.js';
import {
  MIN_ANCHOR_CHARS,
  locateCutSpan,
  collapseBlankLines,
  planCutsForSection,
  applyCutsToText,
} from '../../lib/editorial/cutApplier.js';

// The pure cut-matching helpers now live in server/lib/editorial/cutApplier.js
// so the Writers Room polish loop (#2173) can reuse them without pulling in the
// pipeline. Re-export them here to keep this module's public surface stable for
// existing importers (manuscript route, applyCuts.test.js).
export {
  SAFE_CUT_TYPES,
  CUT_TYPES,
  MIN_ANCHOR_CHARS,
  locateCutSpan,
  collapseBlankLines,
  planCutsForSection,
  applyCutsToText,
};

// Output after input: drafted text wins over seed.
const stageTextOf = (stage) => (stage?.output?.trim() || stage?.input?.trim() || '');

/**
 * Apply cuts to manuscript sections. Writes through the serialized stage-write
 * path with runHistory snapshots for undo.
 *
 * @param {string} seriesId
 * @param {Array<{ id: string, anchorQuote: string, subtype: string|null, issueNumber?: number, issueId?: string, stageId?: string }>} comments
 * @param {{ safeTypesOnly?: boolean, allowTypes?: string[], expectedStage?: object }} opts
 * @returns {Promise<{ applied: number, refused: number, sections: Array<{ issueId: string, stageId: string, issueNumber: number, savedStage?: object }>, refusedDetails: Array }>}
 */
export async function applyCuts(seriesId, comments, { safeTypesOnly = true, allowTypes = SAFE_CUT_TYPES, expectedStage } = {}) {
  const sections = await collectManuscriptSections(seriesId);
  const byIssue = new Map();
  for (const s of sections) {
    const key = `${s.issueId}:${s.stageId}`;
    if (!byIssue.has(key)) byIssue.set(key, s);
  }

  // Group comments by section.
  const commentsBySection = new Map();
  for (const c of comments) {
    let key = null;
    if (c.issueId && c.stageId) {
      key = `${c.issueId}:${c.stageId}`;
    } else if (c.issueNumber != null) {
      const s = sections.find((sec) => sec.number === c.issueNumber);
      if (s) key = `${s.issueId}:${s.stageId}`;
    }
    if (!key) continue;
    if (!commentsBySection.has(key)) commentsBySection.set(key, []);
    commentsBySection.get(key).push(c);
  }

  const updates = [];
  const allRefused = [];
  let totalApplied = 0;

  for (const [key, sectionComments] of commentsBySection) {
    const section = byIssue.get(key);
    if (!section) continue;

    const { applicable, refused } = planCutsForSection(section.content || '', sectionComments, {
      safeTypesOnly,
      allowTypes,
    });

    allRefused.push(...refused.map((r) => ({ ...r, issueNumber: section.number })));

    if (applicable.length === 0) continue;

    const newText = applyCutsToText(section.content || '', applicable);
    // A safe quote can span the entire draft. Leave it for manual review
    // rather than letting the re-judge fall back to the original brief.
    if (expectedStage && !newText.trim()) continue;
    const runId = `cut-${randomUUID()}`;

    updates.push({
      runId,
      count: applicable.length,
      issueId: section.issueId,
      stageId: section.stageId,
      issueNumber: section.number,
      computeFn: (cur) => {
        // The revision judge may predate cut planning. Match both snapshots
        // inside the serialized write, including the version used for undo.
        if (stageTextOf(cur) !== section.content) return {};
        if (expectedStage && (cur?.locked || cur?.output !== expectedStage.output
          || (cur?.input || '') !== expectedStage.input || (cur?.lastRunId || null) !== expectedStage.lastRunId)) return {};
        return { output: newText, status: 'edited', lastRunId: runId };
      },
    });
  }

  // Apply all updates through the serialized path.
  const appliedSections = [];
  if (updates.length > 0) {
    const results = await updateStagesWithLatest(
      seriesId,
      updates.map((u) => ({ issueId: u.issueId, stageId: u.stageId, computeFn: u.computeFn })),
      { snapshotPrior: true },
    );
    for (let i = 0; i < results.length; i += 1) {
      const saved = results[i].stage;
      if (saved?.lastRunId === updates[i].runId) {
        totalApplied += updates[i].count;
        appliedSections.push({
          issueId: updates[i].issueId,
          stageId: updates[i].stageId,
          issueNumber: updates[i].issueNumber,
          ...(expectedStage ? { savedStage: { output: saved.output, lastRunId: saved.lastRunId } } : {}),
        });
      }
    }
  }

  console.log(`✂️ applyCuts: applied=${totalApplied} refused=${allRefused.length} sections=${appliedSections.length}`);

  return {
    applied: totalApplied,
    refused: allRefused.length,
    sections: appliedSections,
    refusedDetails: allRefused,
  };
}

/**
 * Filter comments to only those that are adversarial-cut findings (have a
 * cut-type subtype) and are still open.
 */
export function filterCutComments(comments) {
  return (Array.isArray(comments) ? comments : []).filter((c) => {
    if (c.status !== 'open') return false;
    // Must have a cutType subtype (one of CUT_TYPES).
    return CUT_TYPES.includes(c.subtype);
  });
}

/**
 * Filter comments to only safe-to-apply cut types.
 */
export function filterSafeCutComments(comments) {
  return filterCutComments(comments).filter((c) => SAFE_CUT_TYPES.includes(c.subtype));
}
