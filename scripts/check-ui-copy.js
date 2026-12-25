#!/usr/bin/env node
// Static UI copy guardrail: flags banned internal acronyms and developer jargon
// in user-facing JSX copy outside explicitly allowlisted developer/admin views.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BANNED_COPY_TERMS } from '../server/lib/ui/copyGlossary.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const repoRoot = join(import.meta.dirname, '..');

// Allowlisted developer / system-administration views that intentionally expose
// low-level transport, process manager, or schedule-syntax terms.
// Retired workspace/engine codenames (`CoS`, `Agent Ops`, `POST`, `MeatSpace`, `Jev`, `Laya-MLX`)
// have NO allowlist — all user-facing views must use canonical labels from `copyGlossary.js`.
export const UI_COPY_ALLOWLIST = {
  CoS: [],
  'Agent Ops': [],
  POST: [],
  MeatSpace: [],
  Jev: [],
  'Laya-MLX': [],
  TUI: [
    'client/src/pages/Shell.jsx',
    'client/src/components/shell/',
    'client/src/components/providers/',
    'client/src/components/cos/tabs/AgentCardBtw.jsx',
    'client/src/components/cos/tabs/AgentCardHeader.jsx',
    'client/src/components/cos/tabs/AgentRuntimeStatus.jsx',
    'client/src/components/settings/HardwareLlmRecommendation.jsx',
    'client/src/components/settings/LlamaServerCard.jsx',
    'client/src/components/settings/LocalLlmRuntimesView.jsx',
  ],
  PM2: [
    'client/src/components/apps/editAppTabs/PortsTlsTab.jsx',
    'client/src/components/settings/RuntimeServersCard.jsx',
    'client/src/pages/ProcessesPage.jsx',
    'client/src/components/settings/LlamaServerCard.jsx',
    'client/src/components/settings/LocalLlmRuntimesView.jsx',
    'client/src/components/settings/MaintenancePanel.jsx',
    'client/src/components/settings/MtplxServerCard.jsx',
    'client/src/components/settings/SlotstreamServerCard.jsx',
  ],
  cron: [
    'client/src/components/CronSchedulePicker.jsx',
  ],
  LLM: [
    'client/src/components/apps/tabs/AutoUpdatePanel.jsx',
    'client/src/components/apps/tabs/OverviewTab.jsx',
    'client/src/components/codeAnimation/GenerationOutputSection.jsx',
    'client/src/components/cos/tabs/schedule/MusicVideoAutopilotSettings.jsx',
    'client/src/components/cos/tabs/schedule/TaskPerpetualFields.jsx',
    'client/src/components/dashboard/ActiveProcessingWidget.jsx',
    'client/src/components/digital-twin/tabs/ExportTab.jsx',
    'client/src/components/digital-twin/tabs/OverviewTab.jsx',
    'client/src/components/digital-twin/tabs/PersonalityTab.jsx',
    'client/src/components/importer/ArcReviewSection.jsx',
    'client/src/components/importer/IntakeForm.jsx',
    'client/src/components/importer/IssuesReviewSection.jsx',
    'client/src/components/importer/StructureChooser.jsx',
    'client/src/components/instances/PeerSyncSecretEditor.jsx',
    'client/src/components/meatspace/post/PostDrillConfig.jsx',
    'client/src/components/moodBoard/MoodBoardGeneratePanel.jsx',
    'client/src/components/musicVideo/AutonomousStartDrawer.jsx',
    'client/src/components/musicVideo/AutopilotPanel.jsx',
    'client/src/components/musicVideo/MusicVideoLlmPicker.jsx',
    'client/src/components/musicVideo/MusicVideoLlmStagesPicker.jsx',
    'client/src/components/pipeline/AutopilotMilestones.jsx',
    'client/src/components/pipeline/AutopilotStageQualitySections.jsx',
    'client/src/components/pipeline/ReaderPanelView.jsx',
    'client/src/components/pipeline/arcCanvas/ArcHeader.jsx',
    'client/src/components/pipeline/arcCanvas/EditorialRoadmapPanel.jsx',
    'client/src/components/pipeline/arcCanvas/SeasonActions.jsx',
    'client/src/components/pipeline/arcCanvas/VerifyResults.jsx',
    'client/src/components/pipeline/arcCanvas/VolumeCoversPanel.jsx',
    'client/src/components/pipeline/editorial/CheckKindBadge.jsx',
    'client/src/components/pipeline/editorial/EditorialCustomCheckForm.jsx',
    'client/src/components/pipeline/series/BibleSidebar.jsx',
    'client/src/components/pipeline/stages/ComicPagesStage.jsx',
    'client/src/components/pipeline/stages/ComicScriptStage.jsx',
    'client/src/components/pipeline/stages/EpisodeVideoStage.jsx',
    'client/src/components/pipeline/stages/IdeaStage.jsx',
    'client/src/components/pipeline/stages/StoryboardsStage.jsx',
    'client/src/components/pipeline/stages/VisualGenSettings.jsx',
    'client/src/components/providers/FleetHostSetup.jsx',
    'client/src/components/settings/ApiAccessTab.jsx',
    'client/src/components/settings/LocalLlmBackendCard.jsx',
    'client/src/components/settings/LocalLlmRuntimesView.jsx',
    'client/src/components/settings/VoiceTab.jsx',
    'client/src/components/settings/voice/VoiceFastPathSection.jsx',
    'client/src/components/settings/voice/VoiceLlmSection.jsx',
    'client/src/components/storyboards/PanelMakeTab.jsx',
    'client/src/components/universe/CharacterDetailEditor.jsx',
    'client/src/components/universe/UniverseCanonSection.jsx',
    'client/src/components/universeBuilder/UniverseBibleTab.jsx',
    'client/src/components/universeBuilder/UniverseCategoryEditor.jsx',
    'client/src/components/universeBuilder/UniverseTrunkPanels.jsx',
    'client/src/components/voice/AvatarChannelsPanel.jsx',
    'client/src/components/voice/ChannelAgentEditor.jsx',
    'client/src/components/voice/ChannelBrainPicker.jsx',
    'client/src/components/voice/SatPhoneControls.jsx',
    'client/src/components/voice/VoiceLlmFields.jsx',
    'client/src/components/voice/VoiceLlmQuickPicker.jsx',
    'client/src/components/writers-room/StagePromptModelPicker.jsx',
    'client/src/components/writers-room/StoryboardBoardsBanners.jsx',
    'client/src/components/writers-room/StoryboardConfigTab.jsx',
    'client/src/pages/CatalogIngest.jsx',
    'client/src/pages/CreateApp.jsx',
    'client/src/pages/Importer.jsx',
    'client/src/pages/LocalLlmPlayground.jsx',
    'client/src/pages/PipelineSeriesRoadmap.jsx',
  ],
  TTS: [
    'client/src/components/settings/VoiceTab.jsx',
    'client/src/components/universe/CharacterDetailEditor.jsx',
    'client/src/components/voice/SatPhoneControls.jsx',
    'client/src/pages/PipelineManuscriptEditor.jsx',
  ],
  STT: [
    'client/src/components/settings/VoiceTab.jsx',
    'client/src/components/settings/voice/VoiceFastPathSection.jsx',
    'client/src/components/voice/SatPhoneControls.jsx',
  ],
  RawDataPath: [
    'client/src/components/brain/tabs/ImportTab.jsx',
    'client/src/components/cos/MiniCharacterCoSAvatar.jsx',
    'client/src/components/cos/MuseCoSAvatar.jsx',
    'client/src/components/moodBoard/MoodBoardAddPanel.jsx',
    'client/src/components/musicVideo/blender/BlenderWorkspace.jsx',
    'client/src/components/settings/BackupExclusionsSection.jsx',
    'client/src/components/settings/MtplxServerCard.jsx',
  ],
};

