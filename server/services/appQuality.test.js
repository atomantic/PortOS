import { describe, it, expect, vi } from 'vitest';
import { recordAuditQuality, enrichAppsWithQuality, getAppQualityHistory, readRecentAuditSlices, AUDIT_SLICE_HISTORY_RUNS } from './appQuality.js';
import { AUDIT_DEFINITIONS } from '../lib/auditCatalog.js';
import { AUDIT_DISCOVERY, auditQualityInstructions, parseAuditQualityReport, parseRecommendedAudits, summarizeAppQuality, AUDIT_FRESHNESS_MS, buildAppQualityHistory, dailyQualityRecords, numericQualityReport, parseAuditSlice, qualityScore, QUALITY_WINDOW_RUNS, QUALITY_HEALTHY_THRESHOLD, MAX_SLICE_CHARS } from '../lib/auditQuality.js';
import { QUALITY_SCORE_BANDS } from '../lib/auditDomains.js';
import { buildQualitySnapshot, exportPortosQuality, readQualityRecords } from './appQualityFederation.js';
import { classifyQualitySnapshot, serializeQualitySnapshot } from './appQualitySnapshotFormat.js';

// A run named by a score from the table alone carries the severity that gives it; any other number stays severity 8.
const severityFor = score => QUALITY_SCORE_BANDS.find(band => band.score === score)?.upTo ?? 8;
const report = (overrides = {}) => ({ version: 1, category: 'better-complexity', score: 58, worstSeverity: severityFor(overrides.score),
  coverage: 'broad', confidence: 'high', summary: 'The checkout has a major branching hotspot in the job dispatcher.', scannedFiles: 100, totalFiles: 100, ...overrides });
// The v2 shape (#12076): the agent names the slice it read and rates only that.
const sliceReport = (overrides = {}) => ({ version: 2, category: 'better-complexity', slice: 'server/services', sliceScore: 58, worstSeverity: severityFor(overrides.sliceScore),
  coverage: 'broad', confidence: 'high', summary: 'The job dispatcher has a major branching hotspot.', scannedFiles: 100, totalFiles: 100, ...overrides });
const sentinel = value => `Completed audit.\nQUALITY_AUDIT_JSON: ${JSON.stringify(value)}\n`;
const task = { metadata: { app: 'portos-default' } };
const assessedAt = '2026-09-10T00:00:00Z';

