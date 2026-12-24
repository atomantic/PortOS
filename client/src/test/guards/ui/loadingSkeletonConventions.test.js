/**
 * Rule: Top-level page loading guards must render `PageSkeleton`; every `PageSkeleton`/`TabSkeleton`
 * preset must supply a specific `label`; hub tab files (`client/src/components/**\/tabs/*.jsx`) must
 * use skeleton components in loading guards and avoid bare `Loading...` text outside the ratcheted
 * legacy allowlists (#2843, #5659).
 * Fix: Use `PageSkeleton` or a shared preset from `client/src/components/ui/TabSkeleton.jsx` with a
 * descriptive `label`, and remove migrated tabs from the legacy allowlists below.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test `.jsx` files under `client/src/pages/` and
 *     `client/src/components/**\/tabs/`.
 */

import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { trackedJsxFiles } from '../../trackedFiles.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');

const PAGE_LOADING_GUARD = /^ {2}if \((?:loading|isLoading)\b[^)]*\)\s*(\{)?/;
const TAB_LOADING_GUARD = /^ {2}if \((?:loading|isLoading|\w+State === 'loading')\b[^)]*\)\s*(\{)?/;
const SKELETON_COMPONENT_PATTERN = /(?:PageSkeleton|TabSkeleton|StackedCardsSkeleton|CardGridSkeleton|SplitPaneSkeleton|SkeletonRegion|SkeletonCard|SkeletonRows|SkeletonBlock|SkeletonLines)/;
const BARE_LOADING_TEXT_PATTERN = />\s*Loading\b[^<{]*</;
const SKELETON_PRESET_TAG = /<(?:PageSkeleton|TabSkeleton|StackedCardsSkeleton|CardGridSkeleton|SplitPaneSkeleton)\b[\s\S]*?\/?>/g;

// Ratcheted allowlists for legacy unmigrated hub tabs under `components/**/tabs/*.jsx`.
// New tabs must use skeleton presets; migrating a legacy tab requires removing it here
// so the unmigrated set only ever shrinks.
const LEGACY_TAB_LOADING_GUARD_ALLOWLIST = new Set([
  'apps/tabs/AutomationTab.jsx',
  'apps/tabs/DocumentsTab.jsx',
  'apps/tabs/GsdTab.jsx',
  'apps/tabs/IssuesTab.jsx',
  'apps/tabs/NodeRuntimePanel.jsx',
  'apps/tabs/ProcessesTab.jsx',
  'apps/tabs/SubmodulesTab.jsx',
  'apps/tabs/UpdateTab.jsx',
  'brain/tabs/BrainGraph.jsx',
  'brain/tabs/ConfigTab.jsx',
  'brain/tabs/LinksTab.jsx',
  'brain/tabs/NotesTab.jsx',
  'brain/tabs/QuestionTab.jsx',
  'brain/tabs/SpotifyTab.jsx',
  'brain/tabs/TrustTab.jsx',
  'brain/tabs/YoutubeTab.jsx',
  'cos/tabs/BriefingTab.jsx',
  'cos/tabs/DigestTab.jsx',
  'cos/tabs/MemoryGraph.jsx',
  'cos/tabs/RunEventsTab.jsx',
  'digital-twin/tabs/AutobiographyTab.jsx',
  'digital-twin/tabs/AvatarBioTab.jsx',
  'digital-twin/tabs/EnrichTab.jsx',
  'digital-twin/tabs/ExportTab.jsx',
  'digital-twin/tabs/IdentityTab.jsx',
  'digital-twin/tabs/LegacyExportTab.jsx',
  'digital-twin/tabs/PersonalityTab.jsx',
  'digital-twin/tabs/PersonasTab.jsx',
  'digital-twin/tabs/TasteTab.jsx',
  'digital-twin/tabs/TestTab.jsx',
  'digital-twin/tabs/TimeCapsuleTab.jsx',
  'digital-twin/tabs/TwinEvaluationSuitePanel.jsx',
  'meatspace/tabs/AgeTab.jsx',
  'meatspace/tabs/AlcoholTab.jsx',
  'meatspace/tabs/BloodTab.jsx',
  'meatspace/tabs/CalendarTab.jsx',
  'meatspace/tabs/ExportTab.jsx',
  'meatspace/tabs/GenomeTab.jsx',
  'meatspace/tabs/LifestyleTab.jsx',
  'meatspace/tabs/NicotineTab.jsx',
  'wiki/tabs/GraphTab.jsx',
  'wiki/tabs/LogTab.jsx',
]);

const LEGACY_TAB_BARE_LOADING_TEXT_ALLOWLIST = new Set([
  'apps/tabs/CustomTasksSection.jsx',
  'apps/tabs/GitRecoveryAction.jsx',
  'apps/tabs/JiraTab.jsx',
  'brain/tabs/ThreadsTab.jsx',
  'cos/tabs/AgentPromptDrawer.jsx',
  'cos/tabs/AgentTranscriptPanel.jsx',
  'cos/tabs/AgentsTab.jsx',
  'cos/tabs/GsdProjectCard.jsx',
  'cos/tabs/MemoryEditModal.jsx',
  'cos/tabs/MemoryHistory.jsx',
  'cos/tabs/TeachRunSkill.jsx',
  'meatspace/tabs/HealthTab.jsx',
  'meatspace/tabs/PostTab.jsx',
  'wiki/tabs/BrowseTab.jsx',
]);

// Reading the source (rather than rendering all ~50 pages and tabs) is deliberate:
// it covers every page/tab including ones whose render harness would need a bespoke
// mock, and it keeps working as files are added.
function extractGuardBodies(source, guardPattern) {
  const lines = source.split('\n');
  const bodies = [];
  lines.forEach((line, i) => {
    const match = guardPattern.exec(line);
    if (!match) return;
    if (match[1]) {
      // Braced block: consume until the brace depth returns to zero.
      let depth = 0;
      const block = [];
      for (let j = i; j < lines.length; j += 1) {
        block.push(lines[j]);
        depth += (lines[j].match(/\{/g) || []).length - (lines[j].match(/\}/g) || []).length;
        if (j > i && depth <= 0) break;
      }
      bodies.push({ line: i + 1, body: block.join('\n') });
      return;
    }
    // Single-expression guard: consume until the statement terminates.
    const block = [lines[i]];
    for (let j = i + 1; !block[block.length - 1].trimEnd().endsWith(';') && j < lines.length; j += 1) {
      block.push(lines[j]);
    }
    bodies.push({ line: i + 1, body: block.join('\n') });
  });
  return bodies;
}

const trackedJsx = trackedJsxFiles(CLIENT_ROOT);

const pageFiles = trackedJsx
  .filter((f) => /^src\/pages\/[^/]+\.jsx$/.test(f) && !f.includes('.testFixtures.'))
  .sort();

const tabFiles = trackedJsx
  .filter((f) => /^src\/components\/.+\/tabs\/[^/]+\.jsx$/.test(f) && !f.includes('.testFixtures.'))
  .sort();

const tabRelPath = (file) => file.slice('src/components/'.length);

describe('page and tab loading states reserve their layout', () => {
  it('renders PageSkeleton from every top-level loading guard', () => {
    const offenders = [];
    pageFiles.forEach((file) => {
      const source = readText(join(CLIENT_ROOT, file));
      extractGuardBodies(source, PAGE_LOADING_GUARD).forEach(({ line, body }) => {
        // `return null` / bare `return` render nothing at all, so there is no
        // chrome to reflow — they are not skeleton candidates.
        if (/return\s*(null)?\s*;/.test(body) && !body.includes('<')) return;
        if (!body.includes('PageSkeleton')) offenders.push(`${file.slice('src/pages/'.length)}:${line}`);
      });
    });
    // A bare `<div>Loading…</div>` exposes no `status` role and reserves no
    // layout, so the header/tabs pop in and shove the viewport down.
    expect(offenders).toEqual([]);
  });

  it('gives every PageSkeleton and TabSkeleton preset a specific label, never the bare default', () => {
    const offenders = [];
    const checkSource = (labelPrefix, source) => {
      const calls = source.match(SKELETON_PRESET_TAG) || [];
      calls.forEach((call) => {
        const literal = /label="([^"]*)"/.exec(call);
        const template = /label=\{`([^`]+)`\}/.exec(call);
        const text = (literal?.[1] ?? template?.[1] ?? '').trim();
        if (!text || text === 'Loading') offenders.push(`${labelPrefix}: ${call.split('\n')[0]}`);
      });
    };
    pageFiles.forEach((file) => checkSource(file.slice('src/pages/'.length), readText(join(CLIENT_ROOT, file))));
    tabFiles.forEach((file) => checkSource(tabRelPath(file), readText(join(CLIENT_ROOT, file))));
    expect(offenders).toEqual([]);
  });

  it('ratchets full-view loading guards in hub tabs so new tabs must use skeletons', () => {
    const filesWithLegacyGuards = new Set();
    tabFiles.forEach((file) => {
      const source = readText(join(CLIENT_ROOT, file));
      extractGuardBodies(source, TAB_LOADING_GUARD).forEach(({ body }) => {
        if (/return\s*(null)?\s*;/.test(body) && !body.includes('<')) return;
        if (!SKELETON_COMPONENT_PATTERN.test(body)) filesWithLegacyGuards.add(tabRelPath(file));
      });
    });

    const newOffenders = [...filesWithLegacyGuards].filter((f) => !LEGACY_TAB_LOADING_GUARD_ALLOWLIST.has(f)).sort();
    const staleAllowlist = [...LEGACY_TAB_LOADING_GUARD_ALLOWLIST].filter((f) => !filesWithLegacyGuards.has(f)).sort();
    expect(newOffenders).toEqual([]);
    expect(staleAllowlist).toEqual([]);
  });

  it('blocks bare loading strings in hub tab files outside the ratcheted legacy allowlist', () => {
    const filesWithBareText = new Set();
    tabFiles.forEach((file) => {
      const source = readText(join(CLIENT_ROOT, file));
      if (BARE_LOADING_TEXT_PATTERN.test(source)) filesWithBareText.add(tabRelPath(file));
    });

    const newOffenders = [...filesWithBareText].filter((f) => !LEGACY_TAB_BARE_LOADING_TEXT_ALLOWLIST.has(f)).sort();
    const staleAllowlist = [...LEGACY_TAB_BARE_LOADING_TEXT_ALLOWLIST].filter((f) => !filesWithBareText.has(f)).sort();
    expect(newOffenders).toEqual([]);
    expect(staleAllowlist).toEqual([]);
  });
});
