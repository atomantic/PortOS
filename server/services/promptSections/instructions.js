/**
 * Skill-template routing and bounded AGENTS.md / CLAUDE.md discovery.
 */

import { join, basename } from 'node:path';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { PATHS, tryReadFile } from '../../lib/fileUtils.js';
import {
  AGENT_INSTRUCTIONS_FILENAME, CLAUDE_BRIDGE_FILENAME, ROOT_INSTRUCTION_MAX_BYTES, NESTED_INSTRUCTION_MAX_BYTES,
} from '../../lib/agent/agentInstructionsFile.js';
import { TRUNCATED_TEXT_MARKER } from '../../lib/promptFencing.js';
import { SELF_IMPROVEMENT_TASK_TYPES, auditDomainFor, currentTaskTypeName } from '../../lib/scheduledTaskTypes.js';

const SKILLS_DIR = join(PATHS.root, 'data/prompts/skills');

/**
 * Skill template keyword matchers.
 * Each entry maps a skill template filename to its trigger keywords.
 * Order matters — first match wins, so more specific patterns come first.
 */
const SKILL_MATCHERS = [
  {
    skill: 'module-hygiene',
    keywords: ['module-hygiene', 'module hygiene']
  },
  {
    skill: 'data-safety',
    keywords: ['data-safety', 'upgrade-safety', 'schema parity', 'schemaversion', 'seed file', 'data.reference']
  },
  {
    skill: 'simplify',
    keywords: ['dead code', 'unused export', 'duplication', 'copy-paste', 'unreferenced']
  },
  {
    skill: 'security-audit',
    keywords: ['security', 'security audit', 'security-audit', 'vulnerability', 'xss', 'injection', 'owasp', 'cve', 'penetration', 'hardening', 'sanitize', 'authorization']
  },
  {
    skill: 'mobile-responsive',
    keywords: ['mobile', 'responsive', 'tablet', 'breakpoint', 'viewport', 'touch', 'swipe', 'small screen', 'media query', 'mobile-friendly', 'adaptive']
  },
  {
    skill: 'bug-fix',
    keywords: ['fix', 'bug', 'broken', 'error', 'crash', 'issue', 'not working', 'fails', 'regression', 'defect']
  },
  {
    skill: 'refactor',
    keywords: ['refactor', 'reorganize', 'restructure', 'clean up', 'simplify', 'extract', 'consolidate', 'decouple', 'modularize']
  },
  {
    skill: 'documentation',
    keywords: ['document', 'documentation', 'docs', 'readme', 'jsdoc', 'api docs', 'guide', 'tutorial', 'changelog']
  },
  {
    skill: 'feature',
    keywords: ['add', 'create', 'implement', 'build', 'new', 'feature', 'support', 'enable', 'integrate', 'endpoint', 'page', 'component']
  }
];

const SKILL_NAMES = new Set(SKILL_MATCHERS.map(({ skill }) => skill));
const TASK_TYPE_SKILL_ALIASES = Object.freeze({
  security: 'security-audit',
});

/**
 * Registered scheduled types own their method. Explicit templates opt in above
 * the no-template gate; incidental words in generated prompts must not select
 * another lifecycle. Keyword routing remains available to free-text/custom jobs.
 */
const SCHEDULED_TASK_TYPES = new Set(SELF_IMPROVEMENT_TASK_TYPES);
const NO_LIFECYCLE_SKILL = Symbol('no-lifecycle-skill');

const skillForTaskType = (task) => {
  const taskTypes = [
    task?.metadata?.analysisType,
    task?.metadata?.taskAnalysisType,
    task?.metadata?.selfImprovementType,
  ];
  for (const taskType of taskTypes) {
    if (typeof taskType !== 'string') continue;
    // A task queued before a rename still names the retired type.
    const normalized = currentTaskTypeName(taskType.trim().toLowerCase());
    if (Object.hasOwn(TASK_TYPE_SKILL_ALIASES, normalized)) {
      return TASK_TYPE_SKILL_ALIASES[normalized];
    }
    if (SKILL_NAMES.has(normalized)) return normalized;
    if (SCHEDULED_TASK_TYPES.has(auditDomainFor(normalized))) return NO_LIFECYCLE_SKILL;
  }
  return null;
};