// Unique regression: audits must persist a validated, app-scoped measurement
// without turning a missing/malformed report into a perfect score.
describe('scheduled audit measurement workflow', () => {
  it('covers every scheduled audit lens with a discovery strategy and score contract', () => {
    expect(Object.keys(AUDIT_DISCOVERY).sort()).toEqual(Object.keys(AUDIT_DEFINITIONS).sort());
    for (const category of Object.keys(AUDIT_DEFINITIONS)) {
      expect(auditQualityInstructions(category)).toContain(AUDIT_DISCOVERY[category]);
      expect(auditQualityInstructions(category)).toContain(`"category":"${category}"`);
    }
    expect(auditQualityInstructions('claim-issue')).toBe('');
    expect(auditQualityInstructions('code-quality')).toContain('Proportionality check');
    expect(auditQualityInstructions('code-quality')).toContain('within 500 characters');
    expect(auditQualityInstructions('react-lifecycle')).toContain('"category":"ui-lifecycle"');
  });

  it('defines coverage against the audit domain inventory and Step 1 signal scan', () => {
    const instructions = auditQualityInstructions('api-contract');
    expect(instructions).toContain("totalFiles is this audit domain's eligible first-party inventory after exclusions");
    expect(instructions).toContain('API files for api-contract');
    expect(instructions).toContain('scannedFiles counts distinct eligible files actually covered by the Step 1 signal scan, never the Step 3 deep-read file count');
  });

  // Unique regression: the owner's stated deployment model reaches every audit,
  // and an app without one falls back to the repository's docs, never to a
  // hardcoded single-user assumption.
  it('calibrates reachability against the app deployment model', () => {
    const stated = auditQualityInstructions('app-bugs', { deploymentModel: 'Public SaaS, many tenants.\nTwo regions.' });
    expect(stated).toContain('> Public SaaS, many tenants.\n> Two regions.');
    expect(stated).toContain('the same action fired twice');
    const fallback = auditQualityInstructions('data-integrity', { deploymentModel: '   ' });
    expect(fallback).toContain("Take the deployment model from the app's own requirements: its PRD, spec");
    expect(auditQualityInstructions('security')).toContain('Reachability check');
  });

  it('persists Design screenshot coverage through the existing assessment and slice history contract', async () => {
    const designReport = sliceReport({ category: 'design', slice: 'client/src/components/media',
      sliceScore: null, coverage: 'unavailable', confidence: 'low', worstSeverity: 0,
      summary: 'Screenshot inspection blocked; visual coverage untested.', scannedFiles: 0, totalFiles: 3 });
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const summary = `${sentinel(designReport)}AUDIT_SLICE: client/src/components/media`;
    await expect(recordAuditQuality({ task, taskType: 'design', agentId: 'design-run',
      workspacePath: '/repo', success: true, assessedAt }, {
      readFile: vi.fn().mockResolvedValue(JSON.stringify({ summary, payload: null })),
      query, ensureSchema: vi.fn(),
    })).resolves.toBe(true);
    expect(query.mock.calls[0][1]).toEqual(['portos-default', 'design', 'design-run',
      assessedAt, JSON.stringify(designReport), 'client/src/components/media']);
  });

  it('accepts a top-level auditQuality object on the envelope, with a broken legacy line in summary ignored', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const envelope = { summary: 'Done with `code "quoted"`.\nQUALITY_AUDIT_JSON: {broken\nAUDIT_SLICE: server/services', auditQuality: sliceReport() };
    await expect(recordAuditQuality({ task, taskType: 'better-complexity', agentId: 'aq-1', workspacePath: '/repo', success: true, assessedAt }, {
      readFile: vi.fn().mockResolvedValue(JSON.stringify(envelope)), query, ensureSchema: vi.fn(),
    })).resolves.toBe(true);
    expect(query.mock.calls[0][1]).toEqual(['portos-default', 'better-complexity', 'aq-1', assessedAt, JSON.stringify(sliceReport()), 'server/services']);
  });

  it('applies the same validation and post-fix gating to a top-level auditQuality object', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const deps = { query, ensureSchema: vi.fn() };
    const run = { task, taskType: 'better-complexity', agentId: 'aq-2', workspacePath: '/repo', success: true, assessedAt };
    await expect(recordAuditQuality(run, { ...deps, readFile: async () => JSON.stringify({ summary: 'x', auditQuality: sliceReport({ category: 'security' }) }) })).resolves.toBe(false);
    await expect(recordAuditQuality(run, { ...deps, readFile: async () => JSON.stringify({ summary: 'x', auditQuality: 'not an object' }) })).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();
    const leaveOpen = { ...run, task: { metadata: { app: 'portos-default', prCompletion: 'leave-open' } } };
    await recordAuditQuality(leaveOpen, { ...deps, readFile: async () => JSON.stringify({ summary: 'x', auditQuality: sliceReport({ postFixSliceScore: 95, postFixWorstSeverity: 0 }) }) });
    expect(JSON.parse(query.mock.calls[0][1][4])).not.toHaveProperty('postFixSliceScore');
  });

  it('records the verified upstream source and tracker in local audit prose without accepting a post-fix score', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const contribution = { metadata: { app: 'fixture', prCompletion: 'leave-open', contributionExecution: {
      upstreamRepo: 'github.com/upstream/widget', originRepo: 'github.com/fork/widget', baseSha: 'a'.repeat(40),
    } } };
    expect(await recordAuditQuality({ task: contribution, taskType: 'better-complexity', agentId: 'upstream-audit', workspacePath: '/isolated', success: true, assessedAt }, {
      query, ensureSchema: vi.fn(), readFile: async () => sentinel(sliceReport({ postFixSliceScore: 95, postFixWorstSeverity: 0 })),
    })).toBe(true);
    const stored = JSON.parse(query.mock.calls[0][1][4]);
    expect(stored.summary).toContain('Source: upstream github.com/upstream/widget@' + 'a'.repeat(40));
    expect(stored.summary).toContain('tracker: upstream; managed fork: github.com/fork/widget');
    expect(stored).not.toHaveProperty('postFixSliceScore');
    expect(numericQualityReport(stored).summary).not.toBe(stored.summary);
  });
  it('accepts the structured sentinel envelope and uses server-owned app, category and run provenance', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const ensureSchema = vi.fn();
    await expect(recordAuditQuality({ task, taskType: 'better-complexity', agentId: 'agent-1', workspacePath: '/repo', success: true, assessedAt }, {
      readFile: vi.fn().mockResolvedValue(JSON.stringify({ summary: sentinel(report()), payload: null })), query, ensureSchema,
    })).resolves.toBe(true);
    expect(query.mock.calls[0][1]).toEqual(['portos-default', 'better-complexity', 'agent-1', assessedAt, JSON.stringify(report()), null]);

  });

  it('strips nested protocol lines before storing a quality assessment', async () => {
    const assessment = sliceReport({ summary: 'The dispatcher has a branching hotspot.\r\n  AUDIT_SLICE: incorrect slice\n\tQUALITY_AUDIT_JSON: {}\nThe retry path adds another branch.' });
    const summary = `${sentinel(assessment)}AUDIT_SLICE: server/services`;
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await expect(recordAuditQuality({ task, taskType: 'better-complexity', agentId: 'mixed-summary',
      workspacePath: '/repo', success: true, assessedAt }, {
      readFile: async () => JSON.stringify({ summary }), query, ensureSchema: vi.fn(),
    })).resolves.toBe(true);
    expect(query.mock.calls[0][1].slice(4)).toEqual([
      JSON.stringify({ ...assessment, summary: 'The dispatcher has a branching hotspot.\nThe retry path adds another branch.' }),
      'server/services',
    ]);
  });

  it('keeps a valid v2 report whose slice exceeds the budget, cutting it at a comma boundary', async () => {
    const longSlice = Array.from({ length: 60 }, (_, i) => `server/services/area${i}/handler.js`).join(', ');
    const summary = `${sentinel(sliceReport({ slice: longSlice }))}AUDIT_SLICE: ${longSlice}`;
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await expect(recordAuditQuality({ task, taskType: 'better-complexity', agentId: 'long-slice', workspacePath: '/repo', success: true, assessedAt }, {
      readFile: async () => JSON.stringify({ summary }), query, ensureSchema: vi.fn(),
    })).resolves.toBe(true);
    const head = longSlice.slice(0, MAX_SLICE_CHARS);
    const stored = JSON.parse(query.mock.calls[0][1][4]);
    expect(stored).toEqual(sliceReport({ slice: head.slice(0, head.lastIndexOf(',')) }));
    expect(stored.slice.length).toBeLessThanOrEqual(MAX_SLICE_CHARS);
  });

  it('names the failure reason when a report is rejected', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = { task, taskType: 'better-complexity', agentId: 'agent-1', workspacePath: '/repo', success: true, assessedAt };
    await recordAuditQuality(run, { readFile: async () => sentinel(sliceReport({ sliceScore: 101 })), query: vi.fn() });
    expect(warning).toHaveBeenLastCalledWith('⚠️ Audit quality report missing or invalid for agent-1 (better-complexity): schema:sliceScore:too_big');
    await recordAuditQuality(run, { readFile: async () => '', query: vi.fn() });
    expect(warning).toHaveBeenLastCalledWith('⚠️ Audit quality report missing or invalid for agent-1 (better-complexity): missing-json-line');
    warning.mockRestore();
  });

  it('rejects reports with only protocol lines in the assessment summary', () => {
    const markerOnly = report({ summary: '  AUDIT_SLICE: server/services\r\n\tQUALITY_AUDIT_JSON:\n ' });
    expect(parseAuditQualityReport(sentinel(markerOnly), 'better-complexity')).toBeNull();
  });

  it('records an in-flight task under the current UI lifecycle category', async () => {
    const legacyReport = report({ category: 'react-lifecycle', score: 80, worstSeverity: 5 });
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await expect(recordAuditQuality({ task, taskType: 'react-lifecycle', agentId: 'agent-legacy', workspacePath: '/repo', success: true, assessedAt }, {
      readFile: vi.fn().mockResolvedValue(JSON.stringify({ summary: sentinel(legacyReport), payload: null })),
      query,
      ensureSchema: vi.fn(),
    })).resolves.toBe(true);
    expect(query.mock.calls[0][1]).toEqual([
      'portos-default', 'ui-lifecycle', 'agent-legacy', assessedAt,
      JSON.stringify({ ...legacyReport, category: 'ui-lifecycle' }), null,
    ]);
  });

  it('rejects malformed, cross-category, duplicate and dishonest coverage reports and failed runs without writing', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const query = vi.fn();
    const run = { task, taskType: 'better-complexity', agentId: 'agent-1', workspacePath: '/repo', success: true, assessedAt };
    for (const contents of ['', sentinel(report({ score: 101 })), sentinel(report({ score: '35' })), sentinel(report({ category: 'security' })), sentinel(report({ scannedFiles: 3, coverage: 'partial', totalFiles: 2 })), sentinel(report({ coverage: 'unavailable' })), sentinel(report()) + sentinel(report())]) {
      expect(await recordAuditQuality(run, { readFile: async () => contents, query })).toBe(false);
    }
    expect(await recordAuditQuality({ ...run, success: false }, { readFile: async () => sentinel(report()), query })).toBe(false);
    expect(warning).toHaveBeenCalledWith('⚠️ Audit quality report missing or invalid for agent-1 (better-complexity): missing-json-line');
    expect(await recordAuditQuality({ ...run, assessedAt: undefined }, { readFile: async () => sentinel(report()), query })).toBe(false);
    expect(warning).toHaveBeenLastCalledWith('⚠️ Audit quality skipped for agent-1: no valid run start time');
    warning.mockRestore();
    expect(query).not.toHaveBeenCalled();
    // A zero is a score, not a missing one.
    expect(parseAuditQualityReport(sentinel(report({ score: 0 })), 'better-complexity')?.score).toBe(58);
  });

  it('records the table\'s score over the agent\'s, so the wire and the published file carry what the page shows', () => {
    const parse = overrides => parseAuditQualityReport(sentinel(sliceReport(overrides)), 'better-complexity');
    const optimistic = parse({ sliceScore: 92, worstSeverity: 5 });
    expect(optimistic.sliceScore).toBe(80);
    expect(numericQualityReport(optimistic).score).toBe(qualityScore(optimistic));
    // A fix run: both numbers follow their own severity, also when the agent sent only one of the two fields.
    expect(parse({ worstSeverity: 7, postFixSliceScore: 97, postFixWorstSeverity: 5 })).toMatchObject({ sliceScore: 66, postFixSliceScore: 80 });
    expect(parse({ worstSeverity: 7, postFixWorstSeverity: 0 })).toMatchObject({ sliceScore: 66, postFixSliceScore: 100 });
    expect(parse({ worstSeverity: 7, postFixSliceScore: 97 })).toMatchObject({ sliceScore: 66, postFixSliceScore: 66 });
    // The severity decides the score, so a report without the number is complete. An explicit null means unscored.
    expect(parse({ sliceScore: undefined, worstSeverity: 6 })).toMatchObject({ sliceScore: 74, coverage: 'broad' });
    expect(parse({ sliceScore: undefined, worstSeverity: 0, coverage: 'unavailable', scannedFiles: 0 })).toMatchObject({ sliceScore: null });
    expect(parse({ sliceScore: null, worstSeverity: 4, coverage: 'partial', scannedFiles: 10 })).toMatchObject({ sliceScore: null });
  });

  // #12076: a run rates the slice it deep-reviewed; the category-wide claim is gone
  // from the prompt, and every stored v1 record stays readable beside v2 ones.
  it('asks for a named slice score, parses the v2 report, and still reads stored v1 reports', () => {
    const instructions = auditQualityInstructions('better-complexity');
    expect(instructions).toContain('"version":2');
    expect(instructions).toContain('"slice":"top-level paths or area deep-reviewed"');
    expect(instructions).toContain('"sliceScore":null');
    expect(instructions).not.toMatch(/score the category|assess the pre-fix codebase for this category/i);
    const v2 = parseAuditQualityReport(sentinel(sliceReport()), 'better-complexity');
    expect(v2).toEqual(sliceReport());
    expect(numericQualityReport(v2)).toEqual({ version: 1, category: 'better-complexity', score: 58, worstSeverity: 8, coverage: 'broad', confidence: 'high', scannedFiles: 100, totalFiles: 100 });
    expect(numericQualityReport(report())).toEqual(report());
    expect(numericQualityReport(sliceReport({ sliceScore: 0 })).score).toBe(0);
    for (const broken of [{ ...sliceReport(), slice: '  ' }, { ...sliceReport(), score: 35 }, sliceReport({ coverage: 'unavailable' }), sliceReport({ sliceScore: 101 })]) {
      expect(parseAuditQualityReport(sentinel(broken), 'better-complexity')).toBeNull();
    }
    expect(parseAuditQualityReport(sentinel(sliceReport({ scannedFiles: 59, totalFiles: 89 })), 'better-complexity')).toMatchObject({ coverage: 'partial', sliceScore: 58 });
  });

  // The dashboard figure uses the newest qualifying run directly (no rolling
  // average across older runs), while preserving a fresh qualifying score when
  // a newer run is partial or low-confidence.
  it('uses the newest qualifying run as the category score and keeps a newer partial run as evidence', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const daysAgo = n => new Date(now - n * 86400000).toISOString();
    const run = (n, sliceScore, overrides = {}) => ({ category: 'security', agentId: `run-${n}`, assessedAt: daysAgo(n),
      report: sliceReport({ category: 'security', slice: `slice-${n}`, sliceScore, ...overrides }) });
    const records = [
      run(0, 66, { coverage: 'partial' }), // newest: provisional, so it is the evidence row but does not replace the qualifying score
      run(1, 80), // newest qualifying run: becomes the category score directly
      run(2, 40, { confidence: 'medium' }), // older qualifying run: does not drag down the newest score
      run(3, 84, { confidence: 'low' }), // never contributes
      { category: 'security', agentId: 'run-4', assessedAt: daysAgo(4), report: report({ category: 'security', score: 58 }) },
      run(40, 40), // older than the freshness window
    ];
    expect(QUALITY_WINDOW_RUNS).toBe(1);
    const quality = summarizeAppQuality(records, now);
    expect(quality).toMatchObject({ score: 80, ratedCategories: 1 });
    expect(quality.categories.find(c => c.id === 'security')).toMatchObject({
      score: 80, runScore: 66, slice: 'slice-0', coverage: 'partial', worstSeverity: 7, agentId: 'run-0', stale: false,
      window: { runs: 1, worstSeverity: 5 },
    });
    // Stored v1 reports still qualify when they are the newest qualifying run.
    const v1Only = summarizeAppQuality([
      { category: 'security', agentId: 'run-4', assessedAt: daysAgo(4), report: report({ category: 'security', score: 58 }) },
    ], now);
    expect(v1Only.categories.find(c => c.id === 'security')).toMatchObject({ score: 58, window: { runs: 1, worstSeverity: 8 } });
    // No qualifying run: the row shows the newest run's own score beside its evidence label, and does not contribute.
    const unqualified = summarizeAppQuality([run(3, 84, { confidence: 'low' }), run(40, 40)], now);
    expect(unqualified).toMatchObject({ score: null, ratedCategories: 0 });
    expect(unqualified.categories.find(c => c.id === 'security')).toMatchObject({ score: 84, runScore: 84, window: { runs: 0, worstSeverity: null } });
  });

  // #12090: the AUDIT_SLICE line is the lane's rotation record. A summary
  // without it still records the report (slice null, or the v2 report's slice).
  it('stores the AUDIT_SLICE line beside the report and reads the lane\'s recent slices back', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const run = { task, taskType: 'better-complexity', agentId: 'agent-1', workspacePath: '/repo', success: true, assessedAt };
    const withLine = `Reviewed the dispatcher.\nAUDIT_SLICE:  server/services, server/lib/dispatch  \n${sentinel(report())}`;
    expect(await recordAuditQuality(run, { readFile: async () => withLine, query, ensureSchema: vi.fn() })).toBe(true);
    expect(query.mock.calls[0][0]).toMatch(/INSERT INTO app_quality_measurements \(app_id, category, agent_id, assessed_at, report, slice\)/);
    expect(query.mock.calls[0][1][5]).toBe('server/services, server/lib/dispatch');
    expect(await recordAuditQuality(run, { readFile: async () => sentinel(sliceReport()), query, ensureSchema: vi.fn() })).toBe(true);
    expect(query.mock.calls[1][1][5]).toBe('server/services');
    expect(parseAuditSlice('AUDIT_SLICE:   \nAUDIT_SLICE: late')).toBeNull();
    expect(parseAuditSlice(`AUDIT_SLICE: ${'x'.repeat(600)}`)).toHaveLength(500);
    expect(parseAuditSlice(null)).toBeNull();

    const read = vi.fn().mockResolvedValue({ rows: [{ assessed_at: new Date('2026-09-10T10:00:00Z'), slice: 'server/services', report: { version: 2, sliceScore: 62, worstSeverity: 5 } },
      { assessed_at: new Date('2026-09-09T10:00:00Z'), slice: 'server/routes', report: { version: 1, score: 90, worstSeverity: 0 } }] });
    expect(await readRecentAuditSlices('portos-default', 'react-lifecycle', { query: read })).toEqual([{ assessedAt: '2026-09-10T10:00:00.000Z', slice: 'server/services', sliceScore: 80, worstSeverity: 5 },
      { assessedAt: '2026-09-09T10:00:00.000Z', slice: 'server/routes', sliceScore: 100, worstSeverity: 0 }]);
    expect(read.mock.calls[0][0]).toMatch(/slice IS NOT NULL/);
    expect(read.mock.calls[0][1]).toEqual(['portos-default', ['ui-lifecycle', 'react-lifecycle'], AUDIT_SLICE_HISTORY_RUNS]);
    await readRecentAuditSlices('portos-default', 'ui-runtime-bugs', { query: read });
    expect(read.mock.calls[1][1][1]).toEqual(['ui-runtime-bugs', 'app-bugs', 'ui-bugs', 'console-errors', 'ui-lifecycle', 'react-lifecycle']);
  });

  it('uses the newest qualifying score directly without averaging in older runs', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const mk = (daysAgo, score, agentId) => ({ category: 'security', agentId, assessedAt: new Date(now - daysAgo * 86400000).toISOString(),
      report: sliceReport({ category: 'security', slice: `slice-${agentId}`, sliceScore: score }) });
    const records = [mk(0, 84, 'a'), mk(7, 40, 'b')];
    expect(summarizeAppQuality(records, now).categories.find(c => c.id === 'security')).toMatchObject({
      score: 84, window: { runs: 1, worstSeverity: 4 },
    });
  });

  // The same run reaches the summary as the local row and again through the
  // day-only release snapshot it was published into; it must deduplicate cleanly.
  it('deduplicates a run against its same-day release snapshot without dropping distinct same-day local runs', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const local = { category: 'security', agentId: 'run-a', assessedAt: '2026-09-10T10:00:00Z', report: sliceReport({ category: 'security', slice: 'server/services', sliceScore: 80 }) };
    const release = { category: 'security', measurementId: 'f'.repeat(64), assessedAt: '2026-09-10T00:00:00.000Z', sourcePeerName: 'Release snapshot', report: report({ category: 'security', score: 80 }) };
    const older = { category: 'react-lifecycle', agentId: 'run-b', assessedAt: '2026-09-08T10:00:00Z', report: sliceReport({ category: 'react-lifecycle', slice: 'client/src/hooks', sliceScore: 20 }) };
    const daily = dailyQualityRecords([release, local, older, { ...local, agentId: 'run-c', assessedAt: '2026-09-08T09:00:00Z', report: sliceReport({ category: 'security', slice: 'server/lib', sliceScore: 20 }) }]);
    expect(daily.map(r => [r.category, r.agentId])).toEqual([['security', 'run-c'], ['ui-lifecycle', 'run-b'], ['security', 'run-a']]);
    expect(summarizeAppQuality(daily, now).categories.find(c => c.id === 'security')).toMatchObject({ score: 80, window: { runs: 1 } });
  });

  // #18216: same-day slice re-verification and same-day partial/low-confidence
  // runs must not collapse distinct local runs before selectCategoryWindow().
  it('uses the newest qualifying run across live summary and history while keeping snapshot exports slice-free', async () => {
    const now = Date.parse('2026-09-10T16:00:00Z');
    const day1 = { app_id: 'portos-default', category: 'security', agent_id: 'run-day1-a', assessed_at: '2026-09-09T10:00:00Z',
      slice: 'server/services', report: sliceReport({ category: 'security', slice: 'server/services', sliceScore: 55, worstSeverity: 8 }) };
    const day2a = { app_id: 'portos-default', category: 'security', agent_id: 'run-day2-a', assessed_at: '2026-09-10T09:00:00Z',
      slice: 'server/services', report: sliceReport({ category: 'security', slice: 'server/services', sliceScore: 100 }) };
    // A row an older release scored: the file and the peer still carry its 88, the page its table score.
    const day2b = { app_id: 'portos-default', category: 'security', agent_id: 'run-day2-b', assessed_at: '2026-09-10T15:00:00Z',
      slice: 'server/lib', report: sliceReport({ category: 'security', slice: 'server/lib', sliceScore: 88, worstSeverity: 4 }) };
    const dailyRows = [day2b, day1];
    const allRows = [day2b, day2a, day1];
    const query = vi.fn(async sql => ({ rows: /rank\(\) OVER/i.test(sql) ? dailyRows : allRows }));
    const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
    const snapshot = await buildQualitySnapshot({ id: 'portos-default', repoPath: '/repo' }, null, { now, query, getOriginInfo });
    expect(snapshot.measurements.map(m => m.report.score)).toEqual([88, 55]);
    expect(JSON.stringify(snapshot)).not.toMatch(/slice|server\/services|server\/lib/i);

    const peer = { id: 'peer-a', instanceId: 'instance-a', enabled: true, address: '192.0.2.1', port: 5555 };
    const exported = await exportPortosQuality(peer.instanceId, 30, { now, query, getOriginInfo, getPeers: async () => [peer] });
    expect(exported.measurements.map(m => m.report.score)).toEqual([88, 55]);
    expect(JSON.stringify(exported)).not.toMatch(/slice|server\/services|server\/lib/i);

    const snapshotFile = serializeQualitySnapshot(snapshot.repository,
      snapshot.measurements.map(m => ({ ...m.report, assessedAt: m.assessedAt, measurementId: m.measurementId })));
    const readFile = async () => snapshotFile;
    const deps = { now, query, readFile, getOriginInfo, getPeers: async () => [] };
    const [enriched] = await enrichAppsWithQuality([{ id: 'portos-default', repoPath: '/repo' }], deps);
    const sec = enriched.quality.categories.find(c => c.id === 'security');
    expect(sec).toMatchObject({ score: 84, runScore: 84, slice: 'server/lib', window: { runs: 1, worstSeverity: 4 } });

    const history = await getAppQualityHistory({ id: 'portos-default', repoPath: '/repo' }, 30, deps);
    expect(history.points.at(-1)).toMatchObject({ score: 84, ratedCategories: 1, categories: { security: { score: 84, coverage: 'broad' } } });
  });

  it('preserves same-day qualifying broad runs when followed by a partial or low-confidence run', async () => {
    const now = Date.parse('2026-09-10T16:00:00Z');
    const secBroad = { app_id: 'portos-default', category: 'security', agent_id: 'sec-broad', assessed_at: '2026-09-10T09:00:00Z',
      slice: 'server/services', report: sliceReport({ category: 'security', slice: 'server/services', sliceScore: 84, confidence: 'medium' }) };
    const secPartial = { app_id: 'portos-default', category: 'security', agent_id: 'sec-partial', assessed_at: '2026-09-10T15:00:00Z',
      slice: 'server/lib', report: sliceReport({ category: 'security', slice: 'server/lib', sliceScore: 66, coverage: 'partial', scannedFiles: 10, totalFiles: 100 }) };
    const privBroad = { app_id: 'portos-default', category: 'privacy', agent_id: 'priv-broad', assessed_at: '2026-09-10T09:00:00Z',
      slice: null, report: report({ category: 'privacy', score: 84 }) };
    const privLow = { app_id: 'portos-default', category: 'privacy', agent_id: 'priv-low', assessed_at: '2026-09-10T15:00:00Z',
      slice: null, report: report({ category: 'privacy', score: 74, confidence: 'low' }) };
    const rows = [secPartial, secBroad, privLow, privBroad];
    const query = vi.fn(async sql => ({ rows: /rank\(\) OVER/i.test(sql) ? [secBroad, privBroad] : rows }));
    const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
    const snapshot = await buildQualitySnapshot({ id: 'portos-default', repoPath: '/repo' }, null, { now, query, getOriginInfo });
    const snapshotFile = serializeQualitySnapshot(snapshot.repository,
      snapshot.measurements.map(m => ({ ...m.report, assessedAt: m.assessedAt, measurementId: m.measurementId })));
    const deps = { now, query, readFile: async () => snapshotFile, getOriginInfo, getPeers: async () => [] };

    const [enriched] = await enrichAppsWithQuality([{ id: 'portos-default', repoPath: '/repo' }], deps);
    expect(enriched.quality).toMatchObject({ score: 84, ratedCategories: 2 });
    expect(enriched.quality.categories.find(c => c.id === 'security')).toMatchObject({
      score: 84, runScore: 66, coverage: 'partial', worstSeverity: 7, slice: 'server/lib', agentId: 'sec-partial',
      window: { runs: 1, worstSeverity: 4, coverage: 'broad', confidence: 'medium' },
    });
    expect(enriched.quality.categories.find(c => c.id === 'privacy')).toMatchObject({
      score: 84, runScore: 74, coverage: 'broad', confidence: 'low', worstSeverity: 6, agentId: 'priv-low',
      window: { runs: 1, worstSeverity: 4, coverage: 'broad', confidence: 'high' },
    });

    const history = await getAppQualityHistory({ id: 'portos-default', repoPath: '/repo' }, 30, deps);
    expect(history.points.at(-1)).toMatchObject({
      score: 84, ratedCategories: 2,
      categories: {
        security: { score: 84, coverage: 'broad', confidence: 'medium' },
        privacy: { score: 84, coverage: 'broad', confidence: 'high' },
      },
    });
  });

  it('uses the newest qualifying local run over older pre-fix runs and older imported scores', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const daysAgo = n => new Date(now - n * 86400000).toISOString();
    const v2Run = (n, slice, sliceScore, extra = {}) => ({
      category: 'security', agentId: `run-${n}`, assessedAt: daysAgo(n),
      report: sliceReport({ category: 'security', slice, sliceScore, ...extra }),
    });
    const records = [
      // Partial re-audit does NOT displace the newest qualifying run.
      v2Run(0, 'server/services/auth, server/lib/db.js', 100, { coverage: 'partial' }),
      // Newest qualifying run decides the category score directly.
      v2Run(1, '  Server/Lib/Db.js , server/services/auth  ', 84),
      // Older runs and older imported rows do not average into the score.
      v2Run(2, 'client/src/pages', 80),
      v2Run(3, 'server/services/auth, server/lib/db.js', 58),
      { category: 'security', agentId: 'peer-1', sourcePeerId: 'peer-a', assessedAt: daysAgo(4), report: report({ category: 'security', score: 74 }) },
      { category: 'security', sourcePeerName: 'Release snapshot', assessedAt: daysAgo(5), report: report({ category: 'security', score: 100 }) },
      { category: 'security', assessedAt: daysAgo(7), report: report({ category: 'security', score: 100 }) },
    ];
    const row = summarizeAppQuality(records, now).categories.find(c => c.id === 'security');
    expect(row.window).toMatchObject({ runs: 1, score: 84, assessedAt: daysAgo(1), worstSeverity: 4, coverage: 'broad', confidence: 'high' });
    // Only the tracker says whether what the older scans left is still open.
    expect(row.window.left.map(scan => scan.score)).toEqual([84, 80, 58, 74]);
    expect(row.score).toBe(84);
  });

  it.each([
    [{ sourcePeerId: 'peer-a' }, '2026-09-10T09:00:00Z', false],
    [{ sourcePeerId: 'peer-a' }, '2026-09-10T10:00:00Z', false],
    [{}, '2026-09-10T13:00:00Z', false],
    [{ sourcePeerId: 'peer-a' }, '2026-09-10T13:00:00Z', true],
    [{ sourcePeerName: 'Release snapshot' }, '2026-09-10T13:00:00Z', true],
  ])('lets strictly newer imported evidence lead the same-day score (%j, %s)', (source, importedAt, leads) => {
    const now = Date.parse('2026-09-10T16:00:00Z');
    const local = { category: 'security', assessedAt: '2026-09-10T10:00:00Z',
      report: sliceReport({ category: 'security', sliceScore: 100 }) };
    const imported = { category: 'security', assessedAt: importedAt,
      report: report({ category: 'security', score: 58 }), ...source };
    const daily = dailyQualityRecords([local, imported]);
    const latest = leads ? imported : local;
    const expectedScore = leads ? 58 : 100;
    expect(summarizeAppQuality(daily, now).categories.find(c => c.id === 'security'))
      .toMatchObject({ assessedAt: latest.assessedAt, runScore: expectedScore,
        sourcePeerId: latest.sourcePeerId ?? null, sourcePeerName: latest.sourcePeerName ?? null,
        score: expectedScore, window: { runs: 1, worstSeverity: leads ? 8 : 3 } });
    expect(buildAppQualityHistory(daily, 1, now).points[0].categories.security.score).toBe(expectedScore);

    // A partial local scan cannot displace a qualifying imported run.
    const partial = { ...local, report: { ...local.report, coverage: 'partial', scannedFiles: 50 } };
    expect(summarizeAppQuality(dailyQualityRecords([partial, imported]), now).categories.find(c => c.id === 'security'))
      .toMatchObject({ score: 58, window: { runs: 1, worstSeverity: 8 } });
  });

  it('uses newer imported evidence on another UTC day until a qualifying local re-audit replaces it', () => {
    const now = Date.parse('2026-09-12T16:00:00Z');
    const local = { category: 'security', assessedAt: '2026-09-10T10:00:00Z',
      report: sliceReport({ category: 'security', sliceScore: 84 }) };
    const peer = { category: 'security', assessedAt: '2026-09-11T11:00:00Z',
      sourcePeerId: 'peer-a', report: report({ category: 'security', score: 58 }) };
    const fixed = { ...local, assessedAt: '2026-09-12T12:00:00Z', report: sliceReport({ category: 'security', sliceScore: 100 }) };
    expect(summarizeAppQuality([local, peer], now).categories.find(c => c.id === 'security'))
      .toMatchObject({ score: 58, window: { runs: 1, worstSeverity: 8 } });
    expect(summarizeAppQuality([local, peer, fixed], now).categories.find(c => c.id === 'security'))
      .toMatchObject({ score: 100, window: { runs: 1, worstSeverity: 3 } });
  });

  it('isolates consolidated domain scores from pre-consolidation legacy member runs while preserving member history and legacy-only repos', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const daysAgo = n => new Date(now - n * 86400000).toISOString();
    const mk = (category, n, score, slice, overrides = {}) => ({
      category, agentId: `${category}-${n}`, assessedAt: daysAgo(n),
      report: sliceReport({ category, slice, sliceScore: score, ...overrides }),
    });

    // Domain has a fresh qualifying native run at day 3; older legacy member runs (days 5, 10)
    // are retired, while a newer legacy member run (day 1) stays eligible and leads directly.
    const mixed = [
      mk('app-bugs', 1, 84, 'server/routes'),
      mk('ui-runtime-bugs', 3, 100, 'server/services'),
      mk('app-bugs', 5, 58, 'server/lib'),
      mk('ui-lifecycle', 10, 66, 'client/src/hooks'),
    ];
    const mixedRow = summarizeAppQuality(mixed, now).categories.find(c => c.id === 'ui-runtime-bugs');
    expect(mixedRow.window).toMatchObject({ runs: 1, score: 84, assessedAt: daysAgo(1), worstSeverity: 4, coverage: 'broad', confidence: 'high' });
    expect(mixedRow.score).toBe(84);
    // UI member history still surfaces the retired legacy member runs.
    expect(mixedRow.members.find(m => m.id === 'ui-lifecycle')).toMatchObject({ score: 66, stale: false });
    expect(mixedRow.members.find(m => m.id === 'app-bugs')).toMatchObject({ score: 84, stale: false });

    // Legacy-only repo (and a partial/unqualified native run) uses the newest qualifying legacy member run.
    const legacyOnly = [
      mk('ui-runtime-bugs', 1, 100, 'server/services', { coverage: 'partial' }),
      mk('app-bugs', 5, 66, 'server/lib'),
      mk('ui-lifecycle', 8, 74, 'client/src/hooks'),
    ];
    const legacyRow = summarizeAppQuality(legacyOnly, now).categories.find(c => c.id === 'ui-runtime-bugs');
    expect(legacyRow.window.runs).toBe(1);
    expect(legacyRow.score).toBe(66);
  });

  it('selects local slice columns for superseding without leaking slice through federation v1 or .quality.json v3', async () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const dbRows = [
      { app_id: 'portos-default', category: 'security', agent_id: 'new-run', assessed_at: '2026-09-10T10:00:00Z',
        slice: 'server/services/auth', report: report({ category: 'security', score: 84 }) },
      { app_id: 'portos-default', category: 'security', agent_id: 'old-run', assessed_at: '2026-09-05T10:00:00Z',
        slice: 'Server/Services/Auth', report: report({ category: 'security', score: 40, worstSeverity: 8 }) },
    ];
    const query = vi.fn().mockResolvedValue({ rows: dbRows });
    const [enriched] = await enrichAppsWithQuality([{ id: 'portos-default' }], {
      now, query, getPeers: async () => [], readFile: async () => null,
    });
    expect(query.mock.calls[0][0]).toMatch(/SELECT [^\n]*measurement\.report, measurement\.slice/);
    expect(query.mock.calls[0][0]).toMatch(/SELECT app_id, category, agent_id, assessed_at,\s+row_number\(\)/);
    expect(enriched.quality.categories.find(c => c.id === 'security')).toMatchObject({ score: 84, window: { runs: 1, worstSeverity: 4 } });

    const localRecords = await readQualityRecords('portos-default', 30, now, { query });
    expect(query.mock.calls[1][0]).toMatch(/SELECT category, agent_id, assessed_at, report, slice/);
    expect(localRecords.map(r => r.slice)).toEqual(['server/services/auth', 'Server/Services/Auth']);

    const peer = { id: 'peer-a', instanceId: 'instance-a', enabled: true, address: '192.0.2.1', port: 5555 };
    const getOriginInfo = async () => ({ host: 'github.com', fullName: 'owner/app' });
    const peerPayload = await exportPortosQuality(peer.instanceId, 30, { now, query, getOriginInfo, getPeers: async () => [peer] });
    expect(JSON.stringify(peerPayload)).not.toMatch(/slice|server\/services\/auth/i);
    const snapshot = await buildQualitySnapshot({ id: 'portos-default', repoPath: '/repo' }, null, { now, query, getOriginInfo });
    expect(JSON.stringify(snapshot)).not.toMatch(/slice|server\/services\/auth/i);
    const compactV3 = serializeQualitySnapshot(snapshot.repository,
      snapshot.measurements.map(m => ({ ...m.report, assessedAt: m.assessedAt, measurementId: m.measurementId })));
    expect(compactV3).toContain('"schemaVersion": 3');
    expect(compactV3).not.toMatch(/slice|server\/services\/auth/i);
  });

  it('asks for severities instead of a score, and re-verifies a slice with an open finding first', () => {
    const instructions = auditQualityInstructions('code-quality');
    expect(instructions).toContain(`Check \`audit-slice-history\` FIRST for any slice that scored below ${QUALITY_HEALTHY_THRESHOLD} whose filed issues or fix PRs have landed in the checkout`);
    // A re-check that searched the slice again found something every time, and no slice ever passed the target.
    expect(instructions).toContain('A re-check confirms repairs and does not search the slice again');
    expect(instructions).toContain('any other fault of severity 7 or more that you meet in the slice');
    expect(instructions).toContain('On a re-check, steps 5 and 6 count only what step 3 names.');
    expect(instructions).toContain('Rotate only when no such slice remains.');
    expect(instructions).toContain('a fault that needs a rare or unusual situation is 1–3');
    expect(instructions).toContain('That does not lower permanent data loss, a leak of private data or unauthorized access to the host');
    expect(instructions).toContain('still complete the cheap Step 1 signal scan so the run qualifies as `broad` and supersedes the older slice');
    expect(instructions).toContain('Scope a new rotation to a cohesive feature or subsystem slice');
    expect(instructions).toContain('report its verified defects and do not choose a score');
    expect(instructions).toContain('0–3 → 100, 4 → 84, 5 → 80, 6 → 74, 7 → 66, 8 → 58, 9–10 → 40');
    expect(instructions).toContain('speculative hardening, defensive layers, micro-optimizations and extra abstractions earn nothing');
    expect(instructions).toContain('Severity 1 to 3 is polish and is not counted: put such findings in one checklist issue at most, but give a bug, security or data-safety finding its own issue.');
    expect(instructions).toContain('<!-- portos-audit:code-quality:polish -->');
    expect(instructions).not.toMatch(/0–100|85–95|ceiling|calibrated/);
    expect(instructions).toContain('postFixSliceScore');
    expect(auditQualityInstructions('security')).toContain('host-local or conditional defense-in-depth gaps without a direct exploit path are severity 3–5');
    expect(auditQualityInstructions('privacy')).toContain('Privacy calibration:');
    expect(auditQualityInstructions('test-quality-coverage')).toContain('Coverage verification:');
    expect(auditQualityInstructions('test-quality-coverage')).toContain('a missing test is a risk, not a fault the user meets');
    expect(auditQualityInstructions('test-quality-coverage')).toContain('Testing strategy check:');
    expect(auditQualityInstructions('test-quality-coverage')).toContain('docs/TESTING_STRATEGY.md');
    expect(auditQualityInstructions('infrastructure-environment')).toContain('Testing strategy check:');
  });

  it('counts a verified fix delivery with nothing left open as 100 in the summary, slice history and federation', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const ensureSchema = vi.fn();
    const fixReport = sliceReport({
      category: 'security', slice: 'server/services/voice', sliceScore: 66, worstSeverity: 7,
      postFixSliceScore: 100, postFixWorstSeverity: 1,
    });
    const runBase = { taskType: 'security', agentId: 'agent-fix', workspacePath: '/repo', success: true, assessedAt };

    // 1. Authorized audit-and-fix run (fileIssues: false, default merge-on-green) keeps the post-fix fields as sent.
    expect(await recordAuditQuality({
      ...runBase, task: { metadata: { app: 'portos-default', fileIssues: false } },
    }, { readFile: async () => sentinel(fixReport), query, ensureSchema })).toBe(true);
    const storedFix = JSON.parse(query.mock.calls[0][1][4]);
    expect(storedFix).toMatchObject({ sliceScore: 66, worstSeverity: 7, postFixSliceScore: 100, postFixWorstSeverity: 1 });

    // 2. File-issues mode strips postFixSliceScore/postFixWorstSeverity so pre-fix score stands.
    expect(await recordAuditQuality({
      ...runBase, agentId: 'agent-file', task: { metadata: { app: 'portos-default', fileIssues: true } },
    }, { readFile: async () => sentinel(fixReport), query, ensureSchema })).toBe(true);
    const storedFile = JSON.parse(query.mock.calls[1][1][4]);
    expect(storedFile.sliceScore).toBe(66);
    expect(storedFile).not.toHaveProperty('postFixSliceScore');
    expect(storedFile).not.toHaveProperty('postFixWorstSeverity');

    // 3. Review-only leave-open PR strips postFixSliceScore until merged and re-verified.
    expect(await recordAuditQuality({
      ...runBase, agentId: 'agent-leave', task: { metadata: { app: 'portos-default', fileIssues: false, prCompletion: 'leave-open' } },
    }, { readFile: async () => sentinel(fixReport), query, ensureSchema })).toBe(true);
    const storedLeave = JSON.parse(query.mock.calls[2][1][4]);
    expect(storedLeave).not.toHaveProperty('postFixSliceScore');

    // 4. Summary, numeric v1 federation projection, and slice history all use the post-fix values.
    const now = Date.parse('2026-09-10T12:00:00Z');
    const summary = summarizeAppQuality([{ category: 'security', agentId: 'agent-fix', assessedAt: '2026-09-10T10:00:00Z', report: storedFix }], now);
    expect(summary.categories.find(c => c.id === 'security')).toMatchObject({
      score: 100, runScore: 100, worstSeverity: 1, window: { runs: 1, worstSeverity: 1 },
    });
    expect(numericQualityReport(storedFix)).toMatchObject({ version: 1, score: 100, worstSeverity: 1 });
    const slices = await readRecentAuditSlices('portos-default', 'security', {
      query: vi.fn().mockResolvedValue({ rows: [{ assessed_at: '2026-09-10T10:00:00Z', slice: 'server/services/voice', report: storedFix }] }),
    });
    expect(slices).toEqual([{ assessedAt: '2026-09-10T10:00:00.000Z', slice: 'server/services/voice', sliceScore: 100, worstSeverity: 1 }]);
    // 5. Rejects a v2 report that supplies postFixSliceScore without a pre-fix sliceScore.
    expect(parseAuditQualityReport(`QUALITY_AUDIT_JSON: ${JSON.stringify(sliceReport({
      category: 'security', sliceScore: null, postFixSliceScore: 90,
    }))}`, 'security')).toBeNull();
    // 6. A fix run that left something open, or did not say what it left, is not clean.
    const leftOpen = report => summarizeAppQuality([{ category: 'security', assessedAt: '2026-09-10T10:00:00Z', report }], now).score;
    expect(leftOpen({ ...storedFix, postFixWorstSeverity: 5 })).toBe(80);
    const { postFixSliceScore: _score, postFixWorstSeverity: _severity, ...unsaid } = storedFix;
    expect(leftOpen(unsaid)).toBe(66);
  });

  // The owner's rule: 100 means that no verified defect is open. Nothing else moves the number.
  describe('100 means nothing open', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const scannedAt = '2026-09-08T09:00:00Z';
    const scanned = (category, worstSeverity, extra = {}) => ({ app_id: 'app', category, agent_id: `${category}-run`, assessed_at: scannedAt,
      slice: null, report: sliceReport({ category, worstSeverity, ...extra }) });
    const issue = (number, overrides = {}) => ({ number, title: `Finding ${number}`, labels: ['plan', 'security'],
      createdAt: '2026-09-08T09:30:00Z', closedAt: null, state: 'open', stateReason: null, url: null, linkedPullRequests: [], paths: [], keys: [], reverts: [], ...overrides });
    const closed = { state: 'closed', stateReason: 'COMPLETED', closedAt: '2026-09-09T15:00:00Z' };
    const read = async (rows, tracker, app = { id: 'app' }) => {
      const readLaneIssues = vi.fn(tracker);
      const [{ quality }] = await enrichAppsWithQuality([app], { now, query: async () => ({ rows }),
        getPeers: async () => [], readFile: async () => null, readLaneIssues });
      return { quality, security: quality.categories.find(c => c.id === 'security'), readLaneIssues };
    };
    const tracked = issues => async () => ({ ok: true, fetchedAt: '2026-09-10T11:50:00Z', truncated: false, partial: [], issues });

    it('keeps the score while one finding is open, and returns it to 100 when the last one closes, with no new scan', async () => {
      const rows = [scanned('security', 6), scanned('privacy', 0)];
      const open = await read(rows, tracked([issue(1, closed), issue(2)]));
      expect(open.security).toMatchObject({ score: 74, findings: { status: 'open', open: 1 }, window: { score: 74 } });
      expect(open.quality.score).toBe(87);
      expect(open.readLaneIssues).toHaveBeenCalledExactlyOnceWith({ id: 'app' }, { after: Date.parse(scannedAt) });

      const fixed = await read(rows, tracked([issue(1, closed), issue(2, { ...closed, closedAt: '2026-09-10T08:00:00Z' })]));
      expect(fixed.security).toMatchObject({ score: 100, findings: { status: 'fixed', fixedAt: '2026-09-10T08:00:00.000Z' }, window: { score: 74 } });
      expect(fixed.quality.score).toBe(100);
    });

    it('does not lower the score for a rejected finding, for polish, or for another lane\'s issue', async () => {
      const { security } = await read([scanned('security', 6)], tracked([
        issue(1, { ...closed, stateReason: 'NOT_PLANNED' }),
        issue(2, { keys: ['security:polish'] }),
        issue(3, { labels: ['plan', 'privacy'] }),
      ]));
      expect(security).toMatchObject({ score: 100, findings: { status: 'fixed' } });
      // Found, but not verified: the scan reports no severity for it, and no category loses a point.
      const unverified = await read([scanned('security', 0), scanned('privacy', 3)], tracked([issue(4)]));
      expect(unverified.quality.score).toBe(100);
      expect(unverified.readLaneIssues).not.toHaveBeenCalled();
    });

    it('keeps the score and says so when the tracker cannot be read', async () => {
      for (const tracker of [async () => ({ ok: false, reason: 'issues', failedAt: '2026-09-10T11:00:00Z' }), async () => { throw new Error('offline'); }]) {
        const { quality, security } = await read([scanned('security', 6)], tracker);
        expect(security).toMatchObject({ score: 74, findings: { status: 'unknown' } });
        expect(quality).toMatchObject({ score: 74, tracker: { readAt: null, failedAt: expect.any(String), refreshing: false } });
      }
      // Read once, and unreadable since: the page can say how old the answer is and that the last try failed.
      const stale = await read([scanned('security', 6)], async () => ({ ...await tracked([issue(1, closed)])(), failedAt: '2026-10-01T08:00:00.000Z' }));
      expect(stale.quality).toMatchObject({ score: 100, tracker: { readAt: '2026-09-10T11:50:00Z', failedAt: '2026-10-01T08:00:00.000Z', refreshing: false } });
    });

    it('does not let a clean scan of another slice lift the score while an earlier scan\'s findings are open', async () => {
      const on = (day, worstSeverity) => ({ ...scanned('security', worstSeverity), agent_id: `run-${day}`, assessed_at: new Date(`2026-09-0${day}T09:00:00Z`) });
      const filed = (day, number, overrides) => issue(number, { createdAt: `2026-09-0${day}T09:30:00Z`, ...overrides });
      const scans = [on(3, 8), on(6, 0)];
      const held = await read(scans, tracked([filed(3, 1), filed(3, 2), filed(3, 3, closed)]));
      expect(held.security).toMatchObject({ score: 58, findings: { status: 'open', open: 2, scannedAt: '2026-09-03T09:00:00.000Z' }, window: { score: 100 } });
      expect(held.quality.score).toBe(58);
      // The worst scan that still has a finding open sets the score; one whose findings are closed does not.
      const several = [on(1, 10), on(2, 7), on(3, 5), on(6, 0)];
      const early = { closedAt: '2026-09-01T20:00:00Z', state: 'closed', stateReason: 'COMPLETED' };
      expect((await read(several, tracked([filed(1, 1, early), filed(2, 2), filed(3, 3)]))).security.score).toBe(66);

      const done = await read(scans, tracked([filed(3, 1, closed), filed(3, 2, closed), filed(3, 3, closed)]));
      expect(done.security.score).toBe(100);
      expect(done.security).not.toHaveProperty('findings');
      // Nobody knows whether the earlier findings are open, so the page must not say that nothing is.
      const untold = await read(scans, async () => ({ ok: false, reason: 'not-read-yet', refreshing: true }));
      expect(untold.security).toMatchObject({ score: 100, findings: { status: 'unknown' } });
      expect(untold.quality.tracker).toEqual({ readAt: null, failedAt: null, refreshing: true });
    });

    it('does not bring back the score of a severe finding that is fixed through an issue its scan did not file', async () => {
      const ago = (days, hours = 0) => new Date(now - days * 86_400_000 + hours * 3_600_000).toISOString();
      const on = (at, worstSeverity) => ({ ...scanned('security', worstSeverity), agent_id: `run-${at}`, assessed_at: new Date(at) });
      const severe = issue(1, { ...closed, createdAt: ago(25, 0.5), closedAt: ago(25, 1) });
      const parked = issue(2, { createdAt: ago(60) });
      const clean = Array.from({ length: 10 }, (_, index) => on(ago(20 - 2 * index), 0));
      expect((await read([on(ago(25), 9), ...clean], tracked([severe, parked]))).security.score).toBe(100);
      // The same day's second scan filed a lighter issue, which is its own and not the first scan's.
      const sameDay = await read([on(ago(25), 9), on(ago(25, 5), 4), ...clean], tracked([severe, issue(3, { createdAt: ago(25, 6) })]));
      expect(sameDay.security).toMatchObject({ score: 84, findings: { status: 'open', open: 1, scannedAt: ago(25, 5) } });
      // The newest scan does count an older issue: a re-check met it again, and only the lighter new one is closed.
      const recheck = await read([on(ago(9), 7), on(ago(2), 7)], tracked([issue(4, { createdAt: ago(9, 1) }), issue(5, { ...closed, createdAt: ago(2, 1), closedAt: ago(1) })]));
      expect(recheck.security).toMatchObject({ score: 66, findings: { status: 'open', open: 1 } });
    });

    it('reads rows stored by an older release, and a new clean row, by the same table in the summary and the history', async () => {
      const older = { app_id: 'app', category: 'security', agent_id: 'older', assessed_at: '2026-09-01T09:00:00Z', slice: null,
        report: report({ category: 'security', score: 92, worstSeverity: 0 }) };
      const rows = [older, scanned('privacy', 0, { sliceScore: 100 })];
      const { quality } = await read(rows, tracked([]));
      expect(quality.score).toBe(100);
      expect(quality.categories.filter(c => c.score !== null).map(c => c.score)).toEqual([100, 100]);
      const { points } = await getAppQualityHistory({ id: 'app' }, 30, { now, query: async () => ({ rows }), getPeers: async () => [], readFile: async () => null });
      expect([...new Set(points.filter(p => p.score !== null).map(p => p.score))]).toEqual([100]);
      // A row that never carried a severity keeps the score it was stored with.
      expect(qualityScore({ version: 1, score: 71 })).toBe(71);
    });

    it('sends an older install the report and the sync row it already reads', () => {
      const clean = sliceReport({ category: 'security', sliceScore: 100, worstSeverity: 0 });
      // The strict report shape of an older install, which refuses any field it does not know.
      expect(Object.keys(parseAuditQualityReport(sentinel(clean), 'security')).sort()).toEqual(['category', 'confidence', 'coverage',
        'scannedFiles', 'slice', 'sliceScore', 'summary', 'totalFiles', 'version', 'worstSeverity']);
      expect(numericQualityReport(clean)).toEqual({ version: 1, category: 'security', score: 100, worstSeverity: 0,
        coverage: 'broad', confidence: 'high', scannedFiles: 100, totalFiles: 100 });
    });
  });

  it('retains both same-day profile scores across snapshot serialization and counts their domain once', () => {
    const timestamp = '2026-09-10T10:00:00Z';
    const rows = ['better-complexity', 'simplify'].map((category, index) =>
      ({ category, assessedAt: timestamp, report: report({ category, score: index ? 80 : 40 }) }));
    const saved = classifyQualitySnapshot(serializeQualitySnapshot('a'.repeat(64),
      rows.map(row => ({ ...row.report, assessedAt: timestamp }))));
    expect(saved.records.map(row => [row.category, row.score]).sort()).toEqual([['better-complexity', 40], ['simplify', 80]]);
    const history = buildAppQualityHistory(rows, 1, Date.parse(timestamp));
    expect(history.points[0]).toMatchObject({ score: 80, ratedCategories: 1, categories: {
      'better-complexity': { score: 40 }, simplify: { score: 80 }, 'code-simplification': { score: 80 },
    } });
  });

  it('names every legacy series a consolidated domain row folds in, measured or not', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const rows = [
      ['ux', 74, '2026-09-10T09:00:00Z'], ['ux', 58, '2026-09-09T09:00:00Z'],
      ['design', 84, '2026-07-01T09:00:00Z'], ['design-usability', 80, '2026-09-10T10:00:00Z'],
    ].map(([category, score, at]) => ({ category, assessedAt: at, report: report({ category, score }) }));
    const row = summarizeAppQuality(rows, now).categories.find(c => c.id === 'design-usability');
    expect(row.members.map(({ id, score, stale }) => [id, score, stale])).toEqual([
      ['design-usability', 80, false], ['design', 84, true], ['ux', 74, false], ['mobile-responsive', null, false],
    ]);
    expect(row.members.find(m => m.id === 'ux').label).toBe('UX');
    expect(summarizeAppQuality(rows, now).categories.find(c => c.id === 'security')).not.toHaveProperty('members');
  });

  it('selects the same numeric winner for local and published records at an exact timestamp tie', () => {
    const at = '2026-09-10T10:00:00.000Z';
    const a = { category: 'security', assessedAt: at, agentId: 'a', report: report({ category: 'security', score: 40 }) };
    const b = { category: 'security', assessedAt: at, agentId: 'z', report: report({ category: 'security', score: 84 }) };
    const compact = serializeQualitySnapshot('a'.repeat(64), [a, b].map(({ assessedAt, report: value }) => ({ ...value, assessedAt })));
    const saved = classifyQualitySnapshot(compact).records[0];
    const release = { category: saved.category, assessedAt: saved.assessedAt, sourcePeerName: 'Release snapshot',
      report: { version: 1, ...saved, summary: 'Published' } };
    delete release.report.assessedAt;
    delete release.report.measurementId;
    const select = rows => summarizeAppQuality(dailyQualityRecords(rows), Date.parse(at)).categories.find(c => c.id === 'security').score;
    expect(select([a, b, release])).toBe(saved.score);
    expect(select([release, b, a])).toBe(saved.score);
    expect(dailyQualityRecords([a, b, release]).every(r => !r.sourcePeerName)).toBe(true);
  });

  it('keeps a local applicability ruling when the same run is present in the release snapshot', () => {
    const local = { category: 'security', assessedAt: '2026-09-10T10:00:00Z', agentId: 'local', report: report({
      category: 'security', score: null, coverage: 'not-applicable', scannedFiles: 0, totalFiles: 0,
    }) };
    const release = { ...local, agentId: null, sourcePeerName: 'Release snapshot' };
    const daily = dailyQualityRecords([local, release]);
    expect(daily[0].agentId).toBe('local');
    expect(summarizeAppQuality(daily, Date.parse('2026-09-10T12:00:00Z')).categories.find(c => c.id === 'security'))
      .toMatchObject({ applicable: false, coverage: 'not-applicable' });
  });

  it('shows retired numeric history separately from the active overall score', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const active = { category: 'security', assessedAt: '2026-09-10T10:00:00Z', report: report({ category: 'security', score: 80 }) };
    const retired = { category: 'retired-audit', assessedAt: '2026-09-10T09:00:00Z', report: report({ category: 'retired-audit', score: 40 }) };
    const history = buildAppQualityHistory([active, retired], 1, now);
    expect(history.additionalCategories).toEqual([{ id: 'retired-audit', label: 'Retired audit' }]);
    expect(history.points[0]).toMatchObject({ score: 80, ratedCategories: 1, categories: { 'retired-audit': { score: 40 } } });
  });

  it.each([
    [report, 12710, 12721, 'broad'],
    [sliceReport, 95, 100, 'broad'],
    [report, 949, 1000, 'partial'],
  ])('counts qualifying near-complete scans without altering stored evidence', async (makeReport, scannedFiles, totalFiles, coverage) => {
    const evidence = makeReport({ scannedFiles, totalFiles });
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const run = { task, taskType: 'better-complexity', agentId: 'agent-coverage',
      workspacePath: '/repo', success: true, assessedAt };
    expect(await recordAuditQuality(run, {
      readFile: async () => sentinel(evidence), query, ensureSchema: vi.fn(),
    })).toBe(true);
    const stored = JSON.parse(query.mock.calls[0][1][4]);
    expect(stored).toEqual({ ...evidence, coverage });
    const summary = summarizeAppQuality([{ category: run.taskType, report: stored, assessedAt }], Date.parse(assessedAt));
    expect(summary).toMatchObject(coverage === 'broad' ? { score: 58, ratedCategories: 1 } : { score: null, ratedCategories: 0 });
    expect(summary.categories.find(category => category.id === 'code-simplification'))
      .toMatchObject({ coverage, scannedFiles, totalFiles });
    expect(numericQualityReport(stored)).toMatchObject({
      version: 1, coverage, scannedFiles: coverage === 'broad' ? totalFiles : scannedFiles, totalFiles,
    });
    expect(stored.scannedFiles).toBe(scannedFiles);
  });

  // Unique regression: a "broad" claim over a partial scan (5907/8923 files) used to drop the whole run's measurement.
  it('records a broad claim over a partial scan as partial coverage instead of discarding it', () => {
    const parsed = parseAuditQualityReport(sentinel(report({ scannedFiles: 59, totalFiles: 89 })), 'better-complexity');
    expect(parsed).toMatchObject({ coverage: 'partial', score: 58, scannedFiles: 59, totalFiles: 89 });
  });

  it('excludes stale, partial, low-confidence and inapplicable assessments while retaining their breakdown', () => {
    const now = Date.now();
    const records = [
      ['better-complexity', 40, 'broad', 'high', now],
      ['code-quality', 80, 'broad', 'medium', now],
      ['security', 100, 'partial', 'high', now],
      ['ux', 100, 'broad', 'high', now - AUDIT_FRESHNESS_MS - 1],
      ['typing', null, 'not-applicable', 'low', now],
      ['performance', 100, 'broad', 'low', now],
    ].map(([category, score, coverage, confidence, date]) => ({ category, report: report({ category, score, coverage, confidence }), assessedAt: new Date(date).toISOString() }));
    const quality = summarizeAppQuality(records, now);
    expect(quality).toMatchObject({ score: 60, ratedCategories: 2, totalCategories: Object.keys(AUDIT_DEFINITIONS).length });
    expect(quality.categories.find(c => c.id === 'design-usability')).toMatchObject({ score: 100, stale: true });
    expect(summarizeAppQuality().score).toBeNull();
  });

  // The regression: a backend API was reported as "2 of 30 categories" because
  // seven UI audits it cannot have findings for sat in the denominator.
  it('drops categories that cannot apply from the denominator, unless rated evidence says they do', () => {
    const now = Date.now();
    const records = [
      ['code-quality', 80, 'broad', 'high'],
      ['privacy', null, 'not-applicable', 'low'],
      ['mobile-responsive', 58, 'broad', 'high'],
    ].map(([category, score, coverage, confidence]) => ({ category, report: report({ category, score, coverage, confidence }), assessedAt: new Date(now).toISOString() }));
    const quality = summarizeAppQuality(records, now, { inapplicable: { accessibility: 'no user interface found', 'design-usability': 'no user interface found' } });
    const byId = Object.fromEntries(quality.categories.map(c => [c.id, c]));
    expect(byId.accessibility).toMatchObject({ applicable: false, inapplicableReason: 'no user interface found' });
    expect(byId.privacy).toMatchObject({ applicable: false, inapplicableReason: expect.stringMatching(/not applicable/) });
    // Detected as UI-less, but a fresh broad assessment exists: it counts.
    expect(byId['design-usability']).toMatchObject({ applicable: true, inapplicableReason: null });
    expect(quality.applicableCategories).toBe(Object.keys(AUDIT_DEFINITIONS).length - 2);
    expect(quality.score).toBe(69);
  });

  it('surfaces previously stored lifecycle scores under the renamed category', () => {
    const now = Date.now();
    const legacy = {
      category: 'react-lifecycle',
      assessedAt: new Date(now).toISOString(),
      report: report({ category: 'react-lifecycle', score: 74 }),
    };

    expect(summarizeAppQuality([legacy], now).categories.find(category => category.id === 'ui-runtime-bugs'))
      .toMatchObject({ score: 74, coverage: 'broad', stale: false });
    expect(buildAppQualityHistory([legacy], 1, now).points.at(-1).categories['ui-lifecycle'])
      .toMatchObject({ score: 74, coverage: 'broad', confidence: 'high' });
  });

  it('makes database unavailability explicit without failing app management', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [app] = await enrichAppsWithQuality([{ id: 'app' }], { query: vi.fn().mockRejectedValue(new Error('offline')) });
    expect(app.quality).toMatchObject({ unavailable: true, score: null });
    log.mockRestore();
  });

  // The dispatch gate reads only this install's rulings; a peer's describes a
  // different checkout, so the Quality tab must not hide the category on it.
  it('does not let a peer\'s not-applicable ruling mark a category inapplicable here', () => {
    const now = Date.now();
    const peerRow = { category: 'design-usability', sourcePeerId: 'peer-a', sourcePeerName: 'Peer A', assessedAt: new Date(now).toISOString(),
      report: report({ category: 'design-usability', score: null, coverage: 'not-applicable', confidence: 'low' }) };
    const localRow = { ...peerRow, sourcePeerId: undefined, sourcePeerName: undefined };
    expect(summarizeAppQuality([peerRow], now).categories.find(c => c.id === 'design-usability').applicable).toBe(true);
    expect(summarizeAppQuality([localRow], now).categories.find(c => c.id === 'design-usability').applicable).toBe(false);
  });

  // The detail read feeds the repository scan into the summary; a failing scan
  // must cost only the applicability, never the whole quality read.
  it('asks each federated peer once for the whole app list', async () => {
    const peerFetch = vi.fn(async () => new Response(JSON.stringify({ schemaVersion: 1, repositories: {} }), { status: 200 }));
    await enrichAppsWithQuality([
      { id: 'one', repoPath: '/repo/one' },
      { id: 'two', repoPath: '/repo/two' },
    ], {
      now: Date.parse('2026-09-10T12:00:00Z'),
      query: async () => ({ rows: [] }),
      readFile: async () => null,
      getPeers: async () => [{ id: 'peer-a', instanceId: 'instance-a', enabled: true, address: '192.0.2.1', port: 5555 }],
      getOriginInfo: async (path) => ({ host: 'github.com', fullName: path }),
      peerFetch,
    });
    expect(peerFetch).toHaveBeenCalledTimes(1);
    expect(peerFetch.mock.calls[0][0]).toContain('repositories=');
    expect(peerFetch.mock.calls[0][0]).not.toContain('&repository=');
  });

  it('folds the repository-scan verdicts into the summary, and ignores a scan that fails', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const [scanned] = await enrichAppsWithQuality([{ id: 'app' }], {
      query, resolveApplicability: async () => ({ accessibility: 'no user interface found' }),
    });
    expect(scanned.quality.categories.find(c => c.id === 'accessibility')).toMatchObject({ applicable: false, inapplicableReason: 'no user interface found' });
    expect(scanned.quality.applicableCategories).toBe(Object.keys(AUDIT_DEFINITIONS).length - 1);
    const [failed] = await enrichAppsWithQuality([{ id: 'app' }], {
      query, resolveApplicability: async () => { throw new Error('git unavailable'); },
    });
    expect(failed.quality.applicableCategories).toBe(Object.keys(AUDIT_DEFINITIONS).length);
  });

  it('returns identical summaries for multi-app batches when grouping rows by app_id', async () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const apps = [
      { id: 'app-alpha', repoPath: '/repo/alpha' },
      { id: 'app-beta', repoPath: '/repo/beta' },
      { id: 'app-empty', repoPath: '/repo/empty' },
    ];
    const dbRows = [
      { app_id: 'app-beta', category: 'privacy', agent_id: 'b-1', assessed_at: '2026-09-09T10:00:00Z',
        slice: 'server/routes', report: sliceReport({ category: 'privacy', slice: 'server/routes', sliceScore: 84 }) },
      { app_id: 'app-alpha', category: 'security', agent_id: 'a-1', assessed_at: '2026-09-08T10:00:00Z',
        slice: 'server/services', report: sliceReport({ category: 'security', slice: 'server/services', sliceScore: 74 }) },
      { app_id: 'app-alpha', category: 'security', agent_id: 'a-2', assessed_at: '2026-09-10T10:00:00Z',
        slice: 'server/lib', report: sliceReport({ category: 'security', slice: 'server/lib', sliceScore: 84 }) },
      { app_id: 'app-beta', category: 'security', agent_id: 'b-2', assessed_at: '2026-09-10T08:00:00Z',
        slice: 'server/auth', report: sliceReport({ category: 'security', slice: 'server/auth', sliceScore: 66 }) },
    ];
    const deps = {
      now,
      query: vi.fn().mockResolvedValue({ rows: dbRows }),
      getPeers: async () => [],
      readFile: async () => null,
    };

    const batched = await enrichAppsWithQuality(apps, deps);
    const individual = await Promise.all(apps.map(async app => {
      const [single] = await enrichAppsWithQuality([app], {
        ...deps,
        query: vi.fn().mockResolvedValue({ rows: dbRows.filter(row => row.app_id === app.id) }),
      });
      return single;
    }));

    expect(batched).toEqual(individual);
    expect(batched[0].quality).toMatchObject({ score: 84, ratedCategories: 1 });
    expect(batched[1].quality).toMatchObject({ score: 75, ratedCategories: 2 });
    expect(batched[2].quality).toMatchObject({ score: null, ratedCategories: 0 });
  });

  it('validates each record at most once with historicalQualityReportSchema.safeParse in buildAppQualityHistory', () => {
    const now = Date.parse('2026-09-10T12:00:00Z');
    const parseReads = new Map();
    const trackedReport = (id, baseReport) => {
      const { summary, ...rest } = baseReport;
      parseReads.set(id, 0);
      return Object.defineProperty({ ...rest }, 'summary', {
        enumerable: true,
        get() {
          parseReads.set(id, parseReads.get(id) + 1);
          return summary;
        },
      });
    };
    const records = [
      { category: 'security', agentId: 'sec-1', assessedAt: '2026-07-01T10:00:00Z', report: trackedReport('sec-1', sliceReport({ category: 'security', sliceScore: 70 })) },
      { category: 'security', agentId: 'sec-2', assessedAt: '2026-08-15T10:00:00Z', report: trackedReport('sec-2', sliceReport({ category: 'security', sliceScore: 82 })) },
      { category: 'privacy', agentId: 'priv-1', assessedAt: '2026-08-20T10:00:00Z', report: trackedReport('priv-1', report({ category: 'privacy', score: 88 })) },
      { category: 'better-complexity', agentId: 'bc-1', assessedAt: '2026-09-01T10:00:00Z', report: trackedReport('bc-1', sliceReport({ category: 'better-complexity', sliceScore: 76 })) },
      { category: 'accessibility', agentId: 'a11y-1', assessedAt: '2026-09-09T10:00:00Z', report: trackedReport('a11y-1', sliceReport({ category: 'accessibility', sliceScore: 91 })) },
    ];
    const history = buildAppQualityHistory(records, 90, now);
    expect(history.points).toHaveLength(90);
    for (const [id, count] of parseReads) {
      expect(count, `record ${id} should be validated at most once`).toBeLessThanOrEqual(1);
    }
    const totalReads = [...parseReads.values()].reduce((sum, n) => sum + n, 0);
    expect(totalReads).toBeGreaterThan(0);
    expect(totalReads).toBeLessThanOrEqual(records.length);
  });
});

