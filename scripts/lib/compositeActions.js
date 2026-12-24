/**
 * Builtins-only GitHub composite action YAML parser and shell-block extractor.
 *
 * Uses the repository's owned YAML 1.2 CORE-schema loader (`server/lib/yamlLoad.js`)
 * with source-line tracking so block/flow mappings, detached sequence items,
 * folded/literal block scalars, and single/double-quoted scalars are decoded
 * faithfully and unsupported or malformed YAML fails closed with source lines.
 *
 * Used by shellcheck, the CI impact planner, pregate, and repository guards.
 */
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadYamlWithLocations } from '../../server/lib/yamlLoad.js';

export const COMPOSITE_ACTION_FILE_RE = /^\.github\/actions\/[^/]+\/action\.ya?ml$/;
export const YAML_FILE_RE = /\.ya?ml$/i;

const INPUT_REF_RE = /(?<![A-Za-z0-9_.-])inputs\.([A-Za-z_][A-Za-z0-9_-]*)/g;

const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';

function parseError(reason, line = 1) {
  return Object.assign(new Error(`${reason} (line ${line})`), { reason, line });
}

/**
 * Resolve a 0-based logical line index within a scalar's decoded content to its
 * 1-based starting YAML physical line (for folded scalars that join multiple
 * physical lines into one logical line, this points to the start of that line).
 */
export function resolveSourceLine(lineMap, fallbackLine, contentLineIndex) {
  if (Array.isArray(lineMap) && lineMap.length > 0) {
    const clamped = Math.max(0, Math.min(contentLineIndex, lineMap.length - 1));
    return lineMap[clamped];
  }
  return fallbackLine + Math.max(0, contentLineIndex);
}

/** True when a repo-relative path names a shared composite action file. */
export function isCompositeActionFile(relPath) {
  return COMPOSITE_ACTION_FILE_RE.test(relPath);
}

/** Repo-relative composite action paths from a list of repository files. */
export function selectCompositeActionFiles(repoFiles) {
  return repoFiles.filter((path) => COMPOSITE_ACTION_FILE_RE.test(path));
}

/** Discover `.github/actions/*\/action.ya?ml` files under `repoRoot` as sorted repo-relative paths. */
export function discoverCompositeActions(repoRoot) {
  const actionsDir = join(repoRoot, '.github', 'actions');
  let entries;
  try {
    entries = readdirSync(actionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subdir = join(actionsDir, entry.name);
    for (const child of readdirSync(subdir, { withFileTypes: true })) {
      if (child.isFile() && /^action\.ya?ml$/i.test(child.name)) {
        found.push(`.github/actions/${entry.name}/${child.name}`);
      }
    }
  }
  return found.sort();
}

function collectInputRefsFromString(text, lineMap, fallbackLine, refs) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    for (const match of lines[i].matchAll(INPUT_REF_RE)) {
      refs.push({ name: match[1], line: resolveSourceLine(lineMap, fallbackLine, i) });
    }
  }
}

function collectInputRefs(node, locations, fallbackLine, refs) {
  if (Array.isArray(node)) {
    const meta = locations.get(node);
    for (let i = 0; i < node.length; i += 1) {
      const item = node[i];
      const itemMeta = meta?.items[i];
      const itemLine = itemMeta?.line ?? fallbackLine;
      if (typeof item === 'string') {
        collectInputRefsFromString(item, itemMeta?.lineMap ?? null, itemLine, refs);
      } else if (item && typeof item === 'object') {
        collectInputRefs(item, locations, itemLine, refs);
      }
    }
    return;
  }
  if (!isPlainObject(node)) return;
  const meta = locations.get(node);
  for (const [key, val] of Object.entries(node)) {
    const entryMeta = meta?.keys.get(key);
    const valLine = entryMeta?.valueLine ?? entryMeta?.keyLine ?? fallbackLine;
    if (typeof val === 'string') {
      collectInputRefsFromString(val, entryMeta?.lineMap ?? null, valLine, refs);
    } else if (val && typeof val === 'object') {
      collectInputRefs(val, locations, valLine, refs);
    }
  }
}

