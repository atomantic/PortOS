// The feature priority scope in the audit prompt (#18524): which lanes it narrows, which it must not, and that an
// install with nothing to say gets the prompt it always got.
import { describe, it, expect } from 'vitest';
import {
  AUDIT_FRESHNESS_MS,
  auditQualityInstructions,
  buildAppQualityHistory,
  dailyQualityRecords,
  summarizeAppQuality,
} from './auditQuality.js';
import { ACTIVE_AUDIT_DOMAIN_IDS, CONSOLIDATED_AUDIT_DOMAINS } from './auditDomains.js';
import { AUDIT_DEFINITIONS, AUDIT_TASK_TYPE_LIST } from './auditCatalog.js';
import { FEATURE_AREAS } from './featureAreas.js';

const HEADING = '## Feature priority scope';
const APP = { id: 'portos-default', name: 'PortOS', deploymentModel: 'One person, private network.' };

const dormant = { label: 'Dormant Area', globs: ['server/services/dormant*', 'client/src/pages/Dormant!(Keep*)'] };
const lowUse = { label: 'Low Use Area', globs: ['server/{routes,services}/lowuse*'] };
const daily = { label: 'Daily Area', globs: ['server/services/daily/**'] };
const SCOPE = { exempt: false, p0: [daily], p2: [lowUse], p3: [dormant] };

const EXEMPT_TYPES = ['security', 'privacy', 'data-integrity-safety', ...CONSOLIDATED_AUDIT_DOMAINS['data-integrity-safety'].members];
const NON_EXEMPT_TYPES = AUDIT_TASK_TYPE_LIST.filter((id) => !EXEMPT_TYPES.includes(id));

const section = (prompt) => {
  const start = prompt.indexOf(HEADING);
  return start === -1 ? '' : prompt.slice(start, prompt.indexOf('## Reachability check'));
};