it('retains historical scores without hindsight, expires old evidence, and rolls each day the same way as the live summary', () => {
  const now = Date.parse('2026-09-10T12:00:00Z');
  const rows = [
    { category: 'better-complexity', assessedAt: '2026-08-01T12:00:00Z', report: report({ score: 40 }) },
    { category: 'better-complexity', assessedAt: '2026-09-08T12:00:00Z', report: sliceReport({ sliceScore: 58 }) },
    { category: 'better-complexity', assessedAt: '2026-09-09T12:00:00Z', report: report({ score: 74 }) },
    { category: 'security', assessedAt: '2026-09-10T10:00:00Z', report: report({ category: 'security', score: 84 }) },
  ];
  const { points } = buildAppQualityHistory(rows, 90, now);
  expect(points.find(p => p.date === '2026-07-31').score).toBeNull();
  expect(points.find(p => p.date === '2026-08-01')).toMatchObject({ score: 40, ratedCategories: 1 });
  expect(points.find(p => p.date === '2026-09-01').score).toBeNull();
  expect(points.find(p => p.date === '2026-09-08')).toMatchObject({ score: 58, ratedCategories: 1 });
  // 09-09 uses the newest qualifying run (74) directly (08-01 has expired); the next day adds security (84).
  expect(points.find(p => p.date === '2026-09-09')).toMatchObject({ score: 74, ratedCategories: 1 });
  expect(points.at(-1)).toMatchObject({ score: 79, ratedCategories: 2 });
  expect(points.at(-1).categories['better-complexity']).toMatchObject({ score: 74, coverage: 'broad', confidence: 'high' });
});