function parseStep(rawStep, index, locations, fallbackLine) {
  if (!isPlainObject(rawStep)) {
    throw parseError(`step #${index + 1} must be a mapping`, fallbackLine);
  }
  const stepMeta = locations.get(rawStep);
  const startLine = stepMeta?.line ?? fallbackLine;
  const name = Object.hasOwn(rawStep, 'name') && rawStep.name !== null && rawStep.name !== undefined
    ? String(rawStep.name)
    : null;
  const id = Object.hasOwn(rawStep, 'id') && rawStep.id !== null && rawStep.id !== undefined
    ? String(rawStep.id)
    : null;
  const uses = Object.hasOwn(rawStep, 'uses') && rawStep.uses !== null && rawStep.uses !== undefined
    ? String(rawStep.uses)
    : null;
  const label = name ? `"${name}"` : `#${index + 1}`;

  let shell = null;
  let shellLine = null;
  if (Object.hasOwn(rawStep, 'shell')) {
    const shellMeta = stepMeta?.keys.get('shell');
    shellLine = shellMeta?.valueLine ?? shellMeta?.keyLine ?? startLine;
    if (typeof rawStep.shell !== 'string') {
      throw parseError(`step ${label} shell: must be a string`, shellLine);
    }
    shell = rawStep.shell;
  }

  let run = null;
  if (Object.hasOwn(rawStep, 'run')) {
    const runMeta = stepMeta?.keys.get('run');
    const runLine = runMeta?.valueLine ?? runMeta?.keyLine ?? startLine;
    if (typeof rawStep.run !== 'string') {
      throw parseError(`step ${label} run: must be a string`, runLine);
    }
    run = {
      content: rawStep.run,
      startLine: runLine,
      isBlock: Boolean(runMeta?.isBlock),
      lineMap: runMeta?.lineMap ?? [runLine],
    };
  }

  const inputRefs = [];
  collectInputRefs(rawStep, locations, startLine, inputRefs);

  return {
    index,
    startLine,
    name,
    id,
    uses,
    shell,
    shellLine,
    run,
    inputRefs,
  };
}

/**
 * Parse a GitHub composite action YAML string into declared `inputs`,
 * `runs.using`, and `runs.steps` with 1-based source line numbers.
 *
 * Throws an Error with `.line` on malformed YAML, unsupported YAML constructs
 * (anchors, aliases, tags, directives, explicit keys, multi-document streams),
 * or invalid action/step field types.
 */
export function parseCompositeAction(yamlText) {
  const { value: doc, locations } = loadYamlWithLocations(String(yamlText ?? ''));
  if (!isPlainObject(doc)) {
    throw parseError('composite action YAML must be a mapping', 1);
  }
  const docMeta = locations.get(doc);
  const inputs = new Set();

  if (Object.hasOwn(doc, 'inputs') && doc.inputs !== null && doc.inputs !== undefined) {
    const inputsMeta = docMeta?.keys.get('inputs');
    if (!isPlainObject(doc.inputs)) {
      throw parseError('inputs must be a mapping', inputsMeta?.valueLine ?? inputsMeta?.keyLine ?? 1);
    }
    for (const key of Object.keys(doc.inputs)) inputs.add(key);
  }

  let using = null;
  let usingLine = null;
  const steps = [];

  if (Object.hasOwn(doc, 'runs') && doc.runs !== null && doc.runs !== undefined) {
    const runsEntryMeta = docMeta?.keys.get('runs');
    const runsLine = runsEntryMeta?.valueLine ?? runsEntryMeta?.keyLine ?? 1;
    if (!isPlainObject(doc.runs)) {
      throw parseError('runs must be a mapping', runsLine);
    }
    const runsMeta = locations.get(doc.runs);
    if (Object.hasOwn(doc.runs, 'using')) {
      const usingMeta = runsMeta?.keys.get('using');
      usingLine = usingMeta?.valueLine ?? usingMeta?.keyLine ?? runsLine;
      using = doc.runs.using === null || doc.runs.using === undefined ? null : String(doc.runs.using);
    }
    if (Object.hasOwn(doc.runs, 'steps') && doc.runs.steps !== null && doc.runs.steps !== undefined) {
      const stepsEntryMeta = runsMeta?.keys.get('steps');
      const stepsLine = stepsEntryMeta?.valueLine ?? stepsEntryMeta?.keyLine ?? runsLine;
      if (!Array.isArray(doc.runs.steps)) {
        throw parseError('runs.steps must be a sequence', stepsLine);
      }
      const stepsMeta = locations.get(doc.runs.steps);
      for (let i = 0; i < doc.runs.steps.length; i += 1) {
        const itemLine = stepsMeta?.items[i]?.line ?? stepsLine;
        steps.push(parseStep(doc.runs.steps[i], i, locations, itemLine));
      }
    }
  }

  return { inputs, inputNames: [...inputs], using, usingLine, steps };
}

