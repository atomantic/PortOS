/**
 * Move the markdown job-skill overrides into their jobs' own prompts (#25790).
 *
 * Two built-in jobs (`job-datadog-error-monitor`, `job-github-repo-maintenance`) read their
 * prompt from data/prompts/skills/jobs/<skill>.md when that file was usable, and only then
 * from `promptTemplate`. The second store is being removed, so a user-edited markdown file
 * becomes the job's `promptTemplate`: the markdown already won at run time, so its prompt is
 * the effective one and stays the effective one. The text is the same as the one the job
 * ran before (the `## Prompt Template`, `## Steps`, `## Expected Outputs` and `## Success
 * Criteria` sections, joined as the runner joined them), without the job's form values,
 * which the runner still appends.
 *
 * Not copied: a file that matches a retired shipped body, or the `.shipped` snapshot of
 * the last shipped body, is an untouched default; a file with no usable section never ran.
 * The markdown file is never deleted, so the user's text stays on disk either way. The job's
 * own prompt, which the markdown masked, may be the user's text too, so it is saved beside the
 * markdown as <skill>.replaced-job-prompt.md before the job file changes. A job
 * whose stored prompt already equals the copy is left alone, so a second run writes nothing.
 * The job file is written once, atomically, after every job is computed.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic, writeTextAtomic } from './_lib.js';

// Bodies the DataDog markdown shipped with before the fenced inline prompt (#20596). A copy of
// one is an untouched default, so it stays out of the job.
const RETIRED_DATADOG_SKILL_HASHES = [
  'e03a42ac63e310e11ddff8e53204ef8aa44cdf17a3a2b25774e6bf3633aa15f6',
  '7853a505c6c5fedb59370ea6fcc04a0fbe0dca55f6e708f65173d4d77ccda7e0',
  '4e8e96627f60a0314378a948d475053f397722db21810dcebdb2922db70a524f',
];

const JOB_SKILLS = [
  { jobId: 'job-datadog-error-monitor', skill: 'datadog-error-monitor', retired: RETIRED_DATADOG_SKILL_HASHES },
  { jobId: 'job-github-repo-maintenance', skill: 'github-repo-maintenance', retired: [] },
];

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const normalize = (text) => text.replaceAll('\r\n', '\n');

async function readText(path) {
  return readFile(path, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
}

// Mirrors the section walk the job runner used (skillTemplates buildOverridePrompt) before the
// form values were appended. Null when the file has no usable prompt or steps.
function overridePromptText(template) {
  const sections = { prompt: '', steps: '', expectedOutputs: '', successCriteria: '' };
  let current = null;
  for (const line of template.split('\n')) {
    if (line.startsWith('## Prompt Template')) { current = 'prompt'; continue; }
    if (line.startsWith('## Steps')) { current = 'steps'; continue; }
    if (line.startsWith('## Expected Outputs')) { current = 'expectedOutputs'; continue; }
    if (line.startsWith('## Success Criteria')) { current = 'successCriteria'; continue; }
    if (line.startsWith('## Job Metadata')) { current = 'metadata'; continue; }
    if (line.startsWith('# ')) { current = null; continue; }
    if (current && current !== 'metadata') sections[current] += line + '\n';
  }
  if (!sections.prompt.trim() && !sections.steps.trim()) return null;
  let prompt = sections.prompt.trim();
  if (sections.steps.trim()) prompt += '\n\nTasks to perform:\n' + sections.steps.trim();
  if (sections.expectedOutputs.trim()) prompt += '\n\nExpected outputs:\n' + sections.expectedOutputs.trim();
  if (sections.successCriteria.trim()) prompt += '\n\nSuccess criteria:\n' + sections.successCriteria.trim();
  // With no prompt section the joined text opens with blank lines; a stored prompt should not.
  return prompt.trimStart();
}

export default {
  async up({ rootDir }) {
    const jobsPath = join(rootDir, 'data', 'cos', 'autonomous-jobs.json');
    const jobsDoc = await readJsonOrNull(jobsPath);
    if (!Array.isArray(jobsDoc?.jobs)) return { updated: 0 };

    const skillsDir = join(rootDir, 'data', 'prompts', 'skills', 'jobs');
    const copied = [];
    for (const { jobId, skill, retired } of JOB_SKILLS) {
      const raw = await readText(join(skillsDir, `${skill}.md`));
      if (raw == null) continue;
      const body = normalize(raw);
      if (retired.includes(sha256(body))) continue;
      const shipped = await readText(join(skillsDir, '.shipped', `${skill}.md`));
      if (shipped != null && normalize(shipped) === body) continue;
      const prompt = overridePromptText(raw);
      if (prompt === null) continue;
      const job = jobsDoc.jobs.find((entry) => entry?.id === jobId);
      if (!job || job.promptTemplate === prompt) continue;
      if (job.promptTemplate) await writeTextAtomic(join(skillsDir, `${skill}.replaced-job-prompt.md`), job.promptTemplate);
      job.promptTemplate = prompt;
      job.updatedAt = new Date().toISOString();
      copied.push(jobId);
    }

    if (copied.length === 0) return { updated: 0 };
    await writeJsonAtomic(jobsPath, jobsDoc);
    console.log(`📝 Moved edited job skill prompt(s) into their jobs: ${copied.join(', ')}`);
    return { updated: copied.length };
  }
};