describe('feature priority scope in audit instructions', () => {
  it.each(ACTIVE_AUDIT_DOMAIN_IDS)('%s: a scope with nothing to say leaves the prompt byte-identical', (id) => {
    const unscoped = auditQualityInstructions(id, APP);
    expect(unscoped).not.toContain(HEADING);
    const silent = [
      undefined,
      null,
      {},
      { exempt: false, p0: [], p2: [], p3: [] },
      // An area with no globs names no path, so it has nothing to scope.
      { exempt: false, p0: [{ label: 'Empty', globs: [] }], p2: [{ label: 'Malformed' }], p3: [null] },
    ];
    for (const priorityScope of silent) {
      expect(auditQualityInstructions(id, APP, { priorityScope })).toBe(unscoped);
    }
    expect(auditQualityInstructions(id, APP, {})).toBe(unscoped);
  });

  it('covers every exempt and non-exempt audit type the catalog can dispatch', () => {
    expect(EXEMPT_TYPES.filter(id => AUDIT_TASK_TYPE_LIST.includes(id))).toEqual(['security', 'privacy', 'data-integrity-safety']);
    expect(NON_EXEMPT_TYPES).toHaveLength(13);
  });

  it.each(NON_EXEMPT_TYPES)('%s: takes P3 out of the inventory and carries the P2 and P0 rules', (id) => {
    const prompt = auditQualityInstructions(id, APP, { priorityScope: SCOPE });
    const text = section(prompt);
    // The scope sits after the report contract and before the reachability section, and replaces nothing.
    expect(prompt.replace(text, '')).toBe(auditQualityInstructions(id, APP));
    expect(text).toContain('remove every path matching these globs from the step 1 inventory');
    expect(text).toContain('totalFiles and scannedFiles count only the inventory that remains');
    expect(text).toContain('never choose one as the slice or name it in AUDIT_SLICE');
    expect(text).toContain('A verified defect in P3 code met while tracing something else is still filed.');
    expect(text).toContain('  - Dormant Area: `server/services/dormant*`, `client/src/pages/Dormant!(Keep*)`');
    expect(text).toContain('- P2: file or fix verified functional or reliability defects only. No polish, micro-optimization, refactor, copy or speculative test work.\n  - Low Use Area: `server/{routes,services}/lowuse*`');
    // P0 is only a tie-break, so it is named without patterns.
    expect(text).toContain('- P0: the first tie-break after severity and user impact, ahead of churn and fan-in, and preferred when rotating slices.\n  - Daily Area\n');
    expect(text).not.toContain('server/services/daily');
    expect(text).toContain('it belongs to a P0 or normally used (P1) area, or is shared code.');
    expect(text).toContain('do not restate tiers, these lists or this section in issues, pull requests or commit messages');
    expect(text).not.toContain('stay fully in scope');
  });

  it.each(EXEMPT_TYPES)('%s: keeps P3 fully in scope and excludes nothing', (id) => {
    const text = section(auditQualityInstructions(id, APP, { priorityScope: SCOPE }));
    expect(text).toContain('P3 areas stay fully in scope for this lane and nothing is removed from the inventory');
    expect(text).toContain('still shares the server, database, credentials and host privileges');
    expect(text).toContain('  - Dormant Area: `server/services/dormant*`, `client/src/pages/Dormant!(Keep*)`');
    expect(text).toContain('do not restate tiers, these lists or this section in issues, pull requests or commit messages');
    expect(text).not.toMatch(/remove every path|out of scope|--exclude|totalFiles/);
    // The narrowing tiers mean nothing to a lane that audits the whole repository.
    expect(text).not.toMatch(/Low Use Area|Daily Area|- P2|- P0|audited as P1/);
  });

  it.each(EXEMPT_TYPES)('%s: says nothing when no area is dormant, whatever the other tiers hold', (id) => {
    const priorityScope = { exempt: true, p0: [daily], p2: [lowUse], p3: [] };
    expect(auditQualityInstructions(id, APP, { priorityScope })).toBe(auditQualityInstructions(id, APP));
  });

  it('decides exemption from the task type, so a wrong flag on the scope cannot narrow a security audit', () => {
    const text = section(auditQualityInstructions('security', APP, { priorityScope: { ...SCOPE, exempt: false } }));
    expect(text).toContain('stay fully in scope');
    const narrowed = section(auditQualityInstructions('performance-efficiency', APP, { priorityScope: { ...SCOPE, exempt: true } }));
    expect(narrowed).toContain('remove every path matching these globs');
  });

  it('lists only the tiers that have an area', () => {
    const onlyP2 = section(auditQualityInstructions('accessibility', APP, { priorityScope: { p2: [lowUse] } }));
    expect(onlyP2).toContain('- P2:');
    expect(onlyP2).not.toMatch(/- P3|- P0|--exclude/);
    expect(onlyP2).toContain('normally used (P1) area');
  });

  it('hands the complexity lanes a ready command that excludes every P3 glob, and no other lane', () => {
    const command = "npm run quality:complexity -- --exclude 'server/services/dormant*' --exclude 'client/src/pages/Dormant!(Keep*)'";
    for (const id of ['better-complexity', 'code-simplification']) {
      expect(section(auditQualityInstructions(id, APP, { priorityScope: SCOPE }))).toContain(command);
    }
    for (const id of ['architecture-maintainability', 'performance-efficiency', 'security']) {
      expect(section(auditQualityInstructions(id, APP, { priorityScope: SCOPE }))).not.toContain('--exclude');
    }
    // Nothing dormant: the shipped command already covers the right files.
    expect(auditQualityInstructions('better-complexity', APP, { priorityScope: { p2: [lowUse] } })).not.toContain('--exclude');
  });

  const CATALOG = { exempt: false, catalog: true, p0: ['brain'], p2: ['jira'], p3: ['docker-containment', 'x'] };

  it('names PortOS areas by id and hands over one inventory command, with no patterns', () => {
    const text = section(auditQualityInstructions('performance-efficiency', APP, { priorityScope: CATALOG }));
    expect(text).toContain('`npm run -s audit:areas -- --inventory --p0=brain --p2=jira --p3=docker-containment,x`');
    expect(text).toContain('totalFiles and scannedFiles count only the inventory that remains');
    expect(text).toContain('A verified defect in P3 code met while tracing something else is still filed.');
    expect(text).toContain('- P2: file or fix verified');
    expect(text).toContain('- P0: the first tie-break');
    expect(text).not.toMatch(/matchesGlob|\*|--exclude/);
    expect(section(auditQualityInstructions('better-complexity', APP, { priorityScope: CATALOG })))
      .toContain('npm run quality:complexity -- --exclude-area=docker-containment,x\n');
  });

  it.each(EXEMPT_TYPES)('%s: the PortOS command keeps P3 files and removes nothing', (id) => {
    const text = section(auditQualityInstructions(id, APP, { priorityScope: CATALOG }));
    expect(text).toContain('`npm run -s audit:areas -- --inventory --keep-p3 --p3=docker-containment,x`');
    expect(text).toContain('nothing is removed from the inventory');
    expect(text).not.toMatch(/--p0|--p2|out of scope|--exclude|totalFiles/);
  });

  it('keeps the PortOS section under 2 KB however today\'s area catalog splits across the tiers', () => {
    const ids = FEATURE_AREAS.map((area) => area.id);
    const half = Math.ceil(ids.length / 2);
    const splits = [
      { p0: [], p2: [], p3: ids },
      { p0: ids.slice(0, 1), p2: ids.slice(1, 2), p3: ids.slice(2) },
      { p0: ids.slice(half), p2: [], p3: ids.slice(0, half) },
    ];
    for (const split of splits) {
      for (const id of ['better-complexity', 'security']) {
        const text = section(auditQualityInstructions(id, APP, { priorityScope: { catalog: true, ...split } }));
        expect(Buffer.byteLength(text)).toBeGreaterThan(0);
        expect(Buffer.byteLength(text)).toBeLessThan(2048);
      }
    }
  });

  it('says nothing for a PortOS scope with no areas', () => {
    const priorityScope = { exempt: false, catalog: true, p0: [], p2: [], p3: [] };
    expect(auditQualityInstructions('better-complexity', APP, { priorityScope })).toBe(auditQualityInstructions('better-complexity', APP));
  });

  it('reads labels and globs only, so no usage count, date or tier source can reach the prompt', () => {
    const leaky = { ...dormant, activeDays30: 4242, lastActiveDay: '2020-02-29', source: 'feature-off', tier: 'P3', areaId: 'dormant-area-id', visits: 7373 };
    const priorityScope = { exempt: false, evidenceDays: 5151, p0: [{ ...daily, source: 'learned', activeDays30: 6262 }], p2: [{ ...lowUse, source: 'pinned' }], p3: [leaky] };
    for (const id of ['performance-efficiency', 'security']) {
      const text = section(auditQualityInstructions(id, APP, { priorityScope }));
      expect(text).toContain('Dormant Area');
      expect(text).not.toMatch(/4242|2020-02-29|feature-off|dormant-area-id|7373|5151|6262|learned|pinned/);
      expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    }
  });
});