export const BANNED_UI_TERMS = Object.entries(BANNED_COPY_TERMS).map(([name, def]) => ({
  name,
  pattern: def.pattern,
  suggestion: def.suggestion,
  replacement: def.replacement,
}));

// Attributes and code contexts whose string values are internal identifiers, routes,
// HTTP methods, or protocol comparisons rather than user-facing copy.
const NON_COPY_ATTR_RE = /\b(?:value|id|htmlFor|name|key|className|to|href|type|role|data-[a-z0-9-]+|src|altKey|event|action|method)\s*=\s*\{?\s*$/;
const COMPARISON_RE = /(?:===|!==|==|!=)\s*$/;
const IMPORT_EXPORT_RE = /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b)/;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*$/;
const HTTP_METHOD_STRING_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const ROUTE_OR_CODE_STRING_RE = /^(?:\.\.?\/[^\s]*|\/[a-z0-9/_:.-]*|[a-z]+:[a-z0-9_:-]+|[a-z0-9-]+(?:\/:[a-z0-9_-]+)+|[a-z0-9]+-[a-z0-9-]+|cron|meatspace)$/i;
// Pure `/data/...` asset URLs constructed in JS template literals (e.g. `` `/data/images/${id}` ``)
// after `${...}` placeholders are replaced with spaces.
const PURE_DATA_URL_TEMPLATE_RE = /^\/data\/[a-z0-9_./\s-]+$/i;

