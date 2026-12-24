import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';

// A hoisted declaration, so the hoisted `vi.mock` factories below can reach it.
// Every exported FUNCTION resolves to a call that never settles, so the page
// stays in its first-paint state for the whole assertion; exported constants
// pass through untouched (a page that reads `PIPELINE_STAGES.includes(...)`
// during render would otherwise crash before it could paint anything).
function pendingModule(path) {
  return async () => {
    const actual = await vi.importActual(path);
    return Object.fromEntries(Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === 'function' ? vi.fn(() => new Promise(() => {})) : value,
    ]));
  };
}

vi.mock('../services/apiAgents.js', pendingModule('../services/apiAgents.js'));
vi.mock('../services/apiApps.js', pendingModule('../services/apiApps.js'));
vi.mock('../services/apiCore.js', pendingModule('../services/apiCore.js'));
vi.mock('../services/apiCatalog.js', pendingModule('../services/apiCatalog.js'));
vi.mock('../services/apiCatalogTypes.js', pendingModule('../services/apiCatalogTypes.js'));
vi.mock('../services/apiCreativeDirector.js', pendingModule('../services/apiCreativeDirector.js'));
vi.mock('../services/apiDigitalTwin.js', pendingModule('../services/apiDigitalTwin.js'));
vi.mock('../services/apiGoals.js', pendingModule('../services/apiGoals.js'));
vi.mock('../services/apiGSD.js', pendingModule('../services/apiGSD.js'));
vi.mock('../services/apiHealth.js', pendingModule('../services/apiHealth.js'));
vi.mock('../services/apiImageVideo.js', pendingModule('../services/apiImageVideo.js'));
vi.mock('../services/apiLocalLlm.js', pendingModule('../services/apiLocalLlm.js'));
vi.mock('../services/apiLoops.js', pendingModule('../services/apiLoops.js'));
vi.mock('../services/apiMeatspace.js', pendingModule('../services/apiMeatspace.js'));
vi.mock('../services/apiPipeline.js', pendingModule('../services/apiPipeline.js'));
vi.mock('../services/apiPrompts', pendingModule('../services/apiPrompts'));
vi.mock('../services/apiProviders', pendingModule('../services/apiProviders'));
// useInstanceFeatures reads apiSystem.js directly, not the barrel (#16562).
vi.mock('../services/apiSystem.js', pendingModule('../services/apiSystem.js'));
vi.mock('../services/apiUniverseBuilder.js', pendingModule('../services/apiUniverseBuilder.js'));
vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: false },
}));

const PAGES_DIR = dirname(fileURLToPath(import.meta.url));
const COMPONENTS_DIR = join(PAGES_DIR, '..', 'components');

// ---------------------------------------------------------------------------
// Structural guard — tree-wide, and the one that catches the actual regression
// this file exists for: a page's top-level `if (loading)` reverting to a bare
// `<div>Loading…</div>`, which exposes no `status` role and reserves no layout,
// so the header/tabs pop in and shove the viewport down (#2843, #5659).
// ---------------------------------------------------------------------------
const LOADING_GUARD = /^ {2}if \((?:loading|isLoading)\b[^)]*\)\s*(\{)?/;

// Reading the source (rather than rendering all ~50 pages) is deliberate: it
// covers every page including ones whose render harness would need a bespoke
// mock, and it keeps working as pages are added.
function loadingGuardBodies(source) {
  const lines = source.split('\n');
  const bodies = [];
  lines.forEach((line, i) => {
    const match = LOADING_GUARD.exec(line);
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

const pageFiles = readdirSync(PAGES_DIR)
  .filter((f) => f.endsWith('.jsx') && !f.includes('.test.'))
  .sort();

function collectTabFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTabFiles(full, rel));
    } else if (
      entry.name.endsWith('.jsx')
      && !entry.name.includes('.test.')
      && !entry.name.includes('.testFixtures.')
      && /(?:^|\/)tabs\/[^/]+\.jsx$/.test(rel)
    ) {
      out.push(rel);
    }
  }
  return out.sort();
}

const tabFiles = collectTabFiles(COMPONENTS_DIR);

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

