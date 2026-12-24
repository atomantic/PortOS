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
