import { describe, expect, it } from 'vitest';
import {
  QUICK_DURATION_MINUTES,
  buildCognitiveDrillConfig,
  buildQuickDrillConfig,
  composeQuickSession,
  deriveQuickObservedDurations,
  estimateQuickDrillDurationSec,
  normalizeQuickDurationMinutes,
} from './postQuickSession.js';

describe('postQuickSession', () => {
  it('accepts only the persisted Quick duration presets', () => {
    expect(QUICK_DURATION_MINUTES).toEqual([3, 5, 10, 15]);
    expect(normalizeQuickDurationMinutes(10)).toBe(10);
    expect(normalizeQuickDurationMinutes('15')).toBe(15);
    expect(normalizeQuickDurationMinutes(7)).toBe(5);
  });

  it('keeps new-install estimates stable until three local observations exist', () => {
    const candidate = { type: 'multiplication', source: 'math', quickConfig: { count: 5, steps: 2 } };
    const defaultEstimate = estimateQuickDrillDurationSec(candidate, { multiplication: [2, 4] });
    const refinedEstimate = estimateQuickDrillDurationSec(candidate, { multiplication: [20, 40, 60] });
    expect(defaultEstimate).toBe(30);
    expect(refinedEstimate).toBe(40);
  });

  it('derives task observations without copying prompts or other session content', () => {
    expect(deriveQuickObservedDurations([
      { tasks: [{ type: 'multiplication', totalMs: 12000, questions: [{ prompt: 'private' }] }] },
      { tasks: [{ type: 'multiplication', totalMs: 18000 }] },
    ])).toEqual({ multiplication: [12, 18] });
  });

  it('composes deterministically, prioritizing the recommendation and due reviews', () => {
    const input = {
      durationMinutes: 3,
      domainEntries: [
        { domain: 'math', drills: [{ type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } }, { type: 'powers', source: 'math', cfg: { count: 5 } }] },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
        { domain: 'memory', drills: [{ type: 'memory-sequence', source: 'memory', cfg: { count: 3 }, memoryItemId: 'example-memory' }] },
      ],
      recommendation: { drillType: 'powers' },
      reviewReps: [{ type: 'multiplication', module: 'mental-math', domain: 'math', label: 'Due multiplication', config: { count: 3 } }],
    };
    const first = composeQuickSession(input);
    const second = composeQuickSession(input);

    expect(first).toEqual(second);
    expect(first.selected[0].type).toBe('powers');
    expect(first.selected[1].kind).toBe('review');
    expect(first.selected.some(candidate => candidate.domain === 'cognitive')).toBe(true);
    expect(first.estimatedDurationSec).toBeLessThanOrEqual(first.budgetSec);
  });

  it('counts a long maintenance rep against the budget and explains omissions', () => {
    const plan = composeQuickSession({
      durationMinutes: 3,
      domainEntries: [
        { domain: 'math', drills: [{ type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } }] },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      ],
      reviewReps: [{ type: 'powers', module: 'mental-math', label: 'Due powers', config: { count: 5 } }],
      observedDurations: { powers: [190, 190, 190] },
    });

    expect(plan.selected.map(candidate => candidate.type)).toEqual(['powers']);
    expect(plan.omittedDomains).toEqual(['math', 'cognitive']);
    expect(plan.withinBudget).toBe(true);
  });

  it('deduplicates a skill-review recommendation already covered by a selected matching review rep so other domains fit', () => {
    const plan = composeQuickSession({
      durationMinutes: 3,
      toleranceSec: 0,
      domainEntries: [
        {
          domain: 'math',
          drills: [
            { type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } },
            { type: 'powers', source: 'math', cfg: { count: 5 } },
          ],
        },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
        { domain: 'memory', drills: [{ type: 'memory-sequence', source: 'memory', cfg: { count: 3 }, memoryItemId: 'example-memory' }] },
      ],
      recommendation: { id: 'skill-review:powers:L1', kind: 'skill-review', drillType: 'powers' },
      reviewReps: [{
        skillId: 'powers:L1',
        type: 'powers',
        module: 'mental-math',
        domain: 'math',
        label: 'Due powers L1',
        config: { count: 5, review: true, reviewSkillId: 'powers:L1' },
      }],
      observedDurations: {
        powers: [60, 60, 60],
        multiplication: [60, 60, 60],
        'n-back': [60, 60, 60],
        'memory-sequence': [60, 60, 60],
      },
    });

    // The due review rep leads once without a back-to-back regular powers duplicate,
    // leaving budget for memory (spaced-repetition due priority) and cognitive.
    expect(plan.selected.map(candidate => ({ kind: candidate.kind, type: candidate.type }))).toEqual([
      { kind: 'review', type: 'powers' },
      { kind: 'drill', type: 'memory-sequence' },
      { kind: 'drill', type: 'n-back' },
    ]);
    expect(plan.selected[0].skillId).toBe('powers:L1');
    expect(plan.selected.filter(candidate => candidate.type === 'powers')).toHaveLength(1);
    expect(plan.omittedDomains).toEqual(['math']);
    expect(plan.withinBudget).toBe(true);
  });

  it('does not pin the reviewed drill in candidateForDomain and falls back when a skill-review target is not in reviews', () => {
    // When budget allows a regular math drill after the review rep, math picks its
    // normal candidate (multiplication) instead of pinning the reviewed drill (powers).
    const withRoom = composeQuickSession({
      durationMinutes: 10,
      domainEntries: [
        {
          domain: 'math',
          drills: [
            { type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } },
            { type: 'powers', source: 'math', cfg: { count: 5 } },
          ],
        },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      ],
      recommendation: { id: 'skill-review:powers:L1', kind: 'skill-review', drillType: 'powers' },
      reviewReps: [{ skillId: 'powers:L1', type: 'powers', module: 'mental-math', domain: 'math', label: 'Due powers L1', config: { count: 5 } }],
    });
    expect(withRoom.selected.map(candidate => ({ kind: candidate.kind, type: candidate.type }))).toEqual([
      { kind: 'review', type: 'powers' },
      { kind: 'drill', type: 'n-back' },
      { kind: 'drill', type: 'multiplication' },
    ]);

    // When reviewReps is capped at 2 and does not include the recommended skillId,
    // fall back to recommendationCandidate so the recommendation is not dropped.
    const capped = composeQuickSession({
      durationMinutes: 10,
      domainEntries: [
        {
          domain: 'math',
          drills: [
            { type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } },
            { type: 'powers', source: 'math', cfg: { count: 5 } },
          ],
        },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      ],
      recommendation: { id: 'skill-review:powers:L1', kind: 'skill-review', drillType: 'powers' },
      reviewReps: [
        { skillId: 'multiplication:L1', type: 'multiplication', module: 'mental-math', domain: 'math', label: 'Due multiplication L1', config: { count: 5 } },
        { skillId: 'cognitive:n-back:L0', type: 'n-back', module: 'cognitive', domain: 'cognitive', label: 'Due n-back L0', config: { length: 10 } },
        { skillId: 'powers:L1', type: 'powers', module: 'mental-math', domain: 'math', label: 'Due powers L1', config: { count: 5 } },
      ],
    });
    expect(capped.selected[0]).toMatchObject({ kind: 'drill', type: 'powers' });
  });

  it('compares exact skill identity so a different-level review rep does not suppress a skill-review recommendation', () => {
    const plan = composeQuickSession({
      durationMinutes: 10,
      domainEntries: [
        {
          domain: 'math',
          drills: [
            { type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } },
            { type: 'powers', source: 'math', cfg: { count: 5 } },
          ],
        },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      ],
      recommendation: { id: 'skill-review:multiplication:L1', kind: 'skill-review', drillType: 'multiplication' },
      reviewReps: [{
        skillId: 'multiplication:L2',
        type: 'multiplication',
        module: 'mental-math',
        domain: 'math',
        label: 'Due multiplication L2',
        config: { count: 5, review: true, reviewSkillId: 'multiplication:L2' },
      }],
    });

    // multiplication:L2 does NOT cover skill-review:multiplication:L1, so the regular
    // recommendation candidate is preserved alongside the L2 review rep.
    expect(plan.selected.map(candidate => ({ kind: candidate.kind, type: candidate.type, skillId: candidate.skillId }))).toEqual([
      { kind: 'drill', type: 'multiplication', skillId: undefined },
      { kind: 'review', type: 'multiplication', skillId: 'multiplication:L2' },
      { kind: 'drill', type: 'n-back', skillId: undefined },
    ]);
  });

  it('does not suppress the recommendation candidate when the matching review rep does not fit in budget', () => {
    // 3-minute budget with 0 tolerance (180s):
    // - n-back review estimates at 145s (observed median)
    // - multiplication:L1 review estimates at 45s (default review estimate) -> 145 + 45 = 190s > 180s (does not fit)
    // - regular multiplication drill estimates at 30s (default math estimate) -> 30 + 145 = 175s <= 180s (fits)
    const plan = composeQuickSession({
      durationMinutes: 3,
      toleranceSec: 0,
      domainEntries: [
        {
          domain: 'math',
          drills: [
            { type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } },
            { type: 'powers', source: 'math', cfg: { count: 5 } },
          ],
        },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      ],
      recommendation: { id: 'skill-review:multiplication:L1', kind: 'skill-review', drillType: 'multiplication' },
      reviewReps: [
        { skillId: 'cognitive:n-back:L0', type: 'n-back', module: 'cognitive', domain: 'cognitive', label: 'Due n-back L0', config: { length: 10 } },
        { skillId: 'multiplication:L1', type: 'multiplication', module: 'mental-math', domain: 'math', label: 'Due multiplication L1', config: { count: 5 } },
      ],
      observedDurations: {
        'n-back': [145, 145, 145],
      },
    });

    expect(plan.selected.map(candidate => ({ kind: candidate.kind, type: candidate.type }))).toEqual([
      { kind: 'drill', type: 'multiplication' },
      { kind: 'review', type: 'n-back' },
    ]);
    expect(plan.omittedReviews).toEqual(['Due multiplication L1']);
    expect(plan.withinBudget).toBe(true);
  });

  it('filters selected review drill types out of ordinary domain rotation so reviewed drills do not immediately recur', () => {
    // Multi-drill domain: normal rotation would pick multiplication (list[0]),
    // so filtering out the selected multiplication review rep picks powers instead.
    const multiDrill = composeQuickSession({
      durationMinutes: 10,
      domainEntries: [
        {
          domain: 'math',
          drills: [
            { type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } },
            { type: 'powers', source: 'math', cfg: { count: 5 } },
          ],
        },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      ],
      reviewReps: [{
        skillId: 'multiplication:L1',
        type: 'multiplication',
        module: 'mental-math',
        domain: 'math',
        label: 'Due multiplication L1',
        config: { count: 5 },
      }],
    });
    expect(multiDrill.selected.map(candidate => ({ kind: candidate.kind, type: candidate.type }))).toEqual([
      { kind: 'review', type: 'multiplication' },
      { kind: 'drill', type: 'n-back' },
      { kind: 'drill', type: 'powers' },
    ]);
    expect(multiDrill.selected.filter(candidate => candidate.type === 'multiplication')).toHaveLength(1);

    // Single-drill domain: when the domain's only drill is already served as a
    // review rep, it does not recur as an ordinary drill in the same session.
    const singleDrill = composeQuickSession({
      durationMinutes: 10,
      domainEntries: [
        { domain: 'math', drills: [{ type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } }] },
        { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      ],
      reviewReps: [{
        skillId: 'multiplication:L1',
        type: 'multiplication',
        module: 'mental-math',
        domain: 'math',
        label: 'Due multiplication L1',
        config: { count: 5 },
      }],
    });
    expect(singleDrill.selected.map(candidate => ({ kind: candidate.kind, type: candidate.type }))).toEqual([
      { kind: 'review', type: 'multiplication' },
      { kind: 'drill', type: 'n-back' },
    ]);
    expect(singleDrill.omittedDomains).toEqual([]);
  });

  it('admits due spaced-repetition learn-cards ahead of non-due domains in 3-minute and 5-minute Quick sessions', () => {
    const domainEntries = [
      { domain: 'math', drills: [{ type: 'multiplication', source: 'math', cfg: { count: 5, steps: 2 } }] },
      { domain: 'verbal', drills: [{ type: 'wit-comeback', source: 'llm', cfg: { count: 3 } }] },
      { domain: 'wordplay', drills: [{ type: 'pun-chain', source: 'llm', cfg: { count: 3 } }] },
      { domain: 'cognitive', drills: [{ type: 'n-back', source: 'cognitive', cfg: { length: 20 } }] },
      { domain: 'memory', drills: [{ type: 'memory-sequence', source: 'memory', cfg: { count: 3 }, memoryItemId: 'example-memory' }] },
      { domain: 'learn', drills: [{ type: 'learn-cards', source: 'learn', cfg: { count: 5 } }] },
    ];

    const quick3 = composeQuickSession({
      durationMinutes: 3,
      domainEntries,
      recommendation: { kind: 'memory-due', drillType: 'memory-sequence', memoryItemId: 'example-memory' },
    });
    expect(quick3.selected.some(candidate => candidate.type === 'learn-cards')).toBe(true);
    expect(quick3.selected[0].type).toBe('memory-sequence');
    expect(quick3.selected[1].type).toBe('learn-cards');
    expect(quick3.withinBudget).toBe(true);

    const quick5 = composeQuickSession({
      durationMinutes: 5,
      domainEntries,
      recommendation: { kind: 'weak-skill', drillType: 'multiplication' },
    });
    expect(quick5.selected.some(candidate => candidate.type === 'learn-cards')).toBe(true);
    expect(quick5.withinBudget).toBe(true);
  });

  it('builds the same short config shapes as the launcher', () => {
    expect(buildQuickDrillConfig({
      type: 'memory-sequence', source: 'memory', cfg: { count: 8 }, memoryItemId: 'example-memory',
    })).toEqual({ count: 3, memoryItemId: 'example-memory' });
    expect(buildQuickDrillConfig({
      type: 'multiplication', source: 'math', cfg: { count: 8, steps: 4, maxDigits: 2 },
    })).toMatchObject({ count: 5, steps: 4, maxDigits: 2 });
  });

  it('forwards all 25 manual cognitive fields in buildQuickDrillConfig while capping non-executive drills at 10 and honoring the executive-control trial floor', () => {
    const fullCognitiveCfg = {
      n: 3,
      length: 24,
      stimulusMs: 1800,
      direction: 'backward',
      startLength: 4,
      maxLength: 9,
      showMs: 900,
      count: 20,
      incongruentPct: 80,
      size: 6,
      rotationComplexity: 3,
      optionCount: 4,
      mode: 'choice',
      minDelayMs: 900,
      maxDelayMs: 2500,
      choices: 4,
      ruleCount: 3,
      switchRatePct: 65,
      cueStimulusIntervalMs: 350,
      responseDeadlineMs: 1400,
      noGoPct: 35,
      lureSimilarity: 'high',
      congruentPct: 45,
      flankerDistance: 1,
      flankerStrength: 3,
    };

    const quickStroop = buildQuickDrillConfig({ type: 'stroop', source: 'cognitive', cfg: fullCognitiveCfg });
    expect(Object.keys(quickStroop)).toHaveLength(25);
    expect(quickStroop).toEqual({ ...fullCognitiveCfg, count: 10 });

    const quickSwitching = buildQuickDrillConfig({ type: 'task-switching', source: 'cognitive', cfg: fullCognitiveCfg });
    expect(Object.keys(quickSwitching)).toHaveLength(25);
    expect(quickSwitching).toEqual({ ...fullCognitiveCfg, count: 16 });

    const full = buildCognitiveDrillConfig(fullCognitiveCfg);
    expect(full).toEqual(fullCognitiveCfg);
  });

  it('keeps executive-control Quick configs and duration estimates aligned with the rung trial floor', () => {
    expect(buildQuickDrillConfig({ type: 'task-switching', source: 'cognitive', cfg: { count: 18 } }).count).toBe(16);
    expect(buildQuickDrillConfig({ type: 'task-switching', source: 'cognitive', cfg: { count: 10 } }).count).toBe(16);
    expect(buildQuickDrillConfig({ type: 'go-no-go', source: 'cognitive', cfg: { count: 20 } }).count).toBe(20);
    expect(buildQuickDrillConfig({ type: 'go-no-go', source: 'cognitive', cfg: { count: 10 } }).count).toBe(20);
    expect(buildQuickDrillConfig({ type: 'flanker', source: 'cognitive', cfg: { count: 20 } }).count).toBe(16);
    expect(buildQuickDrillConfig({ type: 'flanker', source: 'cognitive', cfg: {} }).count).toBe(16);

    expect(estimateQuickDrillDurationSec({
      type: 'task-switching',
      source: 'cognitive',
      quickConfig: buildQuickDrillConfig({ type: 'task-switching', source: 'cognitive', cfg: { count: 18 } }),
    })).toBe(40);
    expect(estimateQuickDrillDurationSec({
      type: 'go-no-go',
      source: 'cognitive',
      quickConfig: buildQuickDrillConfig({ type: 'go-no-go', source: 'cognitive', cfg: { count: 20 } }),
    })).toBe(50);
    expect(estimateQuickDrillDurationSec({
      type: 'flanker',
      source: 'cognitive',
      quickConfig: { count: 10 },
    })).toBe(40);
  });

  it('preserves the Quick cap of 10 and omits the executive-control floor in manual mode (progressive: false)', () => {
    const manualSwitchingCfg = { progressive: false, count: 30, ruleCount: 3, switchRatePct: 60 };
    const manualGoNoGoCfg = { progressive: false, count: 20, noGoPct: 30 };
    const manualFlankerShortCfg = { progressive: false, count: 8, congruentPct: 50 };
    const manualFlankerLongCfg = { progressive: false, count: 25, congruentPct: 50 };
    const manualOmittedCountCfg = { progressive: false };

    const quickSwitching = buildQuickDrillConfig({ type: 'task-switching', source: 'cognitive', cfg: manualSwitchingCfg });
    const quickGoNoGo = buildQuickDrillConfig({ type: 'go-no-go', source: 'cognitive', cfg: manualGoNoGoCfg });
    const quickFlankerShort = buildQuickDrillConfig({ type: 'flanker', source: 'cognitive', cfg: manualFlankerShortCfg });
    const quickFlankerLong = buildQuickDrillConfig({ type: 'flanker', source: 'cognitive', cfg: manualFlankerLongCfg });
    const quickOmitted = buildQuickDrillConfig({ type: 'task-switching', source: 'cognitive', cfg: manualOmittedCountCfg });

    expect(quickSwitching.count).toBe(10);
    expect(quickSwitching.ruleCount).toBe(3);
    expect(quickSwitching.switchRatePct).toBe(60);
    expect(quickGoNoGo.count).toBe(10);
    expect(quickGoNoGo.noGoPct).toBe(30);
    expect(quickFlankerShort.count).toBe(8);
    expect(quickFlankerLong.count).toBe(10);
    expect(quickOmitted.count).toBeUndefined();

    expect(estimateQuickDrillDurationSec({
      type: 'task-switching',
      source: 'cognitive',
      cfg: manualSwitchingCfg,
      quickConfig: quickSwitching,
    })).toBe(30);
    expect(estimateQuickDrillDurationSec({
      type: 'go-no-go',
      source: 'cognitive',
      cfg: manualGoNoGoCfg,
      quickConfig: quickGoNoGo,
    })).toBe(30);
    expect(estimateQuickDrillDurationSec({
      type: 'task-switching',
      source: 'cognitive',
      cfg: manualOmittedCountCfg,
      quickConfig: quickOmitted,
    })).toBe(30);

    const plan = composeQuickSession({
      durationMinutes: 5,
      domainEntries: [
        {
          domain: 'cognitive',
          drills: [
            { type: 'task-switching', source: 'cognitive', cfg: manualSwitchingCfg },
          ],
        },
      ],
    });
    expect(plan.selected).toHaveLength(1);
    expect(plan.selected[0]).toMatchObject({
      type: 'task-switching',
      estimateSec: 30,
      quickConfig: expect.objectContaining({ count: 10, ruleCount: 3, switchRatePct: 60 }),
    });
  });

  // Issue #5319: a domain with several enabled drills used to resolve to
  // registry-order list[0] forever, so Quick Session served the same drill every
  // day. Recency + a local-day rotation replace that fixed order — without
  // introducing randomness, which would break re-requesting the same plan.
  describe("recent-practice rotation (issue #5319)", () => {
    const twoMathDrills = [
      { domain: "math", drills: [
        { type: "multiplication", source: "math", cfg: { count: 5, steps: 2 } },
        { type: "powers", source: "math", cfg: { count: 5 } },
      ] },
    ];
    const pickedMathType = (recentPractice, recommendation = null) => composeQuickSession({
      durationMinutes: 15, domainEntries: twoMathDrills, recommendation, recentPractice,
    }).selected.find(candidate => candidate.domain === "math").type;

    it("skips the registry-first drill once it was practiced in the window", () => {
      expect(pickedMathType(null)).toBe("multiplication");
      expect(pickedMathType({ dayKey: "2026-03-02", drillTypes: ["multiplication"] })).toBe("powers");
    });

    it("drops the recommendation preference only when the recommended drill is itself recent", () => {
      const rec = { drillType: "powers" };
      expect(pickedMathType({ dayKey: "2026-03-02", drillTypes: [] }, rec)).toBe("powers");
      expect(pickedMathType({ dayKey: "2026-03-02", drillTypes: ["powers"] }, rec)).toBe("multiplication");
    });

    it("rotates equally-eligible drills across days and repeats within one day", () => {
      const heads = ["2026-03-01", "2026-03-02"].map(dayKey => pickedMathType({ dayKey, drillTypes: [] }));
      expect(new Set(heads).size).toBe(2);
      const plan = { dayKey: "2026-03-02", drillTypes: [] };
      expect(pickedMathType(plan)).toBe(heads[1]);
    });

    it("keeps the only candidate in a domain even when it is recent", () => {
      const plan = composeQuickSession({
        durationMinutes: 15,
        domainEntries: [{ domain: "cognitive", drills: [{ type: "n-back", source: "cognitive", cfg: { length: 20 } }] }],
        recentPractice: { dayKey: "2026-03-02", drillTypes: ["n-back"] },
      });
      expect(plan.selected.map(c => c.type)).toEqual(["n-back"]);
    });

    const memoryPick = (recommendation, drillItemId) => composeQuickSession({
      durationMinutes: 15,
      domainEntries: [{ domain: "memory", drills: [
        { type: "memory-fill-blank", source: "memory", cfg: { count: 3 }, memoryItemId: "example-poem" },
        { type: "memory-sequence", source: "memory", cfg: { count: 3 }, memoryItemId: drillItemId },
      ] }],
      recommendation,
      recentPractice: { dayKey: "2026-03-02", drillTypes: ["memory-sequence"], memoryItemIds: ["elements-song"] },
    }).selected.find(candidate => candidate.domain === "memory");

    it("never rotates away from a SCHEDULE-driven recommendation, even one practiced yesterday", () => {
      // The server keeps due memory items and due reviews outside the recency
      // window on purpose — re-applying it here would skip the very item spaced
      // repetition just brought up. A heuristic rec for the same drill DOES
      // rotate away, which is what makes the kind gate load-bearing.
      const forDue = { kind: "memory-due", drillType: "memory-sequence", memoryItemId: "elements-song" };
      const forWeak = { kind: "weak-skill", drillType: "memory-sequence" };
      expect(memoryPick(forDue, "elements-song").type).toBe("memory-sequence");
      expect(memoryPick(forWeak, "elements-song").type).toBe("memory-fill-blank");
    });

    it("practices the ITEM a memory recommendation named, not the drill's configured default", () => {
      const forDue = { kind: "memory-due", drillType: "memory-sequence", memoryItemId: "elements-song" };
      expect(memoryPick(forDue, "example-poem").quickConfig.memoryItemId).toBe("elements-song");
    });

    it("identifies a memory drill by its ITEM, so practicing one item does not sink the others", () => {
      const memoryDomain = [{ domain: "memory", drills: [
        { type: "memory-sequence", source: "memory", cfg: { count: 3 }, memoryItemId: "elements-song" },
        { type: "memory-fill-blank", source: "memory", cfg: { count: 3 }, memoryItemId: "example-poem" },
      ] }];
      const picked = composeQuickSession({
        durationMinutes: 15,
        domainEntries: memoryDomain,
        // Elements practiced; the sibling ITEM must stay eligible even though
        // the type-level signal would otherwise mark the whole domain recent.
        recentPractice: { dayKey: "2026-03-02", drillTypes: ["memory-sequence"], memoryItemIds: ["elements-song"] },
      }).selected.find(candidate => candidate.domain === "memory");
      expect(picked.type).toBe("memory-fill-blank");
    });

    it("does not treat learn as a due spaced-repetition domain when dueCount is 0", () => {
      const domainEntries = [
        { domain: "math", drills: [{ type: "multiplication", source: "math", cfg: { count: 5, steps: 2 } }] },
        { domain: "verbal", drills: [{ type: "wit-comeback", source: "llm", cfg: { count: 3 } }] },
        { domain: "cognitive", drills: [{ type: "n-back", source: "cognitive", cfg: { length: 20 } }] },
        { domain: "learn", dueCount: 0, drills: [{ type: "learn-cards", source: "learn", cfg: { count: 5 } }] },
      ];
      const noDue = composeQuickSession({
        durationMinutes: 3,
        domainEntries,
        recommendation: { kind: "weak-skill", drillType: "multiplication" },
      });
      expect(noDue.selected[0].type).toBe("multiplication");
      expect(noDue.selected[1].type).toBe("wit-comeback");

      const withDue = composeQuickSession({
        durationMinutes: 3,
        domainEntries: domainEntries.map(entry => (entry.domain === "learn" ? { ...entry, dueCount: 2 } : entry)),
        recommendation: { kind: "weak-skill", drillType: "multiplication" },
      });
      expect(withDue.selected[0].type).toBe("multiplication");
      expect(withDue.selected[1].type).toBe("learn-cards");
    });

    it("sorts due spaced-repetition domains ahead of new-only learn while admitting new-only learn within budget", () => {
      const domainEntries = [
        { domain: "math", drills: [{ type: "multiplication", source: "math", cfg: { count: 5, steps: 2 } }] },
        { domain: "learn", due: false, dueCount: 0, drills: [{ type: "learn-cards", source: "learn", cfg: { count: 5 } }] },
        { domain: "memory", due: true, drills: [{ type: "memory-sequence", source: "memory", cfg: { count: 3 }, memoryItemId: "elements-song" }] },
        { domain: "cognitive", drills: [{ type: "n-back", source: "cognitive", cfg: { length: 20 } }] },
      ];
      const plan = composeQuickSession({
        durationMinutes: 5,
        domainEntries,
        recommendation: { kind: "weak-skill", drillType: "multiplication" },
      });
      expect(plan.withinBudget).toBe(true);
      expect(plan.selected[0].type).toBe("multiplication");
      // Due memory sorts ahead of non-due new-only learn.
      expect(plan.selected[1].type).toBe("memory-sequence");
      // New-only learn still joins within the 5-minute budget + tolerance.
      expect(plan.selected.map(c => c.type)).toContain("learn-cards");
    });
  });
});
// @vitest-environment node