function tabLoadingGuardBodies(source) {
  const lines = source.split('\n');
  const bodies = [];
  lines.forEach((line, i) => {
    const match = TAB_LOADING_GUARD.exec(line);
    if (!match) return;
    if (match[1]) {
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
    const block = [lines[i]];
    for (let j = i + 1; !block[block.length - 1].trimEnd().endsWith(';') && j < lines.length; j += 1) {
      block.push(lines[j]);
    }
    bodies.push({ line: i + 1, body: block.join('\n') });
  });
  return bodies;
}

describe('page loading states reserve their layout', () => {
  it('renders PageSkeleton from every top-level loading guard', () => {
    const offenders = [];
    pageFiles.forEach((file) => {
      const source = readFileSync(join(PAGES_DIR, file), 'utf8');
      loadingGuardBodies(source).forEach(({ line, body }) => {
        // `return null` / bare `return` render nothing at all, so there is no
        // chrome to reflow — they are not skeleton candidates.
        if (/return\s*(null)?\s*;/.test(body) && !body.includes('<')) return;
        if (!body.includes('PageSkeleton')) offenders.push(`${file}:${line}`);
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
    pageFiles.forEach((file) => checkSource(file, readFileSync(join(PAGES_DIR, file), 'utf8')));
    tabFiles.forEach((file) => checkSource(file, readFileSync(join(COMPONENTS_DIR, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('ratchets full-view loading guards in hub tabs so new tabs must use skeletons', () => {
    const filesWithLegacyGuards = new Set();
    tabFiles.forEach((file) => {
      const source = readFileSync(join(COMPONENTS_DIR, file), 'utf8');
      tabLoadingGuardBodies(source).forEach(({ body }) => {
        if (/return\s*(null)?\s*;/.test(body) && !body.includes('<')) return;
        if (!SKELETON_COMPONENT_PATTERN.test(body)) filesWithLegacyGuards.add(file);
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
      const source = readFileSync(join(COMPONENTS_DIR, file), 'utf8');
      if (BARE_LOADING_TEXT_PATTERN.test(source)) filesWithBareText.add(file);
    });

    const newOffenders = [...filesWithBareText].filter((f) => !LEGACY_TAB_BARE_LOADING_TEXT_ALLOWLIST.has(f)).sort();
    const staleAllowlist = [...LEGACY_TAB_BARE_LOADING_TEXT_ALLOWLIST].filter((f) => !filesWithBareText.has(f)).sort();
    expect(newOffenders).toEqual([]);
    expect(staleAllowlist).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Render guard — the pages converted in #5659, each mounted with its fetch
// still in flight. A bare text loader exposes no `status` role, so these fail
// loudly if one comes back.
// ---------------------------------------------------------------------------
const RENDERED = [
  ['ProcessesPage (AI Agents)', () => import('./ProcessesPage'), '/devtools/processes/agents', '/devtools/processes/agents', 'Scanning for AI agents'],
  ['AIProviders', () => import('./AIProviders'), '/ai', '/ai', 'Loading providers'],
  ['ApiExplorer (Catalog)', () => import('./ApiExplorer'), '/api-reference/:tab?', '/api-reference/catalog', 'Loading API catalog'],
  ['BrainScanReport', () => import('./BrainScanReport'), '/brain/links/:id/scan-report', '/brain/links/l1/scan-report', 'Loading scan report'],
  ['BlenderModelDetail', () => import('./BlenderModelDetail'), '/3d/blender/:id/:tab?', '/3d/blender/bmodel-1', 'Loading Blender model'],
  ['CatalogIngredient', () => import('./CatalogIngredient'), '/catalog/:type/:id', '/catalog/idea/i1', 'Loading ingredient'],
  ['CreativeDirector', () => import('./CreativeDirector'), '/creative-director', '/creative-director', 'Loading Creative Director projects'],
  ['DigitalTwin (DocumentsTab)', () => import('../components/digital-twin/tabs/DocumentsTab'), '/digital-twin/:tab', '/digital-twin/documents', 'Loading documents'],
  ['DigitalTwin (GoalsTab)', () => import('../components/digital-twin/tabs/GoalsTab'), '/digital-twin/:tab', '/digital-twin/goals', 'Loading goals'],
  ['Game', () => import('./Game'), '/game', '/game', 'Loading Game studio'],
  ['GsdTab', () => import('../components/cos/tabs/GsdTab'), '/cos/gsd', '/cos/gsd', 'Loading Get Stuff Done projects'],
  ['Insights (OverviewTab)', () => import('./Insights').then((m) => m.OverviewTab), '/insights/overview', '/insights/overview', 'Loading insights overview'],
  ['Instances', () => import('./Instances'), '/instances', '/instances', 'Loading instances'],
  ['JobsTab', () => import('../components/cos/tabs/JobsTab'), '/cos/jobs', '/cos/jobs', 'Loading system tasks'],
  ['Loops', () => import('./Loops'), '/loops', '/loops', 'Loading loops'],
  ['MeatSpace (OverviewTab)', () => import('../components/meatspace/tabs/OverviewTab'), '/meatspace/overview', '/meatspace/overview', 'Loading health overview'],
  ['Media3DDetail', () => import('./Media3DDetail'), '/3d/:id', '/3d/abc', 'Loading 3D model'],
  ['PipelineContinuityBible', () => import('./PipelineContinuityBible'), '/pipeline/series/:seriesId/continuity', '/pipeline/series/s1/continuity', 'Loading series continuity'],
  ['PipelineExport', () => import('./PipelineExport'), '/pipeline/series/:seriesId/export', '/pipeline/series/s1/export', 'Loading export options'],
  ['PipelineIssue', () => import('./PipelineIssue'), '/pipeline/issues/:issueId/:stageId', '/pipeline/issues/i1/outline', 'Loading pipeline issue'],
  ['PipelineManuscriptEditor', () => import('./PipelineManuscriptEditor'), '/pipeline/series/:seriesId/manuscript', '/pipeline/series/s1/manuscript', 'Loading manuscript'],
  ['PipelineReverseOutline', () => import('./PipelineReverseOutline'), '/pipeline/series/:seriesId/outline', '/pipeline/series/s1/outline', 'Loading reverse outline'],
  ['PipelineSeries', () => import('./PipelineSeries'), '/pipeline/series/:seriesId', '/pipeline/series/s1', 'Loading series'],
  ['PipelineSeriesRoadmap', () => import('./PipelineSeriesRoadmap'), '/pipeline/series/:seriesId/roadmap', '/pipeline/series/s1/roadmap', 'Loading reader map'],
  ['PipelineVoiceFingerprint', () => import('./PipelineVoiceFingerprint'), '/pipeline/series/:seriesId/voice', '/pipeline/series/s1/voice', 'Loading voice fingerprint'],
  ['PromptManager', () => import('./PromptManager'), '/prompts/:tab', '/prompts/stages', 'Loading prompts'],
  ['QuotaBurn', () => import('./QuotaBurn'), '/devtools/quota-burn', '/devtools/quota-burn', 'Loading burn plan'],
  ['RoundEditor', () => import('./RoundEditor'), '/rounds/:id', '/rounds/r1', 'Loading round'],
  ['ScheduleTab', () => import('../components/cos/tabs/ScheduleTab'), '/cos/schedule', '/cos/schedule', 'Loading task schedule'],
  ['Settings (GeneralTab)', () => import('./Settings'), '/settings/:tab?', '/settings/general', 'Loading general settings'],
  ['SongBookViewer', () => import('./SongBookViewer'), '/songbook/:id', '/songbook/s1', 'Loading song'],
  ['Templates', () => import('./Templates'), '/templates', '/templates', 'Loading app templates'],
  ['VideoTimelineEditor', () => import('./VideoTimelineEditor'), '/media/timeline/:projectId', '/media/timeline/p1', 'Loading timeline project'],
  ['WorkspaceContexts', () => import('./WorkspaceContexts'), '/workspace-contexts', '/workspace-contexts', 'Loading workspace projects'],
];

// Module loading is setup, not part of the first-paint interaction. Resolve it
// before tests so a timed-out import cannot mount into the next case.
const LOADED_PAGES = await Promise.all(RENDERED.map(async ([name, load, ...rest]) => {
  const mod = await load();
  return [name, mod.default || mod, ...rest];
}));

describe('converted pages announce a labelled busy region on first paint', () => {
  beforeEach(() => {
    // jsdom ships no `matchMedia`, and a page that reads one on mount throws
    // before it can paint its skeleton.
    window.matchMedia = vi.fn((query) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });

  // Mounted the way main.jsx mounts the app (a router object + RouterProvider),
  // so pages that guard unsaved edits with `useBlocker` run as in production.
  it.each(LOADED_PAGES)('%s', async (_name, Page, routePath, entry, label) => {
    const router = createMemoryRouter(
      [{ path: routePath, element: <Page /> }],
      { initialEntries: [entry] },
    );
    render(<RouterProvider router={router} />);
    // Settle the mount effects that fire before the (never-settling) fetch, so
    // the assertion isn't racing an act() warning.
    await act(async () => {});

    const status = screen.getAllByRole('status')[0];
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveAttribute('aria-label', label);
  });
});
