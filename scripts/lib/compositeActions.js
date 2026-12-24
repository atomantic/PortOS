/**
 * Builtins-only GitHub composite action YAML parser and shell-block extractor.
 *
 * Used by shellcheck, the CI impact planner, pregate, and repository guards.
 */
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const COMPOSITE_ACTION_FILE_RE = /^\.github\/actions\/[^/]+\/action\.ya?ml$/;
export const YAML_FILE_RE = /\.ya?ml$/i;

const BLOCK_SCALAR_RE = /^([|>])([+-]?\d*|\d*[+-]?)(?:\s+#.*)?$/;
const INPUT_REF_RE = /(?<![A-Za-z0-9_.-])inputs\.([A-Za-z_][A-Za-z0-9_-]*)/g;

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

function indentOf(line) {
  let i = 0;
  while (i < line.length && line[i] === ' ') i += 1;
  return i;
}

function stripInlineCommentAndQuotes(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith("'") && trimmed.length >= 2) {
    const end = trimmed.indexOf("'", 1);
    if (end !== -1) return trimmed.slice(1, end);
  }
  if (trimmed.startsWith('"') && trimmed.length >= 2) {
    const end = trimmed.indexOf('"', 1);
    if (end !== -1) return trimmed.slice(1, end);
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function stripYamlScalarQuotes(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    || (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseKeyLine(text) {
  const match = text.match(/^(['"]?)([A-Za-z0-9_.-]+)\1\s*:(?:\s+(.*))?$/);
  if (!match) return null;
  return { key: match[2], rest: match[3] ?? '' };
}

function collectInputRefs(lines, startLine) {
  const refs = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    for (const match of lines[i].matchAll(INPUT_REF_RE)) {
      refs.push({ name: match[1], line: startLine + i });
    }
  }
  return refs;
}

function parseStepBlock(stepLines, startLine, index) {
  const stepIndent = indentOf(stepLines[0]);
  // Normalize the leading `- ` on the first line so its key aligns with sibling step keys.
  const normalized = stepLines.map((line, i) => {
    if (i !== 0) return line;
    return `${' '.repeat(stepIndent)}  ${line.slice(stepIndent + 2)}`;
  });

  const step = {
    index,
    startLine,
    name: null,
    id: null,
    uses: null,
    shell: null,
    shellLine: null,
    run: null,
    inputRefs: collectInputRefs(stepLines, startLine),
  };

  let propIndent = null;
  let i = 0;
  while (i < normalized.length) {
    const line = normalized[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const indent = indentOf(line);
    if (propIndent === null) propIndent = indent;
    if (indent !== propIndent) {
      i += 1;
      continue;
    }
    const parsed = parseKeyLine(trimmed);
    if (!parsed) {
      i += 1;
      continue;
    }
    const { key, rest } = parsed;
    const lineNo = startLine + i;

    if (key === 'name') {
      step.name = stripInlineCommentAndQuotes(rest);
      i += 1;
      continue;
    }
    if (key === 'id') {
      step.id = stripInlineCommentAndQuotes(rest);
      i += 1;
      continue;
    }
    if (key === 'uses') {
      step.uses = stripInlineCommentAndQuotes(rest);
      i += 1;
      continue;
    }
    if (key === 'shell') {
      step.shell = stripInlineCommentAndQuotes(rest);
      step.shellLine = lineNo;
      i += 1;
      continue;
    }
    if (key === 'run') {
      const blockMatch = rest.trim().match(BLOCK_SCALAR_RE);
      if (blockMatch) {
        const explicitIndentMatch = blockMatch[2].match(/\d+/);
        const explicitIndent = explicitIndentMatch ? Number(explicitIndentMatch[0]) : null;
        const bodyLines = [];
        const bodyStartLine = lineNo + 1;
        i += 1;
        while (i < normalized.length) {
          const next = normalized[i];
          if (next.trim() === '') {
            bodyLines.push('');
            i += 1;
            continue;
          }
          if (indentOf(next) <= propIndent) break;
          bodyLines.push(next);
          i += 1;
        }
        // Trim trailing empty lines that belong to inter-step spacing.
        while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') {
          bodyLines.pop();
        }
        const firstNonEmpty = bodyLines.find((l) => l.trim() !== '');
        const contentIndent = explicitIndent !== null
          ? propIndent + explicitIndent
          : (firstNonEmpty ? indentOf(firstNonEmpty) : propIndent + 2);
        const dedented = bodyLines.map((l) => (l === '' ? '' : l.slice(Math.min(contentIndent, indentOf(l)))));
        step.run = {
          content: dedented.join('\n'),
          startLine: bodyStartLine,
          isBlock: true,
        };
        continue;
      }
      step.run = {
        content: stripYamlScalarQuotes(rest),
        startLine: lineNo,
        isBlock: false,
      };
      i += 1;
      continue;
    }

    i += 1;
  }

  return step;
}

/**
 * Parse a GitHub composite action YAML string into declared `inputs`,
 * `runs.using`, and `runs.steps` with 1-based line numbers.
 */
export function parseCompositeAction(yamlText) {
  const lines = String(yamlText ?? '').replace(/\r\n/g, '\n').split('\n');
  const inputs = new Set();
  let using = null;
  let usingLine = null;
  const steps = [];

  let section = null;
  let inputChildIndent = null;
  let runsChildIndent = null;
  let inSteps = false;
  let stepsIndent = -1;
  let stepIndent = -1;
  let currentStep = null;

  const flushStep = () => {
    if (!currentStep) return;
    steps.push(parseStepBlock(currentStep.lines, currentStep.startLine, steps.length));
    currentStep = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = indentOf(line);

    if (inSteps) {
      if (!trimmed || trimmed.startsWith('#')) {
        if (currentStep) currentStep.lines.push(line);
        continue;
      }
      if (stepIndent === -1) {
        if (indent >= stepsIndent && trimmed.startsWith('- ')) {
          stepIndent = indent;
          currentStep = { startLine: i + 1, lines: [line] };
          continue;
        }
        inSteps = false;
      } else if (indent < stepIndent) {
        flushStep();
        inSteps = false;
        stepIndent = -1;
      } else if (indent === stepIndent && trimmed.startsWith('- ')) {
        flushStep();
        currentStep = { startLine: i + 1, lines: [line] };
        continue;
      } else {
        currentStep.lines.push(line);
        continue;
      }
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    if (indent === 0) {
      const top = parseKeyLine(trimmed);
      section = top ? top.key : null;
      inputChildIndent = null;
      runsChildIndent = null;
      continue;
    }

    if (section === 'inputs') {
      if (inputChildIndent === null) inputChildIndent = indent;
      if (indent === inputChildIndent) {
        const parsed = parseKeyLine(trimmed);
        if (parsed) inputs.add(parsed.key);
      }
      continue;
    }

    if (section === 'runs') {
      if (runsChildIndent === null) runsChildIndent = indent;
      if (indent === runsChildIndent) {
        const parsed = parseKeyLine(trimmed);
        if (parsed?.key === 'using') {
          using = stripInlineCommentAndQuotes(parsed.rest);
          usingLine = i + 1;
        } else if (parsed?.key === 'steps') {
          inSteps = true;
          stepsIndent = indent;
          stepIndent = -1;
        }
      }
    }
  }

  flushStep();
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
 * the original composite action path and 1-based line number.
 */
export function remapShellcheckOutput(output, entries) {
  let remapped = String(output ?? '');
  for (const entry of entries) {
    const escaped = escapeRegExp(entry.tempPath);
    const mapLine = (lineStr) => {
      const tempLine = Number(lineStr);
      return entry.startLine + Math.max(0, tempLine - 1 - entry.lineOffset);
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