// Domain templates complement (rather than replace) the lifecycle template
// selected above. Keep this list narrow: broad graphics terms would add prompt
// weight to tasks that do not involve scene construction or rendering.
const DOMAIN_SKILL_MATCHERS = [
  {
    skill: 'threejs-visual',
    patterns: [
      /\bthree(?:\.?js)\b/,
      /\breact[-\s]?three[-\s]?fiber\b/,
      /\br3f\b/,
      /\bwebgl\s+scene\b/,
    ],
  },
];

/**
 * Detect the best matching skill template for a task based on description keywords.
 * @param {Object} task - Task object with description
 * @returns {string|null} Skill template name or null if no match
 */
export function detectSkillTemplate(task) {
  const taskTypeSkill = skillForTaskType(task);
  if (taskTypeSkill === NO_LIFECYCLE_SKILL) return null;
  if (taskTypeSkill) return taskTypeSkill;

  const desc = (task?.description || '').toLowerCase();
  for (const matcher of SKILL_MATCHERS) {
    if (matcher.keywords.some(kw => desc.includes(kw))) {
      return matcher.skill;
    }
  }
  return null;
}

/**
 * Detect one optional domain template to append after the primary lifecycle
 * template. Domain routing is deliberately independent so, for example, a
 * Three.js security audit keeps its security guidance.
 * @param {Object} task - Task object with description
 * @returns {string|null} Domain skill template name or null
 */
export function detectDomainSkillTemplate(task) {
  const desc = (task?.description || '').toLowerCase();
  for (const matcher of DOMAIN_SKILL_MATCHERS) {
    if (matcher.patterns.some((pattern) => pattern.test(desc))) {
      return matcher.skill;
    }
  }
  return null;
}

/**
 * Resolve the primary lifecycle template and at most one domain guide.
 * @param {Object} task - Task object with description
 * @returns {string[]} Ordered template names
 */
export function detectSkillTemplates(task) {
  return [detectSkillTemplate(task), detectDomainSkillTemplate(task)].filter(Boolean);
}

/**
 * Load a skill template from disk if it exists.
 * @param {string} skillName - Name of the skill template file (without .md)
 * @returns {Promise<string|null>} Template content or null
 */
export async function loadSkillTemplate(skillName) {
  const content = await tryReadFile(join(SKILLS_DIR, `${skillName}.md`));
  if (content) console.log(`🎯 Loaded skill template: ${skillName}`);
  return content;
}

/**
 * Load ordered templates as one prompt section, retaining the primary guidance
 * even when an optional domain template is unavailable on an older install.
 * @param {string[]} skillNames - Ordered skill template names
 * @param {(skillName: string) => Promise<string|null>} loadTemplate - Loader seam for tests
 * @returns {Promise<string|null>} Joined template content or null
 */
export async function loadSkillTemplates(skillNames, loadTemplate = loadSkillTemplate) {
  const templates = await Promise.all(skillNames.map((skillName) => (
    Promise.resolve(loadTemplate(skillName)).catch((err) => {
      console.log(`⚠️ Skill template load failed for ${skillName}: ${err.message}`);
      return null;
    })
  )));
  return templates.filter(Boolean).join('\n\n') || null;
}

