/** Build, inspect, and explicitly enable a local skill scoped to a completed CoS run's app. */

import { stripAnsi } from '../../lib/ansiStrip.js';
import { ServerError } from '../../lib/errorHandler.js';
import { evaluateSkillApplicability } from '../../lib/skills/skillApplicability.js';
import { lintSkill } from '../../lib/skills/skillLinter.js';
import { parseSkillMarkdown, SKILL_FILE, SKILL_LIMITS } from '../../lib/skills/skillRegistry.js';
import { manageSkill } from './skillService.js';
import { inspectRunSkillText, scanSkillFiles, scrubRunSkillText } from './skillScanner.js';

const PLACEHOLDER = 'Write the reusable steps and how to verify the result.';
const TRANSCRIPT_NOISE = /^\s*(?:🔧|[→↳]|\[(?:stderr|stdout|tool(?: result)?)\]|[📟💡✅]|diff --git\b|(?:stdout|stderr|tool output|exec output):|\$\s)/iu;

const fail = (code, message, status = 400) => { throw new ServerError(message, { status, code }); };

function cleanExcerpt(text) {
  let fence = null;
  return scrubRunSkillText(stripAnsi(text)).split(/\r?\n/).filter((line) => {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (marker && !fence) {
      fence = marker[1];
      return false;
    }
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = null;
      return false;
    }
    return !TRANSCRIPT_NOISE.test(line);
  }).join('\n').trim();
}

async function getRunAppId(runId) {
  const { getAgentRecord } = await import('../cos/cosAgentRecord.js');
  const run = await getAgentRecord(runId);
  if (!run) fail('NOT_FOUND', 'Run not found', 404);
  if (run.status !== 'completed' || typeof run.metadata?.taskApp !== 'string' || !run.metadata.taskApp.trim()) {
    fail('SKILL_RUN_INELIGIBLE', 'Teach from a completed run associated with an app');
  }
  return run.metadata.taskApp;
}

function inspectDraft(content, appId) {
  const parsed = parseSkillMarkdown(content);
  if (!parsed.ok || Buffer.byteLength(content) > SKILL_LIMITS.MAX_SKILL_BYTES) {
    fail('SKILL_INVALID', 'Provide a valid SKILL.md within the registry size limit');
  }
  const { frontmatter, body } = parsed;
  if (!frontmatter.name || !frontmatter.taughtFromRun || frontmatter.appIds[0] !== appId) {
    fail('SKILL_INVALID', 'Keep the skill name, taughtFromRun marker and original app scope');
  }
  const { findings, hasSensitiveText } = inspectRunSkillText(SKILL_FILE, content, frontmatter);
  const warnings = lintSkill({ content, frontmatter });
  const hasProcedure = Boolean(body.replace(/^#{1,6}\s+[^\n]*$/gm, '').trim()) && !body.includes(PLACEHOLDER);
  return { frontmatter, warnings, findings, hasSensitiveText, hasProcedure };
}

export async function draftSkillFromRun({ runId, name, trigger, excerpts, correction = '' }) {
  const appId = await getRunAppId(runId);
  if (scrubRunSkillText(name) !== name || scrubRunSkillText(trigger) !== trigger) fail('SKILL_INVALID', 'Use a reusable name and trigger without private data');
  const referenceExcerpts = [];
  let omittedExcerpts = 0;
  for (const excerpt of excerpts) {
    const clean = cleanExcerpt(excerpt);
    if (!clean || scanSkillFiles([{ path: SKILL_FILE, content: clean }]).verdict !== 'clean') {
      omittedExcerpts += 1;
    } else {
      referenceExcerpts.push(clean);
    }
  }
  // Selected evidence is returned for review in the editor only. It never
  // becomes instructions or a ledger blob simply by being selected.
  const content = [
    '---',
    `name: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(`Use when the task involves ${trigger}.`)}`,
    `appIds: ${JSON.stringify([appId])}`,
    `matchKeywords: ${JSON.stringify([trigger])}`,
    'taughtFromRun: true',
    '---',
    '',
    '## Procedure',
    '',
    scrubRunSkillText(stripAnsi(correction)).trim() || PLACEHOLDER,
    '',
  ].join('\n');
  const { frontmatter, warnings, findings } = inspectDraft(content, appId);
  const negative = 'Summarize billing history';
  return {
    appId, content, referenceExcerpts, omittedExcerpts, warnings, findings,
    positiveExample: trigger,
    negativeExample: evaluateSkillApplicability(frontmatter, { appId, prompt: negative }).matches ? 'Check weather' : negative,
  };
}

async function reviewRunDraft({ runId, content, positiveExample, negativeExample }) {
  const appId = await getRunAppId(runId);
  const { frontmatter, warnings, findings, hasSensitiveText, hasProcedure } = inspectDraft(content, appId);
  const unrelatedAppId = appId === 'unrelated-app' ? 'different-app' : 'unrelated-app';
  const positive = evaluateSkillApplicability(frontmatter, { appId, prompt: positiveExample });
  const negative = evaluateSkillApplicability(frontmatter, { appId, prompt: negativeExample });
  const unrelatedApp = evaluateSkillApplicability(frontmatter, { appId: unrelatedAppId, prompt: positiveExample });
  return {
    appId, name: frontmatter.name, positive, negative, unrelatedApp, warnings, findings, hasSensitiveText, hasProcedure,
    canEnable: positive.matches && !negative.matches && !unrelatedApp.matches && !findings.length && !hasSensitiveText && hasProcedure,
  };
}

export const previewRunSkill = reviewRunDraft;

export async function enableRunSkill(input) {
  const preview = await reviewRunDraft(input);
  if (!preview.canEnable) fail('SKILL_DRAFT_NOT_READY', 'Resolve the draft preview findings before enabling the skill', 422);
  return manageSkill({ action: 'create', name: preview.name, content: input.content }, { actor: 'user', taughtAppId: preview.appId });
}
