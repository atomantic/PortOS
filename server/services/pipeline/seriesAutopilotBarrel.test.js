import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mockNoPeerSync, mockNoPeers } from '../../lib/mockPathsDataRoot.js';

// seriesAutopilot pulls in the pipeline + universe graph transitively; stub the
// peer fan-out the way the main autopilot suites do so this pure import-shape
// test stays hermetic.
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

const barrel = await import('./seriesAutopilot.js');

const HERE = import.meta.dirname;
const BARREL_SRC = readFileSync(join(HERE, 'seriesAutopilot.js'), 'utf8');

const importSource = (relPath) => import(/* @vite-ignore */ pathToFileURL(join(HERE, relPath)).href);

const PUBLIC_EXPORTS = [
  ['seriesAutopilot/state.js', ['AUTOPILOT_TERMINAL_TYPES', 'autopilotEvents']],
  ['seriesAutopilot/config.js', [
    'MAX_ARC_VERIFY_ROUNDS', 'MAX_BEAT_CONTINUITY_ROUNDS', 'MAX_CHILD_RETRIES',
    'MAX_EDITORIAL_ROUNDS', 'MAX_FOUNDATION_ROUNDS', 'resolveAutopilotCheckPauseThreshold',
    'resolveAutopilotFoundationGate', 'resolveAutopilotFoundationThreshold',
    'resolveAutopilotNotifyOnPause', 'resolveAutopilotProduceTeaser',
    'resolveAutopilotReadinessGate', 'resolveAutopilotRevision',
    'resolveAutopilotRounds', 'wantsTeaser', 'wantsVisual',
  ]],
  ['seriesAutopilot/convergence.js', [
    'DIVERGENCE_PATIENCE', 'VISUAL_DRAFT_ENABLED', 'trackConvergence',
  ]],
  ['seriesAutopilot/stepResolver.js', [
    'isComicTarget', 'requiredScriptStages', 'resolveNextStep',
    'scriptStructurallyReady', 'visualReady', 'wantsComic',
  ]],
  ['seriesAutopilot/session.js', [
    'activeRunProgress', 'activeRunStart', 'attachClient', 'cancelSeriesAutopilot',
    'isAutopilotActive', 'isAutopilotPauseRequested', 'pauseSeriesAutopilot',
  ]],
  ['seriesAutopilot/orchestrator.js', ['startSeriesAutopilot']],
  ['recovery.js', ['recoverStuckAutopilots']],
];

// Issue #2842 split the 2,541-line seriesAutopilot.js into ./seriesAutopilot/*
// with the original file kept as an explicit re-exporting barrel (the same
// treatment #1152 gave arcPlanner.js). This pins the public contract so the
// routes, scheduler, and existing suites keep importing from one path without
// leaking internal-only submodule helpers onto the public surface.
describe('seriesAutopilot barrel re-exports (issue #2842)', () => {
  it('uses explicit named re-exports with no wildcard export * statements', () => {
    expect(BARREL_SRC).not.toMatch(/\bexport\s+\*\s+from\b/);
  });

  it('exports exactly the explicit public contract plus __testing', () => {
    const expected = [...PUBLIC_EXPORTS.flatMap(([, names]) => names), '__testing'].sort();
    expect(Object.keys(barrel).sort()).toEqual(expected);
  });

  it.each(PUBLIC_EXPORTS)('%s public exports match the barrel by reference', async (relPath, names) => {
    const mod = await importSource(relPath);
    for (const key of names) {
      expect(barrel[key], `barrel re-export of '${key}' (from ${relPath})`).toBe(mod[key]);
      expect(barrel[key], `barrel re-export of '${key}' defined`).toBeDefined();
    }
  });

  it('keeps the public surface the routes + CDO loop depend on', () => {
    for (const fn of [
      'startSeriesAutopilot', 'cancelSeriesAutopilot', 'pauseSeriesAutopilot',
      'isAutopilotActive', 'isAutopilotPauseRequested', 'activeRunStart',
      'activeRunProgress', 'attachClient', 'recoverStuckAutopilots', 'resolveNextStep',
      'requiredScriptStages', 'isComicTarget', 'wantsComic', 'wantsVisual',
      'wantsTeaser', 'scriptStructurallyReady', 'visualReady', 'trackConvergence',
      'resolveAutopilotRounds', 'resolveAutopilotFoundationGate',
      'resolveAutopilotFoundationThreshold', 'resolveAutopilotReadinessGate',
      'resolveAutopilotCheckPauseThreshold', 'resolveAutopilotNotifyOnPause',
      'resolveAutopilotProduceTeaser', 'resolveAutopilotRevision',
    ]) {
      expect(typeof barrel[fn], fn).toBe('function');
    }
    for (const c of [
      'autopilotEvents', 'AUTOPILOT_TERMINAL_TYPES', 'MAX_ARC_VERIFY_ROUNDS',
      'MAX_EDITORIAL_ROUNDS', 'MAX_BEAT_CONTINUITY_ROUNDS', 'MAX_FOUNDATION_ROUNDS',
      'MAX_CHILD_RETRIES', 'DIVERGENCE_PATIENCE', 'VISUAL_DRAFT_ENABLED',
    ]) {
      expect(barrel[c], c).toBeDefined();
    }
  });

  it('does not leak internal-only or submodule-private symbols onto the barrel', () => {
    for (const internal of [
      'DEFAULT_FOUNDATION_GATE_ENABLED', 'DEFAULT_PRODUCE_TEASER', 'DEFAULT_REVISION_ENABLED',
      'DEFAULT_SELF_IMPROVE', 'DEFAULT_OBSERVER', 'DEFAULT_AUTO_SELECT_MODELS',
      'DEFAULT_OVERRIDE_STAGE_PINS', 'FINDING_MATCH_MIN_OVERLAP',
      'FINDING_MATCH_MIN_OVERLAP_SAME_LOCATION', 'sameFindingLocation',
      'STEP_SEQUENCE', 'gateConfigOf', 'seriesLockBreakdown',
      'runs', 'broadcast', 'dispatchStep', 'runArcVerify', 'runBeats', 'runText',
    ]) {
      expect(barrel[internal], `leaked internal '${internal}'`).toBeUndefined();
    }
  });

  it('preserves the __testing internals bundle pulled from the split modules', () => {
    expect(Object.keys(barrel.__testing).sort()).toEqual([
      'buildDryRunPlan', 'meanQualityScore', 'providerIdOpts', 'providerOverrideOpts',
      'roleLlm', 'runs', 'summarizePlanCost',
    ]);
    expect(barrel.__testing.runs).toBeInstanceOf(Map);
  });
});