// Nested agent-instruction discovery bounds (#3866). On-demand nested memory
// files are a Claude Code feature — an API-provider agent reads nothing
// natively, so PortOS has to splice them in itself or a subtree rule (including
// a data-loss guard) never reaches that class of agent. The walk is bounded on
// three axes so a repo that grows nested files can't silently balloon every
// agent prompt or turn one prompt build into a full-tree crawl.
const NESTED_AGENT_MD_MAX_DEPTH = 5;
const NESTED_AGENT_MD_MAX_FILES = 10;
const NESTED_AGENT_MD_MAX_DIRS = 2000;
// Dot-directories are skipped wholesale (covers `.git`), so these are the
// non-dot trees that are either vendored, generated, or runtime state. The list
// is deliberately polyglot: an agent workspace is any app PortOS manages, not
// just this repo, so a Rust `target/` or a Go `vendor/` would otherwise burn the
// directory budget on generated files.
const NESTED_AGENT_MD_SKIP_DIRS = new Set([
  'node_modules', 'data', 'data.reference', 'dist', 'build', 'coverage',
  'out', 'obj', 'bin', 'target', 'vendor', 'tmp', 'venv', 'Pods', '__pycache__',
]);

// Instruction filenames in preference order (#4852). `AGENTS.md` is the
// cross-vendor standard PortOS now ships; `CLAUDE.md` stays discoverable because
// a managed app may still carry only that name, and a plain rename would
// silently drop its context. A directory holding both contributes exactly ONE
// entry — otherwise this repo's four nested pairs would count as eight against
// NESTED_AGENT_MD_MAX_FILES and the budget would overflow without a signal.
const AGENT_INSTRUCTION_FILENAMES = [AGENT_INSTRUCTIONS_FILENAME, CLAUDE_BRIDGE_FILENAME];
const INSTRUCTION_SECTION_MAX_BYTES = 64 * 1024;
const SECTION_TRUNCATION_MARKER = `${TRUNCATED_TEXT_MARKER} remaining instruction files omitted\n`;
const renderInstructionEntry = (label, path, content) => `### ${label}\nSource: \`${path}\`\n\n${content}\n\n`;

/**
 * True for a bridge `CLAUDE.md` whose entire body is an `@AGENTS.md` import —
 * how PortOS and its scaffolders keep Claude Code (which has no configurable
 * memory filename) reading the shared file. It carries no content of its own, so
 * splicing it would add a useless one-line section to every agent prompt and
 * burn a slot against the file cap.
 * @param {string} content
 */
const isImportOnlyInstructionFile = (content) => {
  const lines = String(content)
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (!lines.every((line) => /^@\S+$/.test(line))) return false;
  return lines.some((line) => basename(line.slice(1)).toLowerCase() === 'agents.md');
};

/**
 * Read a bounded prefix plus one byte to detect overflow, following existing
 * instruction symlinks to regular files. Non-blocking open also avoids waiting
 * on a named pipe whose path happens to match an instruction filename.
 */
async function readInstructionPrefix(path, maxBytes) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function readInstructionFile(path, maxBytes) {
  const prefix = await readInstructionPrefix(path, maxBytes).catch(() => null);
  if (!prefix?.length) return null;
  const hasMore = prefix.length > maxBytes;
  // Leave an incomplete UTF-8 sequence off the end of a bounded prefix.
  const text = hasMore ? new StringDecoder('utf8').write(prefix) : prefix.toString('utf8');
  const content = text.trim();
  if (!hasMore && Buffer.byteLength(content) <= maxBytes) {
    if (basename(path) === CLAUDE_BRIDGE_FILENAME && isImportOnlyInstructionFile(content)) return null;
    return content || null;
  }

  // Re-encode to account for replacement characters from malformed input.
  const limit = maxBytes - Buffer.byteLength(TRUNCATED_TEXT_MARKER);
  const truncated = new StringDecoder('utf8').write(Buffer.from(content).subarray(0, limit));
  return truncated.trimEnd() + TRUNCATED_TEXT_MARKER;
}

/**
 * Collect nested per-directory instruction files (the workspace root is excluded
 * — its caller reads it separately and must keep it first). Depth-first in
 * lexicographic order, so the result is deterministic and prompt caching stays
 * stable across builds.
 * @param {string} workspaceDir
 * @returns {Promise<Array<{ rel: string, content: string }>>} e.g. `[{ rel: 'server/AGENTS.md', … }]`
 */