export function isAllowlisted(repoPath, termName) {
  const normalized = repoPath.replaceAll('\\', '/');
  const entries = UI_COPY_ALLOWLIST[termName] || [];
  return entries.some((entry) => (entry.endsWith('/') ? normalized.startsWith(entry) : normalized === entry));
}

/**
 * Strip JS line comments (`//...`) and block/JSX comments (`/*...* /`, `{/*...* /}`)
 * while preserving newlines so reported line numbers stay exact.
 */
function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    // Preserve single-line JS string literals so `https://...` isn't treated as a comment,
    // but never let a stray apostrophe in JSX text (e.g. `don't`) span past a newline.
    if (ch === "'" || ch === '"') {
      const quote = ch;
      // Look ahead on the same line for a matching closing quote; if none, it's prose (e.g. `don't`).
      let j = i + 1;
      let closed = false;
      while (j < n && source[j] !== '\n') {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { closed = true; break; }
        j += 1;
      }
      if (closed) {
        out += source.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extract candidate user-facing text segments from a JSX source file.
 * Inspects:
 *   1. String/template literals not in import/export, route paths, comparisons, or non-copy JSX props.
 *   2. Raw JSX text outside tags and JS expressions (between `>` and `<`).
 */
function extractUserCopySegments(source) {
  const cleaned = stripComments(source);
  const lines = cleaned.split(/\r?\n/);
  const segments = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNumber = idx + 1;
    const trimmed = line.trim();
    if (!trimmed || IMPORT_EXPORT_RE.test(trimmed)) continue;

    // 1. Check string literals and template chunks on this line.
    const stringRe = /(['"`])((?:\\.|(?!\1).)*)\1/g;
    let match;
    while ((match = stringRe.exec(line)) !== null) {
      const quote = match[1];
      const rawContent = match[2];
      const content = quote === '`' ? rawContent.replace(/\$\{[^{}]*\}/g, ' ') : rawContent;
      const trimmedContent = content.trim();
      const before = line.slice(0, match.index);
      if (NON_COPY_ATTR_RE.test(before)) continue;
      if (COMPARISON_RE.test(before)) continue;
      if (DYNAMIC_IMPORT_RE.test(before)) continue;
      if (HTTP_METHOD_STRING_RE.test(trimmedContent)) continue;
      if (ROUTE_OR_CODE_STRING_RE.test(trimmedContent)) continue;
      if (quote === '`' && rawContent.includes('${') && PURE_DATA_URL_TEMPLATE_RE.test(trimmedContent)) continue;
      // Ignore object property keys like `cron: { ... }` or `{ cron: value }`
      const after = line.slice(match.index + match[0].length).trimStart();
      if (after.startsWith(':') && !before.trimEnd().endsWith('?')) continue;
      if (trimmedContent) segments.push({ line: lineNumber, text: content });
    }

    // 2. Check JSX text content between `>` and `<`, plus trailing JSX text after `>`
    // on lines that mix inline tags with prose (e.g. `<code>...</code> is not on the CoS...`).
    const jsxTextRe = />([^<>{}]+)(?:<|\{|$)/g;
    while ((match = jsxTextRe.exec(line)) !== null) {
      const text = match[1].trim();
      // Skip arrow functions (`=> expr`) and comparison operators (`>=`, `>>`)
      if (match.index > 0 && (line[match.index - 1] === '=' || line[match.index - 1] === '>')) continue;
      if (text) segments.push({ line: lineNumber, text });
    }

    // 3. Standalone or expression-prefixed JSX text line (skip pure JS statements, calls, & comparisons).
    if (
      !/^(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|throw|try|catch|finally|export|import)\b/.test(trimmed)
      && !trimmed.startsWith('<')
      && !trimmed.includes('=>')
      && !trimmed.includes('`')
      && !/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)*\s*[:=(]/.test(trimmed)
      && !/^\[[^\]]+\]\s*:/.test(trimmed)
      && !/^[?:]\s*['"{[]/.test(trimmed)
    ) {
      // Strip inline JSX tags and `{...}` expressions to inspect plain text portions.
      const plain = trimmed
        .replace(/<\/?[A-Za-z][^>]*>/g, ' ')
        .replace(/\{[^{}]*\}/g, ' ')
        .trim();
      if (plain && !/(?:===|!==|==|!=)/.test(plain) && !/^[{}()[\];,.|&?:]+$/.test(plain)) {
        segments.push({ line: lineNumber, text: plain });
      }
    }
  }

  return segments;
}

export function checkUiCopySource(repoPath, source) {
  const normalized = repoPath.replaceAll('\\', '/');
  const violations = [];
  const seen = new Set();
  const segments = extractUserCopySegments(source);

  for (const segment of segments) {
    for (const rule of BANNED_UI_TERMS) {
      if (isAllowlisted(normalized, rule.name)) continue;
      if (!rule.pattern.test(segment.text)) continue;
      const dedupeKey = `${segment.line}:${rule.name}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      violations.push({
        file: normalized,
        line: segment.line,
        term: rule.name,
        suggestion: rule.suggestion,
        excerpt: segment.text.trim().slice(0, 120),
      });
    }
  }

  return violations;
}

function collectClientJsxFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectClientJsxFiles(full, out);
    } else if (entry.name.endsWith('.jsx') && !entry.name.endsWith('.test.jsx')) {
      out.push(full);
    }
  }
  return out;
}

export function selectUiCopyFiles(repoFiles) {
  return repoFiles
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /^client\/src\/.*\.jsx$/i.test(file) && !/\.test\.jsx$/i.test(file));
}

export function runUiCopyCheck({ rootDir = repoRoot, files = null } = {}) {
  const targets = files === null
    ? collectClientJsxFiles(join(rootDir, 'client', 'src')).map((abs) => relative(rootDir, abs).replaceAll('\\', '/'))
    : selectUiCopyFiles(files);

  const violations = [];
  for (const repoPath of targets) {
    const absPath = join(rootDir, repoPath);
    let source;
    try {
      source = readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }
    violations.push(...checkUiCopySource(repoPath, source));
  }
  return { checkedCount: targets.length, violations };
}

function main() {
  const cliFiles = process.argv.slice(2);
  const { checkedCount, violations } = runUiCopyCheck({
    rootDir: repoRoot,
    files: cliFiles.length > 0 ? cliFiles : null,
  });

  if (violations.length > 0) {
    console.error(`❌ UI copy check failed with ${violations.length} violation(s) across ${checkedCount} file(s):`);
    for (const v of violations) {
      console.error(`❌ UI copy: ${v.file}:${v.line} [${v.term}] ${v.suggestion} — "${v.excerpt}"`);
    }
    process.exit(1);
  }

  console.log(`✅ UI copy check passed (${checkedCount} JSX file(s) checked).`);
}

if (isDirectlyInvoked(import.meta.url)) main();