it('records honest unscored partial Deep evidence without inventing a score or contributing to overall quality', async () => {
  const partial = report({ category: 'observability', score: null, worstSeverity: 0, coverage: 'partial', confidence: 'low',
    summary: '169 assigned files signal-scanned; substantive review incomplete and category score unavailable.', scannedFiles: 169, totalFiles: 10636 });
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const run = { task: { ...task, metadata: { ...task.metadata, auditDepth: 'deep' } }, taskType: 'observability',
    agentId: 'agent-partial', workspacePath: '/repo', success: true, assessedAt };
  expect(await recordAuditQuality(run, { readFile: async () => sentinel(partial), query, ensureSchema: vi.fn() })).toBe(true);
  expect(JSON.parse(query.mock.calls[0][1][4])).toEqual(partial);
  const summary = summarizeAppQuality([{ category: 'observability', report: partial, assessedAt, agentId: 'agent-partial' }], Date.parse(assessedAt));
  expect(summary).toMatchObject({ score: null, ratedCategories: 0 });
  expect(summary.categories.find(category => category.id === 'reliability-error-handling')).toMatchObject({ score: null, coverage: 'partial' });
  expect(parseAuditQualityReport(sentinel({ ...partial, coverage: 'broad', scannedFiles: 10636 }), 'observability')).toBeNull();
  expect(parseAuditQualityReport(sentinel({ ...partial, scannedFiles: 0 }), 'observability')).toBeNull();
  expect(auditQualityInstructions('observability')).toContain('For partial coverage, use sliceScore:null');
});