async function findNestedAgentInstructionFiles(workspaceDir) {
  const found = [];
  let dirsVisited = 0;

  const walk = async (dir, relDir, depth) => {
    if (found.length >= NESTED_AGENT_MD_MAX_FILES) return;
    if (depth > NESTED_AGENT_MD_MAX_DEPTH) return;
    if (dirsVisited >= NESTED_AGENT_MD_MAX_DIRS) return;
    dirsVisited += 1;

    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    // A nested directory carrying its own `.git` is a submodule or vendored
    // checkout (`lib/slashdo` here) — its instructions are that project's, not
    // this workspace's. Detected structurally rather than by an allowlist of
    // paths, which would silently stop matching the moment the workspace root is
    // something other than this repo's root.
    if (depth > 0 && entries.some((entry) => entry.name === '.git')) return;
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const subdirs = [];
    const instructionNames = new Set();
    for (const entry of sorted) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        if (NESTED_AGENT_MD_SKIP_DIRS.has(entry.name)) continue;
        subdirs.push({ path: join(dir, entry.name), rel });
        // Symlinked directories are deliberately NOT followed — a link back up
        // the tree would loop, and the depth cap alone wouldn't make the result
        // meaningful. A symlinked instruction *file* is still read (below).
      } else if (AGENT_INSTRUCTION_FILENAMES.includes(entry.name)) {
        instructionNames.add(entry.name);
      }
    }

    // One entry per directory. Content is read here rather than by the caller so
    // an import-only bridge can be dropped before it consumes a slot against the
    // file cap — filtering after the walk would let a directory of bridges push
    // real instructions out of the budget.
    if (relDir) {
      for (const name of AGENT_INSTRUCTION_FILENAMES) {
        if (!instructionNames.has(name)) continue;
        const content = await readInstructionFile(join(dir, name), NESTED_INSTRUCTION_MAX_BYTES);
        if (!content) continue;
        found.push({ rel: `${relDir}/${name}`, content });
        break;
      }
      if (found.length >= NESTED_AGENT_MD_MAX_FILES) return;
    }

    for (const sub of subdirs) {
      if (found.length >= NESTED_AGENT_MD_MAX_FILES) return;
      await walk(sub.path, sub.rel, depth + 1);
    }
  };

  await walk(workspaceDir, '', 0);
  return found;
}

/**
 * Render workspace instructions for HTTP API providers. Claude Code owns
 * discovery of its user-global configuration in its native CLI and TUI modes.
 * Workspace rules remain ordered from root to more specific directories.
 */
export async function getAgentInstructionsContext(workspaceDir) {
  const entries = [];

  for (const name of AGENT_INSTRUCTION_FILENAMES) {
    const path = join(workspaceDir, name);
    const content = await readInstructionFile(path, ROOT_INSTRUCTION_MAX_BYTES);
    if (content) {
      entries.push(renderInstructionEntry('Project Instructions', path, content));
      break;
    }
  }
  for (const { rel, content } of await findNestedAgentInstructionFiles(workspaceDir)) {
    entries.push(renderInstructionEntry(`Project Instructions (${rel})`, join(workspaceDir, rel), content));
  }
  if (!entries.length) return null;

  const header = '## Agent Instructions\n\nThe following instructions must be followed when working on this task:\n\n';
  const section = header + entries.join('');
  if (Buffer.byteLength(section) <= INSTRUCTION_SECTION_MAX_BYTES) return section;

  let bytesRemaining = INSTRUCTION_SECTION_MAX_BYTES - Buffer.byteLength(header + SECTION_TRUNCATION_MARKER);
  let result = header;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(entry);
    if (bytes > bytesRemaining) break;
    result += entry;
    bytesRemaining -= bytes;
  }
  return result + SECTION_TRUNCATION_MARKER;
}