function referenceBuildAppQualityHistory(records, days, now) {
  const dayMs = 86400000;
  const today = Math.floor(now / dayMs) * dayMs;
  const sorted = dailyQualityRecords(records.filter(r => Number.isFinite(Date.parse(r.assessedAt))));
  const additionalCategories = [...new Set(sorted.map(record => record.category)
    .filter(id => !Object.hasOwn(AUDIT_DEFINITIONS, id) && /^[a-z][a-z0-9-]{0,63}$/.test(id)))]
    .sort().map(id => ({ id, label: id.replaceAll('-', ' ').replace(/^./, ch => ch.toUpperCase()) }));
  const latest = new Map();
  let known = [];
  let cursor = 0;
  const points = [];
  for (let day = today - (days - 1) * dayMs; day <= today; day += dayMs) {
    const asOf = Math.min(day + dayMs - 1, now);
    while (cursor < sorted.length && Date.parse(sorted[cursor].assessedAt) <= asOf) {
      const record = sorted[cursor++];
      latest.set(record.category, record);
      known.push(record);
    }
    known = known.filter(record => Date.parse(record.assessedAt) >= asOf - AUDIT_FRESHNESS_MS || latest.get(record.category) === record);
    const summary = summarizeAppQuality(known, asOf, { includeHistoricalCategories: true });
    points.push({
      date: new Date(day).toISOString().slice(0, 10),
      score: summary.score,
      ratedCategories: summary.ratedCategories,
      categories: Object.fromEntries(summary.categories.map(c => [c.id, {
        score: c.stale ? null : c.score,
        coverage: c.window.runs > 0 ? c.window.coverage : c.coverage,
        confidence: (c.window.runs > 0 ? c.window.confidence : c.confidence) ?? null,
      }])),
    });
  }
  return { days, totalCategories: Object.keys(AUDIT_DEFINITIONS).length, additionalCategories, points };
}

