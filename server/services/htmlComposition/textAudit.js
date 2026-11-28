/** Samples launch composition text after capture and enforces final-render findings. */

import {
  launchTextCrossesMargin, launchTextFindingLine, launchTextHoldFindings, launchTextLines,
  launchTextWordCounts, launchVideoTextSamples,
} from '../../lib/launchVideoTextAudit.js';
import { analyzeTextFrame, backdropStats, mergeTextRecords, OVERLAY_TEXT_LIMITS, parseCssColor } from '../musicVideo/overlayText.js';
import { captureTextBackdrop } from '../musicVideo/overlayTextProbe.js';

const ERROR_KINDS = new Set(['overlap', 'off-frame', 'hold']);
const { contrastAlpha, maxFindings, maxTimesPerFinding } = OVERLAY_TEXT_LIMITS;
// Round forward to preserve the reported frame when a reviewer seeks to a finding.
const reportedTime = atSec => Math.max(0, Math.ceil(atSec * 1000 - 1e-6) / 1000);
const shortText = text => text.length <= 48 ? text : `${text.slice(0, 47).trimEnd()}…`;

export async function auditLaunchVideoText(page, scenes, frame, signal) {
  const errors = new Map();
  const warnings = new Map();
  const timesByScene = launchVideoTextSamples(scenes, frame.fps);
  let sampleIndex = 0;

  const addFinding = (issue, scene, lines, atSec) => {
    const isError = ERROR_KINDS.has(issue.kind);
    const group = isError ? errors : warnings;
    const key = JSON.stringify([issue.kind, scene, issue.line, issue.texts.slice().sort()]);
    const time = reportedTime(atSec);
    const found = group.get(key);
    if (found) {
      if (found.times.length < maxTimesPerFinding && found.times.at(-1) !== time) found.times.push(time);
    } else if (group.size < maxFindings) {
      const { kind, texts, visibleSec, holdSec } = issue;
      const line = issue.line ?? launchTextFindingLine(lines, texts);
      group.set(key, { kind, severity: isError ? 'error' : 'warning', texts: texts.map(shortText), times: [time], scene, line,
        ...(kind === 'hold' ? { visibleSec, holdSec } : {}) });
    }
  };

  for (const [index, scene] of scenes.entries()) {
    const lines = launchTextLines(scene.lines);
    const samples = [];
    for (const atSec of timesByScene[index]) {
      signal.throwIfAborted();
      page.check();
      // Omit page-provided exception text from this pass. It can contain
      // arbitrary runtime-generated strings that the storyboard scan never saw.
      const records = await page.evaluate(`(async () => {
        try {
          const probe = globalThis.__portosTextProbe;
          probe.begin();
          await globalThis.portosComposition.seek(${atSec});
          return probe.end({ separateDomBlocks: true, respectSurfaceOpacity: true });
        } catch {
          return null;
        }
      })()`);
      if (!Array.isArray(records)) throw new Error(`Launch text audit could not sample scene ${index + 1} at ${reportedTime(atSec)}s`);
      const items = mergeTextRecords(records.map(record => ({
        ...record, alpha: record.alpha * (parseCssColor(record.color)?.a ?? 1),
      })));
      const checkContrast = sampleIndex % 4 === 0 && items.some(item => item.alpha >= contrastAlpha);
      const backdrop = checkContrast ? await captureTextBackdrop(page, frame.width) : null;
      sampleIndex += 1;
      for (const [itemIndex, item] of items.entries()) {
        item.backdrop = backdropStats(backdrop, item);
        // A merged canvas item is one draw, including any matching outline.
        // Distinct draws can collide even when they use the same font.
        if (item.source === 'canvas') item.layer += `-${itemIndex}`;
      }
      const issues = analyzeTextFrame(items, frame);
      for (const item of items) {
        if (launchTextCrossesMargin(item, frame)) issues.push({ kind: 'margin', texts: [item.text] });
      }
      for (const issue of issues) addFinding(issue, index + 1, lines, atSec);
      samples.push({ atSec, counts: launchTextWordCounts(items, frame) });
    }
    for (const finding of launchTextHoldFindings(scene, lines, samples)) addFinding(finding, index + 1, lines, finding.atSec);
  }

  // Capture of a later format must paint normally. A failed audit closes
  // this page in the renderer's existing cleanup path.
  await page.evaluate('globalThis.__portosTextProbe.reset()');
  const byTime = (a, b) => a.times[0] - b.times[0];
  const orderedErrors = [...errors.values()].sort(byTime);
  const findings = [...orderedErrors, ...[...warnings.values()].sort(byTime)].slice(0, maxFindings);
  return { findings: findings.map(({ visibleSec, holdSec, ...finding }) => finding), errors: orderedErrors };
}

export function requireLaunchVideoText({ errors }, format) {
  if (!errors.length) return;
  const summaries = errors.slice(0, 5).map(({ kind, scene, line, times, visibleSec, holdSec }) => {
    const location = `scene ${scene}${line === null ? '' : ` line ${line}`}`;
    const hold = kind === 'hold' ? ` visible ${visibleSec.toFixed(2)}s of ${holdSec.toFixed(2)}s` : '';
    return `${kind}: ${location}${hold} at ${times[0]}s`;
  });
  throw new Error(`Launch video text audit${format ? ` (${format})` : ''} failed: ${summaries.join(' | ')}`);
}