/** Return `'bash'` or `'sh'` when a step's `shell:` targets a POSIX shellcheck dialect, else `null`. */
export function shellDialect(shell) {
  if (!shell) return null;
  const trimmed = String(shell).trim();
  const match = trimmed.match(/^(bash|sh)(?:\s|$)/);
  return match ? match[1] : null;
}

/** Extract all `sh` and `bash` `run:` blocks from a composite action YAML string. */
export function extractShellBlocks(yamlText, sourcePath) {
  const { steps } = parseCompositeAction(yamlText);
  const blocks = [];
  for (const step of steps) {
    if (!step.run) continue;
    const dialect = shellDialect(step.shell);
    if (!dialect) continue;
    blocks.push({
      sourcePath,
      stepIndex: step.index,
      stepName: step.name,
      shell: step.shell,
      dialect,
      content: step.run.content,
      startLine: step.run.startLine,
      lineMap: step.run.lineMap,
    });
  }
  return blocks;
}

/**
 * Write extracted composite action shell blocks into `tempDir` with a shebang
 * line and return metadata for remapping shellcheck diagnostics back to source lines.
 */
export function writeExtractedShellBlocks(blocks, tempDir) {
  return blocks.map((block, index) => {
    const slug = block.sourcePath.replace(/[^A-Za-z0-9_.-]+/g, '_');
    const tempPath = join(tempDir, `${String(index).padStart(3, '0')}-${slug}.sh`);
    const shebang = block.dialect === 'sh' ? '#!/bin/sh\n' : '#!/usr/bin/env bash\n';
    const body = block.content.endsWith('\n') ? block.content : `${block.content}\n`;
    writeFileSync(tempPath, `${shebang}${body}`, 'utf8');
    return {
      tempPath,
      sourcePath: block.sourcePath,
      startLine: block.startLine,
      lineMap: block.lineMap ?? null,
      lineOffset: 1,
      stepIndex: block.stepIndex,
      stepName: block.stepName,
      dialect: block.dialect,
    };
  });
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite temporary file paths and line numbers in `shellcheck` output back to
 * the original composite action path and 1-based starting physical line number
 * of the corresponding decoded logical line.
 */
export function remapShellcheckOutput(output, entries) {
  let remapped = String(output ?? '');
  for (const entry of entries) {
    const escaped = escapeRegExp(entry.tempPath);
    const mapLine = (lineStr) => {
      const tempLine = Number(lineStr);
      const contentIndex = Math.max(0, tempLine - 1 - entry.lineOffset);
      return resolveSourceLine(entry.lineMap, entry.startLine, contentIndex);
    };
    remapped = remapped.replace(
      new RegExp(`In ${escaped} line (\\d+):`, 'g'),
      (_, lineStr) => `In ${entry.sourcePath} line ${mapLine(lineStr)}:`,
    );
    remapped = remapped.replace(
      new RegExp(`${escaped}:(\\d+):`, 'g'),
      (_, lineStr) => `${entry.sourcePath}:${mapLine(lineStr)}:`,
    );
  }
  return remapped;
}