describe('buildAppQualityHistory incremental sweep equivalence', () => {
  it('matches reference daily-summary computation across domains, aliases, slices, peers, releases, and 30-day boundaries', () => {
    const now = Date.parse('2026-09-10T16:00:00.000Z');
    const v1 = (category, score, overrides = {}) => ({
      version: 1, category, score, worstSeverity: 3, coverage: 'broad', confidence: 'high',
      summary: `v1 ${category}`, scannedFiles: 100, totalFiles: 100, ...overrides,
    });
    const v2 = (category, slice, sliceScore, overrides = {}) => ({
      version: 2, category, slice, sliceScore, worstSeverity: 2, coverage: 'broad', confidence: 'high',
      summary: `v2 ${category} ${slice}`, scannedFiles: 100, totalFiles: 100, ...overrides,
    });

    const records = [
      // Pre-window stale records (older than 90 + 30 days) for both active and historical series
      { category: 'security', agentId: 'sec-old', assessedAt: '2026-04-01T10:00:00Z', report: v1('security', 40) },
      { category: 'retired-audit', agentId: 'ret-old', assessedAt: '2026-04-15T10:00:00Z', report: v1('retired-audit', 55) },

      // Legacy alias (react-lifecycle -> ui-lifecycle) feeding consolidated domain ui-runtime-bugs
      { category: 'react-lifecycle', agentId: 'rl-1', assessedAt: '2026-07-05T08:00:00Z', slice: 'client/src/hooks',
        report: v2('react-lifecycle', 'client/src/hooks', 62) },
      { category: 'app-bugs', agentId: 'ab-1', assessedAt: '2026-07-10T08:00:00Z', slice: 'server/routes',
        report: v2('app-bugs', 'server/routes', 74) },
      // Consolidated domain-native run isolates older member runs once present
      { category: 'ui-runtime-bugs', agentId: 'urb-1', assessedAt: '2026-07-15T09:00:00Z', slice: 'server/services',
        report: v2('ui-runtime-bugs', 'server/services', 88) },
      // Newer member run after domain-native run stays eligible
      { category: 'app-bugs', agentId: 'ab-2', assessedAt: '2026-07-20T09:00:00Z', slice: 'server/services',
        report: v2('app-bugs', 'server/services', 81) },

      // Same-day local slice vs same-day slice-less evidence and imported peer runs
      { category: 'security', agentId: 'sec-sliceless', assessedAt: '2026-08-01T12:00:00Z',
        report: v1('security', 50) },
      { category: 'security', agentId: 'sec-slice', assessedAt: '2026-08-01T10:00:00Z', slice: 'server/lib',
        report: v2('security', 'server/lib', 91) },
      // Imported peer earlier on same day should not displace local slice
      { category: 'security', sourcePeerId: 'peer-a', assessedAt: '2026-08-01T09:00:00Z',
        report: v1('security', 45) },
      // Imported peer strictly newer on same day should lead
      { category: 'security', sourcePeerId: 'peer-a', assessedAt: '2026-08-01T14:00:00Z',
        report: v1('security', 77) },

      // Release snapshot deduplication (covered day-only snapshot + standalone release snapshot)
      { category: 'security', sourcePeerName: 'Release snapshot', assessedAt: '2026-08-01',
        report: v1('security', 77) },
      { category: 'privacy', sourcePeerName: 'Release snapshot', assessedAt: '2026-08-05',
        report: v1('privacy', 84) },

      // Exact 30-day freshness boundary + non-qualifying partial run becoming stale
      { category: 'accessibility', agentId: 'a11y-partial', assessedAt: '2026-08-08T12:00:00Z',
        report: v2('accessibility', 'client/src/pages', 66, { coverage: 'partial', scannedFiles: 20 }) },
      { category: 'api-contract', agentId: 'api-exact', assessedAt: new Date(now - AUDIT_FRESHNESS_MS).toISOString(),
        report: v2('api-contract', 'server/routes', 93) },
      { category: 'api-contract', agentId: 'api-expired', assessedAt: new Date(now - AUDIT_FRESHNESS_MS - 1000).toISOString(),
        report: v2('api-contract', 'server/routes', 42) },

      // Newer partial run must not erase fresh qualifying score until qualifying run expires
      { category: 'better-complexity', agentId: 'bc-qual', assessedAt: '2026-08-12T10:00:00Z',
        report: v2('better-complexity', 'server/lib', 85) },
      { category: 'better-complexity', agentId: 'bc-part', assessedAt: '2026-08-14T10:00:00Z',
        report: v2('better-complexity', 'server/lib', 52, { coverage: 'partial', scannedFiles: 40 }) },

      // Invalid report, invalid timestamp, and future-dated record
      { category: 'security', agentId: 'sec-invalid', assessedAt: '2026-08-20T10:00:00Z',
        report: { version: 1, category: 'security', score: 999 } },
      { category: 'security', agentId: 'sec-bad-date', assessedAt: 'not-a-date', report: v1('security', 10) },
      { category: 'security', agentId: 'sec-future', assessedAt: '2026-09-15T10:00:00Z', report: v1('security', 99) },
    ];

    for (const days of [30, 90, 365]) {
      const actual = buildAppQualityHistory(records, days, now);
      const expected = referenceBuildAppQualityHistory(records, days, now);
      expect(actual).toEqual(expected);
    }
  });

  it('preserves exact-tie semantics for valid/malformed records in both input orders across fresh, expiry, and pre-window days', () => {
    const now = Date.parse('2026-09-10T16:00:00.000Z');
    const makePartialPair = (category, assessedAt, score) => {
      const baseReport = {
        version: 1,
        category,
        score,
        worstSeverity: 4,
        coverage: 'partial',
        confidence: 'medium',
        scannedFiles: 25,
        totalFiles: 100,
      };
      return {
        valid: { category, agentId: `${category}-valid`, assessedAt, report: { ...baseReport, summary: 'Valid partial summary' } },
        malformed: { category, agentId: `${category}-malformed`, assessedAt, report: { ...baseReport, summary: '   ' } },
      };
    };
    const makeBroadPair = (category, assessedAt, score) => {
      const baseReport = {
        version: 1,
        category,
        score,
        worstSeverity: 2,
        coverage: 'broad',
        confidence: 'high',
        scannedFiles: 100,
        totalFiles: 100,
      };
      return {
        valid: { category, agentId: `${category}-valid`, assessedAt, report: { ...baseReport, summary: 'Valid broad summary' } },
        malformed: { category, agentId: `${category}-malformed`, assessedAt, report: { ...baseReport, summary: '' } },
      };
    };

    // Active window tied pair that expires mid-range (assessed 2026-08-05, expires on 2026-09-05)
    const activeSecurity = makePartialPair('security', '2026-08-05T12:00:00Z', 62);
    // Pre-window tied pair (older than 30d + 30d freshness window before 2026-09-10)
    const preWindowPrivacy = makePartialPair('privacy', '2026-05-01T12:00:00Z', 58);
    // Qualifying broad vs malformed exact tie that expires mid-range
    const activeApi = makeBroadPair('api-contract', '2026-08-05T12:00:00Z', 84);

    const validFirst = [
      preWindowPrivacy.valid, preWindowPrivacy.malformed,
      activeSecurity.valid, activeSecurity.malformed,
      activeApi.valid, activeApi.malformed,
    ];
    const malformedFirst = [
      preWindowPrivacy.malformed, preWindowPrivacy.valid,
      activeSecurity.malformed, activeSecurity.valid,
      activeApi.malformed, activeApi.valid,
    ];

    for (const ordered of [validFirst, malformedFirst]) {
      for (const days of [30, 90]) {
        const actual = buildAppQualityHistory(ordered, days, now);
        const expected = referenceBuildAppQualityHistory(ordered, days, now);
        expect(actual).toEqual(expected);
      }
    }

    // Explicit assertions on the active/expiry/pre-window transitions for both input orders
    const histValidFirst = buildAppQualityHistory(validFirst, 90, now);
    const histMalformedFirst = buildAppQualityHistory(malformedFirst, 90, now);
    const pointOn = (hist, date) => hist.points.find(p => p.date === date);

    // While fresh (2026-08-10): stable newest-first picks the first exact tie
    expect(pointOn(histValidFirst, '2026-08-10').categories.security).toEqual({
      score: 62, coverage: 'partial', confidence: 'medium',
    });
    expect(pointOn(histMalformedFirst, '2026-08-10').categories.security).toEqual({
      score: null, coverage: 'unavailable', confidence: null,
    });

    // After 30-day expiration (2026-09-06): latest-per-category retention keeps the last exact tie
    expect(pointOn(histValidFirst, '2026-09-06').categories.security).toEqual({
      score: null, coverage: 'unavailable', confidence: null,
    });
    expect(pointOn(histMalformedFirst, '2026-09-06').categories.security).toEqual({
      score: null, coverage: 'partial', confidence: 'medium',
    });

    // Pre-window tied records on day 1 (2026-06-13): latest-per-category retention keeps the last exact tie
    const firstDate = histValidFirst.points[0].date;
    expect(pointOn(histValidFirst, firstDate).categories.privacy).toEqual({
      score: null, coverage: 'unavailable', confidence: null,
    });
    expect(pointOn(histMalformedFirst, firstDate).categories.privacy).toEqual({
      score: null, coverage: 'partial', confidence: 'medium',
    });
  });
});