// The code-quality lane's triage output (#12085): a ranked list under a
// `Recommended next audits` heading in the completion summary.
describe('parseRecommendedAudits', () => {
  it('reads the ranked list under the heading, stripping markers and stopping at the block end', () => {
    const summary = [
      'Reviewed server/routes. Filed 2 issues.',
      '## Recommended next audits',
      '1. better-structural-drift — three hand-synced registries drifted: server/lib/navManifest.js, client/src/lib/navPresentation.js',
      '2) better-runtime-safety — floating promises in socket handlers: server/services/sockets/',
      '- error-handling — unhandled fetch failures: client/src/services/api.js',
      '4. extra-lane — should be ignored beyond three',
      '',
      'QUALITY_AUDIT_JSON: {"version":1}',
    ].join('\n');
    expect(parseRecommendedAudits(summary)).toEqual([
      'better-structural-drift — three hand-synced registries drifted: server/lib/navManifest.js, client/src/lib/navPresentation.js',
      'better-runtime-safety — floating promises in socket handlers: server/services/sockets/',
      'error-handling — unhandled fetch failures: client/src/services/api.js',
    ]);
  });

  it('accepts a bold or plain heading and stops at the next heading', () => {
    const summary = '**Recommended next audits**\n1. ux — buried primary action: client/src/pages/Apps.jsx\n## Next\n2. privacy — not part of the block';
    expect(parseRecommendedAudits(summary)).toEqual(['ux — buried primary action: client/src/pages/Apps.jsx']);
  });

  it('returns an empty list for a summary with no block, a heading with no list, or a non-string', () => {
    expect(parseRecommendedAudits('Reviewed and filed nothing.')).toEqual([]);
    expect(parseRecommendedAudits('## Recommended next audits\n\n1. late — after a blank line')).toEqual([]);
    expect(parseRecommendedAudits(null)).toEqual([]);
  });
});
