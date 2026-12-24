import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { basename, dirname } from 'node:path';
import { UUID_RE } from '../lib/fileCore.js';
import { pinPlatform } from '../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

import { extractSleepMarkers, extractCaffeineMarkers, extractLongevityMarkers, extractCardiovascularMarkers, computeLifeExpectancy } from './identity/markers.js';
import { computeChronotype, computeRecommendations } from './identity/chronotype.js';
import { computeGoalUrgency } from './identity/goals.js';

// identity/store.js now persists via the canonical atomicWrite (#1837), which
// writes to a temp file then renames it over the target (with unlink cleanup on
// error) and ensureDir's the parent. The integration tests below mock
// fs/promises with a simple path-keyed in-memory store; makeFsPromisesStore()
// supplies the rename/unlink/mkdir the real atomicWrite needs so the temp→final
// move lands in the same store the reads come from.
afterAll(cleanupTempDataRoots);
afterEach(() => vi.useRealTimers());

const TEST_TIMESTAMP = '2026-01-15T12:00:00.000Z';

// Every integration block below installs BOTH halves of the isolation: the
// in-memory fs above, and a redirected data root. Nothing here reaches a disk
// either way, but the runtime write guard (#6176) judges the PATH and cannot
// see that the filesystem underneath is a fake — and naming a disposable root
// means a future edit that drops the fs/promises mock can't quietly start
// writing into the developer's live data. Registered with `doMock` rather than
// a file-level `vi.mock` so each `vi.resetModules()` below rebuilds a FRESH
// store; a hoisted mock would hand every test the first one, and the goal CRUD
// cases would then accumulate each other's records.
function mockIdentityStorage() {
  vi.doMock('node:fs/promises', makeFsPromisesStore);
  vi.doMock('../lib/fileUtils.js', async () =>
    makePathsProxy(await vi.importActual('../lib/fileUtils.js'), { dataRoot: () => lazyTempDataRoot('portos-identity-') }));
}

function makeFsPromisesStore() {
  const store = {};
  const directories = new Map();
  return {
    readFile: vi.fn(async (path) => {
      if (path in store) return store[path];
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
    // Windows strict reads inspect sibling backup files before accepting ENOENT.
    // Keep that directory lookup in the same fake filesystem as reads and renames.
    readdir: vi.fn(async (path) => Object.keys(store)
      .filter(file => dirname(file) === path)
      .map(file => basename(file))),
    writeFile: vi.fn(async (path, data) => { store[path] = data; }),
    rename: vi.fn(async (from, to) => {
      if (!(from in store)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      store[to] = store[from];
      delete store[from];
    }),
    unlink: vi.fn(async (path) => { delete store[path]; }),
    mkdir: vi.fn(async (path, { mode = 0o755 } = {}) => {
      if (!directories.has(path)) directories.set(path, mode);
    }),
    lstat: vi.fn(async (path) => {
      if (!directories.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { mode: directories.get(path), isDirectory: () => true };
    }),
    // atomicWrite stats the destination to mirror its mode onto the temp file
    // before renaming (#1837). The in-memory store doesn't track modes, so
    // report a default for existing files and ENOENT for absent ones.
    stat: vi.fn(async (path) => {
      if (!(path in store)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { mode: 0o644 };
    }),
    chmod: vi.fn(async (path, mode) => {
      if (directories.has(path)) directories.set(path, mode);
    }),
    // atomicWrite fsyncs the parent directory after the rename (#12025); the
    // in-memory store has nothing to flush, so hand back an inert handle.
    open: vi.fn(async () => ({ sync: async () => {}, close: async () => {} })),
  };
}

// === Helper: build savedMarkers map from rsid/status pairs ===

function buildSavedMarkers(entries) {
  const markers = {};
  for (const [rsid, status, genotype] of entries) {
    markers[`uuid-${rsid}`] = { rsid, status, genotype: genotype || 'AG', category: 'sleep', gene: 'TEST' };
  }
  return markers;
}

// ============================================================
// Tests
// ============================================================

describe('extractSleepMarkers', () => {
  it('should extract all 5 sleep markers when present', () => {
    const saved = buildSavedMarkers([
      ['rs1801260', 'beneficial', 'AA'],
      ['rs57875989', 'typical', 'GG'],
      ['rs35333999', 'concern', 'AG'],
      ['rs2287161', 'beneficial', 'TT'],
      ['rs4753426', 'concern', 'CC']
    ]);

    const result = extractSleepMarkers(saved);

    expect(Object.keys(result)).toHaveLength(5);
    expect(result.clockGene.rsid).toBe('rs1801260');
    expect(result.clockGene.signal).toBe(-1); // beneficial → morning
    expect(result.cry1.signal).toBe(-1); // beneficial → morning
    expect(result.mtnr1b.signal).toBe(1); // concern → evening
  });

  it('should return partial results when only some markers exist', () => {
    const saved = buildSavedMarkers([
      ['rs1801260', 'typical', 'AG'],
      ['rs2287161', 'concern', 'CT']
    ]);

    const result = extractSleepMarkers(saved);

    expect(result).toEqual({
      clockGene: { rsid: 'rs1801260', genotype: 'AG', status: 'typical', signal: 0 },
      cry1: { rsid: 'rs2287161', genotype: 'CT', status: 'concern', signal: 1 }
    });
  });

  it('should return empty object for empty savedMarkers', () => {
    expect(extractSleepMarkers({})).toEqual({});
    expect(extractSleepMarkers(null)).toEqual({});
    expect(extractSleepMarkers(undefined)).toEqual({});
  });

  it('should ignore non-sleep markers', () => {
    const saved = buildSavedMarkers([
      ['rs762551', 'beneficial', 'AA'], // caffeine marker
      ['rs9999999', 'typical', 'GG']   // unknown
    ]);

    const result = extractSleepMarkers(saved);
    expect(Object.keys(result)).toHaveLength(0);
  });
});

describe('extractCaffeineMarkers', () => {
  it('should extract CYP1A2 and ADA markers', () => {
    const saved = buildSavedMarkers([
      ['rs762551', 'beneficial', 'AA'],
      ['rs73598374', 'typical', 'GG']
    ]);

    const result = extractCaffeineMarkers(saved);

    expect(Object.keys(result)).toHaveLength(2);
    expect(result.cyp1a2.rsid).toBe('rs762551');
    expect(result.ada.rsid).toBe('rs73598374');
  });

  it('should return empty for no caffeine markers', () => {
    const saved = buildSavedMarkers([
      ['rs1801260', 'beneficial', 'AA'] // sleep marker
    ]);

    expect(extractCaffeineMarkers(saved)).toEqual({});
  });
});

describe('computeChronotype', () => {
  describe('genetic-only derivation', () => {
    it('should classify as morning when all markers show morning tendency', () => {
      // beneficial sleep markers → morning signals
      const markers = {
        clockGene: { signal: -1 },  // beneficial = morning
        dec2: { signal: -1 },
        per2: { signal: -1 },
        cry1: { signal: -1 },
        mtnr1b: { signal: 0 }       // beneficial = neutral
      };

      const result = computeChronotype(markers, null);

      expect(result.type).toBe('morning');
      expect(result.scores.genetic).toBeLessThan(-0.25);
      expect(result.confidence).toBeGreaterThan(0);
    });

    it('should classify as evening when markers show evening tendency', () => {
      const markers = {
        clockGene: { signal: 1 },
        dec2: { signal: 1 },
        per2: { signal: 1 },
        cry1: { signal: 1 },
        mtnr1b: { signal: 1 }
      };

      const result = computeChronotype(markers, null);

      expect(result.type).toBe('evening');
      expect(result.scores.genetic).toBeGreaterThan(0.25);
    });

    it('should classify as intermediate for mixed signals', () => {
      const markers = {
        clockGene: { signal: -1 },
        cry1: { signal: 1 },
        per2: { signal: 0 }
      };

      const result = computeChronotype(markers, null);

      expect(result.type).toBe('intermediate');
    });

    it('should return intermediate with 0 confidence for no data', () => {
      const result = computeChronotype({}, null);

      expect(result.type).toBe('intermediate');
      expect(result.confidence).toBe(0);
      expect(result.scores.composite).toBe(0);
    });
  });

  describe('behavioral-only derivation', () => {
    it('should classify early riser as morning', () => {
      const result = computeChronotype({}, {
        preferredWakeTime: '05:30',
        preferredSleepTime: '21:00'
      });

      expect(result.type).toBe('morning');
      expect(result.scores.behavioral).toBeLessThan(0);
    });

    it('should classify late sleeper as evening', () => {
      const result = computeChronotype({}, {
        preferredWakeTime: '10:00',
        preferredSleepTime: '02:00'
      });

      expect(result.type).toBe('evening');
      expect(result.scores.behavioral).toBeGreaterThan(0);
    });
  });

  describe('combined genetic + behavioral', () => {
    it('should boost confidence when genetic and behavioral agree', () => {
      const morningMarkers = {
        clockGene: { signal: -1 },
        per2: { signal: -1 }
      };

      const agreeing = computeChronotype(morningMarkers, {
        preferredWakeTime: '05:30',
        preferredSleepTime: '21:30'
      });

      const geneticOnly = computeChronotype(morningMarkers, null);

      expect(agreeing.confidence).toBeGreaterThan(geneticOnly.confidence);
    });

    it('should penalize confidence when genetic and behavioral disagree', () => {
      const morningMarkers = {
        clockGene: { signal: -1 },
        per2: { signal: -1 }
      };

      const disagreeing = computeChronotype(morningMarkers, {
        preferredWakeTime: '11:00',
        preferredSleepTime: '03:00'
      });

      // Confidence should be lower due to disagreement penalty
      expect(disagreeing.confidence).toBeLessThan(0.5);
    });

    it('should average genetic and behavioral scores', () => {
      const markers = {
        clockGene: { signal: -1 },
        per2: { signal: -1 }
      };

      const result = computeChronotype(markers, {
        preferredWakeTime: '10:00', // evening behavioral
        preferredSleepTime: '01:00'
      });

      // Genetic is morning, behavioral is evening — should moderate
      expect(Math.abs(result.scores.composite)).toBeLessThan(
        Math.abs(result.scores.genetic)
      );
    });
  });

  describe('confidence calculation', () => {
    it('should give max marker confidence (0.5) with all 5 markers', () => {
      const allMarkers = {
        clockGene: { signal: 0 },
        dec2: { signal: 0 },
        per2: { signal: 0 },
        cry1: { signal: 0 },
        mtnr1b: { signal: 0 }
      };

      const result = computeChronotype(allMarkers, null);
      expect(result.confidence).toBe(0.5);
    });

    it('should give proportional marker confidence with partial markers', () => {
      const twoMarkers = {
        clockGene: { signal: 0 },
        per2: { signal: 0 }
      };

      const result = computeChronotype(twoMarkers, null);
      expect(result.confidence).toBe(0.2); // 2/5 * 0.5
    });
  });
});

describe('computeRecommendations', () => {
  describe('schedule templates', () => {
    it('should return morning schedule for morning type', () => {
      const result = computeRecommendations('morning', {}, null);
      expect(result.wakeTime).toBe('06:00');
      expect(result.sleepTime).toBe('22:00');
      expect(result.peakFocusStart).toBe('08:00');
    });

    it('should return intermediate schedule for intermediate type', () => {
      const result = computeRecommendations('intermediate', {}, null);
      expect(result.wakeTime).toBe('07:00');
      expect(result.peakFocusStart).toBe('09:30');
    });

    it('should return evening schedule for evening type', () => {
      const result = computeRecommendations('evening', {}, null);
      expect(result.wakeTime).toBe('08:30');
      expect(result.sleepTime).toBe('00:30');
      expect(result.peakFocusStart).toBe('11:00');
    });
  });

  describe('caffeine cutoff', () => {
    it('should set late cutoff for fast metabolizer (beneficial CYP1A2)', () => {
      const result = computeRecommendations('intermediate', {
        cyp1a2: { status: 'beneficial' }
      }, null);

      expect(result.caffeineCutoff).toBe('16:00');
      expect(result.caffeineNote).toContain('Fast metabolizer');
    });

    it('should set early cutoff for slow metabolizer (concern CYP1A2)', () => {
      const result = computeRecommendations('intermediate', {
        cyp1a2: { status: 'concern' }
      }, null);

      expect(result.caffeineCutoff).toBe('12:00');
      expect(result.caffeineNote).toContain('Slow metabolizer');
    });

    it('should set moderate cutoff for typical CYP1A2', () => {
      const result = computeRecommendations('intermediate', {
        cyp1a2: { status: 'typical' }
      }, null);

      expect(result.caffeineCutoff).toBe('14:00');
    });

    it('gives the early cutoff for ADA sensitivity, also beside a fast CYP1A2', () => {
      for (const cyp1a2 of [undefined, { status: 'beneficial' }]) {
        expect(computeRecommendations('intermediate', { cyp1a2, ada: { status: 'concern' } }, null))
          .toMatchObject({ caffeineCutoff: '12:00', caffeineNote: 'Sensitive to caffeine — limit afternoon caffeine' });
      }
    });

    it('should handle major_concern same as concern', () => {
      const result = computeRecommendations('intermediate', {
        cyp1a2: { status: 'major_concern' }
      }, null);

      expect(result.caffeineCutoff).toBe('12:00');
    });
  });

  describe('MTNR1B meal timing', () => {
    it('should recommend earlier meals for MTNR1B concern', () => {
      const result = computeRecommendations('intermediate', {}, 'concern');

      expect(result.lastMealCutoff).toBe('19:00');
      expect(result.mealNote).toContain('MTNR1B');
    });

    it('should recommend standard meals for MTNR1B beneficial', () => {
      const result = computeRecommendations('intermediate', {}, 'beneficial');

      expect(result.lastMealCutoff).toBe('20:30');
      expect(result.mealNote).toContain('Standard');
    });

    it('should recommend standard meals for null MTNR1B', () => {
      const result = computeRecommendations('morning', {}, null);

      expect(result.lastMealCutoff).toBe('20:30');
    });
  });
});

// ============================================================
// Longevity Tests
// ============================================================

describe('extractLongevityMarkers', () => {
  it('should extract all 5 longevity markers when present', () => {
    const saved = buildSavedMarkers([
      ['rs2802292', 'beneficial', 'TG'],
      ['rs2229765', 'typical', 'GG'],
      ['rs5882', 'concern', 'AG'],
      ['rs12366', 'beneficial', 'AA'],
      ['rs10936599', 'typical', 'TT']
    ]);

    const result = extractLongevityMarkers(saved);

    expect(Object.keys(result)).toHaveLength(5);
    expect(result.foxo3a.rsid).toBe('rs2802292');
    expect(result.foxo3a.signal).toBe(1); // beneficial = +1 longevity
    expect(result.cetp.signal).toBe(-1); // concern = -1 longevity
    expect(result.igf1r.signal).toBe(0); // typical = neutral
  });

  it('should return partial results for missing markers', () => {
    const saved = buildSavedMarkers([
      ['rs2802292', 'beneficial', 'TG']
    ]);

    const result = extractLongevityMarkers(saved);
    expect(result).toEqual({
      foxo3a: {
        rsid: 'rs2802292', gene: 'FOXO3A', label: 'Longevity / FOXO3A',
        genotype: 'TG', status: 'beneficial', weight: 0.25, signal: 1
      }
    });
  });

  it('should return empty for no longevity markers', () => {
    expect(extractLongevityMarkers({})).toEqual({});
    expect(extractLongevityMarkers(null)).toEqual({});
  });

  it('should ignore non-longevity markers', () => {
    const saved = buildSavedMarkers([
      ['rs1801260', 'beneficial', 'AA'] // sleep marker
    ]);
    expect(extractLongevityMarkers(saved)).toEqual({});
  });
});

describe('extractCardiovascularMarkers', () => {
  it('should extract all 6 cardiovascular markers when present', () => {
    const saved = buildSavedMarkers([
      ['rs6025', 'typical', 'GG'],
      ['rs1333049', 'concern', 'CC'],
      ['rs10455872', 'beneficial', 'AA'],
      ['rs1799963', 'typical', 'GG'],
      ['rs1800795', 'concern', 'CC'],
      ['rs1800629', 'typical', 'GG']
    ]);

    const result = extractCardiovascularMarkers(saved);

    expect(Object.keys(result)).toHaveLength(6);
    expect(result.cad9p21.signal).toBe(1); // concern = +1 risk
    expect(result.lpa.signal).toBe(-1); // beneficial = -1 risk
    expect(result.factorV.signal).toBe(0); // typical = neutral
  });

  it('should handle major_concern status', () => {
    const saved = buildSavedMarkers([
      ['rs6025', 'major_concern', 'AA']
    ]);

    const result = extractCardiovascularMarkers(saved);
    expect(result.factorV.signal).toBe(1.5); // major_concern = 1.5 risk
  });

  it('should return empty for no cardiovascular markers', () => {
    expect(extractCardiovascularMarkers({})).toEqual({});
  });
});

describe('computeLifeExpectancy', () => {
  it('should return baseline when no markers present', () => {
    const result = computeLifeExpectancy({}, {}, null);

    expect(result.lifeExpectancy.baseline).toBe(78.5);
    expect(result.lifeExpectancy.adjusted).toBe(78.5);
    expect(result.lifeExpectancy.longevityAdjustment).toBe(0);
    expect(result.lifeExpectancy.cardiovascularAdjustment).toBe(0);
    expect(result.confidence).toBe(0);
    expect(result.timeHorizons).toBeNull();
  });

  it('should increase life expectancy for beneficial longevity markers', () => {
    const longevity = {
      foxo3a: { signal: 1, weight: 0.25 },
      igf1r: { signal: 1, weight: 0.20 },
      cetp: { signal: 1, weight: 0.20 }
    };

    const result = computeLifeExpectancy(longevity, {}, null);

    expect(result.lifeExpectancy.adjusted).toBeGreaterThan(78.5);
    expect(result.lifeExpectancy.longevityAdjustment).toBeGreaterThan(0);
    expect(result.longevityScore).toBe(1); // all beneficial
  });

  it('should decrease life expectancy for cardiovascular risk markers', () => {
    const cardio = {
      factorV: { signal: 1, weight: 0.20 },
      cad9p21: { signal: 1, weight: 0.20 },
      il6: { signal: 1, weight: 0.15 }
    };

    const result = computeLifeExpectancy({}, cardio, null);

    expect(result.lifeExpectancy.adjusted).toBeLessThan(78.5);
    expect(result.lifeExpectancy.cardiovascularAdjustment).toBeLessThan(0);
    expect(result.cardiovascularRisk).toBe(1); // all concern
  });

  it('should balance longevity and cardiovascular adjustments', () => {
    const longevity = { foxo3a: { signal: 1, weight: 0.25 } };
    const cardio = { factorV: { signal: 1, weight: 0.20 } };

    const result = computeLifeExpectancy(longevity, cardio, null);

    // Longevity adds years, cardio subtracts — result depends on relative magnitude
    expect(result.lifeExpectancy.longevityAdjustment).toBeGreaterThan(0);
    expect(result.lifeExpectancy.cardiovascularAdjustment).toBeLessThan(0);
  });

  it('should calculate time horizons when birth date provided', () => {
    const result = computeLifeExpectancy({}, {}, '1980-01-15');

    expect(result.timeHorizons).not.toBeNull();
    expect(result.timeHorizons.ageYears).toBeGreaterThan(40);
    expect(result.timeHorizons.yearsRemaining).toBeGreaterThan(0);
    expect(result.timeHorizons.healthyYearsRemaining).toBeLessThan(result.timeHorizons.yearsRemaining);
    expect(result.timeHorizons.percentLifeComplete).toBeGreaterThan(0);
    expect(result.timeHorizons.percentLifeComplete).toBeLessThan(100);
  });

  it('should not exceed 100% life complete', () => {
    // Very old birth date
    const result = computeLifeExpectancy({}, {}, '1920-01-01');

    expect(result.timeHorizons.percentLifeComplete).toBe(100);
    expect(result.timeHorizons.yearsRemaining).toBe(0);
  });

  it('should calculate confidence based on marker coverage', () => {
    const longevity = {
      foxo3a: { signal: 0, weight: 0.25 },
      igf1r: { signal: 0, weight: 0.20 }
    };
    const cardio = {
      factorV: { signal: 0, weight: 0.20 }
    };

    const result = computeLifeExpectancy(longevity, cardio, null);

    // 3 out of 11 total markers = ~0.27
    expect(result.confidence).toBeGreaterThan(0.2);
    expect(result.confidence).toBeLessThan(0.4);
  });
});

describe('computeGoalUrgency', () => {
  const baseHorizons = {
    ageYears: 45,
    yearsRemaining: 33.5,
    healthyYearsRemaining: 28.5,
    percentLifeComplete: 57.3
  };

  it('should return null when no time horizons', () => {
    expect(computeGoalUrgency({ horizon: '5-year' }, null)).toBeNull();
  });

  it('should return null when goal has no horizon', () => {
    expect(computeGoalUrgency({}, baseHorizons)).toBeNull();
  });

  it('should return low urgency for short-horizon goals with plenty of time', () => {
    const urgency = computeGoalUrgency({ horizon: '1-year' }, baseHorizons);
    expect(urgency).toBeLessThan(0.1);
  });

  it('should return higher urgency for lifetime goals', () => {
    const lifetime = computeGoalUrgency({ horizon: 'lifetime' }, baseHorizons);
    const shortTerm = computeGoalUrgency({ horizon: '1-year' }, baseHorizons);
    expect(lifetime).toBeGreaterThan(shortTerm);
  });

  it('should add health pressure for goals exceeding healthy years', () => {
    const horizons = { ...baseHorizons, healthyYearsRemaining: 3 };
    const urgency = computeGoalUrgency({ horizon: '5-year' }, horizons);
    // 5-year > 3 healthy years → health pressure adds 0.2
    expect(urgency).toBeGreaterThan(0);
  });

  it('should cap urgency at 1.0', () => {
    const tightHorizons = {
      ageYears: 75,
      yearsRemaining: 3,
      healthyYearsRemaining: 1,
      percentLifeComplete: 96
    };
    const urgency = computeGoalUrgency({ horizon: '20-year' }, tightHorizons);
    expect(urgency).toBeLessThanOrEqual(1);
  });

  it('rises with a near target date, and never falls below what the horizon gives', () => {
    const today = '2026-06-15';
    const urgency = (targetDate, horizon = '1-year', horizons = baseHorizons) => computeGoalUrgency({ horizon, targetDate }, horizons, today);
    expect(urgency('2026-06-16')).toBeGreaterThan(0.98);
    expect(urgency('2027-06-15')).toBeLessThan(0.02);
    expect(urgency('2026-06-15')).toBe(1);
    expect(urgency('2026-01-01')).toBe(1);
    expect(urgency('2090-01-01', 'lifetime')).toBe(urgency(null, 'lifetime'));
    expect(urgency(null, 'lifetime')).toBeGreaterThan(0);
    expect(urgency('2026-06-16', '1-year', null)).toBeNull();
  });

  it('returns max urgency instead of NaN for a lifetime goal with zero years remaining', () => {
    // horizonYears for 'lifetime' is derived from timeHorizons.yearsRemaining, so
    // when that's 0 the old formula divided 0/0 and produced NaN. The real
    // implementation short-circuits to max urgency (1) whenever horizonYears or
    // yearsRemaining is non-positive — this case is reachable in production for
    // a user whose computed life expectancy has already elapsed.
    const urgency = computeGoalUrgency(
      { horizon: 'lifetime' },
      { yearsRemaining: 0, healthyYearsRemaining: 0 }
    );
    expect(urgency).toBe(1);
  });
});

// === Integration tests (mock fs + genome service) ===

describe('Integration: deriveChronotype', () => {
  let deriveChronotype, getChronotype, updateChronotypeBehavioral, _getIdentityStatus;

  beforeEach(async () => {
    vi.resetModules();

    // Mock fs/promises
    mockIdentityStorage();

    // Mock genome service
    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true,
        markerCount: 7,
        uploadedAt: '2025-01-01T00:00:00.000Z',
        savedMarkers: buildSavedMarkers([
          ['rs1801260', 'beneficial', 'TT'],   // CLOCK — morning
          ['rs57875989', 'typical', 'GG'],       // DEC2 — neutral
          ['rs35333999', 'beneficial', 'CC'],    // PER2 — morning
          ['rs2287161', 'beneficial', 'CC'],     // CRY1 — morning
          ['rs4753426', 'concern', 'CG'],        // MTNR1B — evening
          ['rs762551', 'concern', 'AC'],         // CYP1A2 — slow
          ['rs73598374', 'typical', 'GG']        // ADA — typical
        ])
      }))
    }));

    // Mock taste-questionnaire service
    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 2,
        totalSections: 5,
        overallPercentage: 40,
        lastSessionAt: '2025-01-15T00:00:00.000Z'
      }))
    }));

    const mod = await import('./identity.js');
    deriveChronotype = mod.deriveChronotype;
    getChronotype = mod.getChronotype;
    updateChronotypeBehavioral = mod.updateChronotypeBehavioral;
    _getIdentityStatus = mod.getIdentityStatus;
  });

  it('should derive chronotype from genome markers', async () => {
    vi.setSystemTime(new Date(TEST_TIMESTAMP));
    const result = await deriveChronotype();

    expect(result).toMatchObject({
      type: 'morning',
      confidence: 0.5,
      derivedAt: TEST_TIMESTAMP,
      recommendations: { wakeTime: '06:00', sleepTime: '22:00', caffeineCutoff: '12:00', lastMealCutoff: '19:00' },
      geneticMarkers: { clockGene: { rsid: 'rs1801260', genotype: 'TT', status: 'beneficial', signal: -1 } },
      caffeineMarkers: { cyp1a2: { rsid: 'rs762551', genotype: 'AC', status: 'concern' } }
    });
  });

  it('should return slow-metabolizer caffeine cutoff for concern CYP1A2', async () => {
    const result = await deriveChronotype();

    expect(result.recommendations.caffeineCutoff).toBe('12:00');
  });

  it('should recommend early meals for MTNR1B concern', async () => {
    const result = await deriveChronotype();

    expect(result.recommendations.lastMealCutoff).toBe('19:00');
  });

  it('should re-derive with behavioral overrides', async () => {
    const initial = await deriveChronotype();
    expect(initial.behavioralData).toBeNull();

    const updated = await updateChronotypeBehavioral({
      preferredWakeTime: '05:00',
      preferredSleepTime: '21:00'
    });

    expect(updated.behavioralData.preferredWakeTime).toBe('05:00');
    expect(updated.behavioralData.preferredSleepTime).toBe('21:00');
    expect(updated.confidence).toBeGreaterThan(initial.confidence);
  });

  it('should return cached chronotype on second getChronotype call', async () => {
    const first = await getChronotype();
    const second = await getChronotype();

    expect(first.derivedAt).toBe(second.derivedAt);
  });
});

describe('Integration: getIdentityStatus', () => {
  let getIdentityStatus;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true,
        markerCount: 3,
        uploadedAt: '2025-01-01T00:00:00.000Z',
        savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0,
        totalSections: 5,
        overallPercentage: 0,
        lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    getIdentityStatus = mod.getIdentityStatus;
  });

  it('should return all five sections', async () => {
    const result = await getIdentityStatus();

    expect(result.sections).toEqual({
      genome: { status: 'active', label: 'Genome', markerCount: 3, updatedAt: '2025-01-01T00:00:00.000Z' },
      chronotype: { status: 'pending', label: 'Chronotype', updatedAt: null },
      longevity: { status: 'pending', label: 'Longevity', updatedAt: null },
      aesthetics: { status: 'unavailable', label: 'Aesthetics', updatedAt: null },
      goals: { status: 'unavailable', label: 'Goals', updatedAt: null }
    });
  });

  it('should show genome as active when markers exist', async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true,
        markerCount: 10,
        statusCounts: { not_found: 4 },
        uploadedAt: '2025-01-01T00:00:00.000Z',
        savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    const result = await mod.getIdentityStatus();

    expect(result.sections.genome).toMatchObject({ status: 'active', markerCount: 6 });
  });

  it('should show aesthetics as unavailable when no taste data', async () => {
    const result = await getIdentityStatus();

    expect(result.sections.aesthetics.status).toBe('unavailable');
  });

  it('marks aesthetics active only when the taste profile reaches 100%', async () => {
    const { getTasteProfile } = await import('./taste-questionnaire.js');
    getTasteProfile.mockResolvedValue({ completedCount: 5, totalSections: 5, overallPercentage: 100, lastSessionAt: '2026-01-01T00:00:00.000Z' });
    expect((await getIdentityStatus()).sections.aesthetics.status).toBe('active');

    getTasteProfile.mockResolvedValue({ completedCount: 4, totalSections: 5, overallPercentage: 99, lastSessionAt: '2026-01-01T00:00:00.000Z' });
    expect((await getIdentityStatus()).sections.aesthetics.status).toBe('pending');
  });

  it('should show chronotype as pending when genome uploaded but not derived', async () => {
    const result = await getIdentityStatus();

    expect(result.sections.chronotype.status).toBe('pending');
  });

  it('keeps chronotype pending when a read has only saved the default record, active once a time is saved (#26607)', async () => {
    const { getChronotype, updateChronotypeBehavioral } = await import('./identity.js');
    expect(await getChronotype()).toMatchObject({ confidence: 0, derivedAt: expect.any(String) });
    expect((await getIdentityStatus()).sections.chronotype).toEqual({ status: 'pending', label: 'Chronotype', updatedAt: null });

    await updateChronotypeBehavioral({ preferredWakeTime: '05:00' });
    expect((await getIdentityStatus()).sections.chronotype).toMatchObject({ status: 'active', type: 'morning', confidence: 0.3 });
  });

  it('should show longevity as pending when genome uploaded but not derived', async () => {
    const result = await getIdentityStatus();

    expect(result.sections.longevity.status).toBe('pending');
  });

  it('should show goals as unavailable when no birth date or goals', async () => {
    const result = await getIdentityStatus();

    expect(result.sections.goals.status).toBe('unavailable');
  });
});

describe('Integration: deriveLongevity', () => {
  let deriveLongevity, getLongevity;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true,
        markerCount: 13,
        uploadedAt: '2025-01-01T00:00:00.000Z',
        savedMarkers: buildSavedMarkers([
          // Longevity markers
          ['rs2802292', 'beneficial', 'TG'],   // FOXO3A — beneficial
          ['rs2229765', 'typical', 'GG'],       // IGF1R — neutral
          ['rs5882', 'beneficial', 'AA'],       // CETP — beneficial
          ['rs12366', 'typical', 'AG'],         // IPMK — neutral
          ['rs10936599', 'concern', 'TT'],      // TERC — concern
          // Cardiovascular markers
          ['rs6025', 'typical', 'GG'],          // Factor V — neutral
          ['rs1333049', 'concern', 'CC'],       // CAD 9p21 — concern
          ['rs10455872', 'typical', 'GG'],      // LPA — neutral
          ['rs1799963', 'typical', 'GG'],       // Prothrombin — neutral
          ['rs1800795', 'concern', 'CC'],       // IL-6 — concern
          ['rs1800629', 'typical', 'GG']        // TNF-alpha — neutral
        ])
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    deriveLongevity = mod.deriveLongevity;
    getLongevity = mod.getLongevity;
  });

  it('should derive longevity from genome markers', async () => {
    vi.setSystemTime(new Date(TEST_TIMESTAMP));
    const result = await deriveLongevity();

    expect(result.derivedAt).toBe(TEST_TIMESTAMP);
    expect(Object.keys(result.longevityMarkers)).toHaveLength(5);
    expect(Object.keys(result.cardiovascularMarkers)).toHaveLength(6);
    expect(result.lifeExpectancy.baseline).toBe(78.5);
    expect(result.lifeExpectancy.adjusted).toBe(78.4);
    expect(result.confidence).toBeGreaterThan(0.9); // 11/11 markers
  });

  it('should calculate positive longevity adjustment for beneficial markers', async () => {
    const result = await deriveLongevity();

    // 2 beneficial, 2 typical, 1 concern → net positive longevity
    expect(result.longevityScore).toBeGreaterThan(-0.5);
  });

  it('should include time horizons when birth date provided', async () => {
    const result = await deriveLongevity('1980-06-15');

    expect(result.timeHorizons).not.toBeNull();
    expect(result.timeHorizons.ageYears).toBeGreaterThan(40);
    expect(result.timeHorizons.yearsRemaining).toBeGreaterThan(0);
  });

  it('should return cached longevity on second getLongevity call', async () => {
    const first = await getLongevity();
    const second = await getLongevity();

    expect(first.derivedAt).toBe(second.derivedAt);
  });
});

describe('Integration: Goal CRUD', () => {
  let createGoal, getGoals, updateGoal, deleteGoal, setBirthDate, addMilestone, completeMilestone;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true,
        markerCount: 0,
        uploadedAt: '2025-01-01T00:00:00.000Z',
        savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    createGoal = mod.createGoal;
    getGoals = mod.getGoals;
    updateGoal = mod.updateGoal;
    deleteGoal = mod.deleteGoal;
    setBirthDate = mod.setBirthDate;
    addMilestone = mod.addMilestone;
    completeMilestone = mod.completeMilestone;
  });

  it('should create a goal with defaults', async () => {
    vi.setSystemTime(new Date(TEST_TIMESTAMP));
    const goal = await createGoal({ title: 'Learn piano' });

    expect(goal.id).toMatch(/^goal-/);
    expect(goal.id.slice('goal-'.length)).toMatch(UUID_RE);
    expect(goal.title).toBe('Learn piano');
    expect(goal.horizon).toBe('5-year');
    expect(goal.category).toBe('mastery');
    expect(goal.status).toBe('active');
    expect(goal.milestones).toEqual([]);
    expect(goal.createdAt).toBe(TEST_TIMESTAMP);
  });

  it('should create a goal with custom fields', async () => {
    const goal = await createGoal({
      title: 'Run a marathon',
      description: 'Complete a full 26.2 mile marathon',
      horizon: '3-year',
      category: 'health'
    });

    expect(goal.title).toBe('Run a marathon');
    expect(goal.description).toBe('Complete a full 26.2 mile marathon');
    expect(goal.horizon).toBe('3-year');
    expect(goal.category).toBe('health');
  });

  it('should persist goals across reads', async () => {
    await createGoal({ title: 'Goal 1' });
    await createGoal({ title: 'Goal 2' });

    const goals = await getGoals();
    expect(goals.goals).toHaveLength(2);
    expect(goals.goals[0].title).toBe('Goal 1');
    expect(goals.goals[1].title).toBe('Goal 2');
  });

  it('should update a goal', async () => {
    const goal = await createGoal({ title: 'Original' });
    const updated = await updateGoal(goal.id, { title: 'Updated', status: 'completed' });

    expect(updated.title).toBe('Updated');
    expect(updated.status).toBe('completed');
  });

  it('should return null for updating non-existent goal', async () => {
    const result = await updateGoal('nonexistent', { title: 'Nope' });
    expect(result).toBeNull();
  });

  it('should delete a goal', async () => {
    const goal = await createGoal({ title: 'To Delete' });
    expect(await deleteGoal(goal.id)).toBe(true);

    const goals = await getGoals();
    expect(goals.goals).toHaveLength(0);
  });

  it('should return false for deleting non-existent goal', async () => {
    expect(await deleteGoal('nonexistent')).toBe(false);
  });

  it.each(['linux', 'win32'])('should set birth date and re-derive longevity (%s)', async (platform) => {
    const restorePlatform = pinPlatform(platform);
    try {
      vi.setSystemTime(new Date(TEST_TIMESTAMP));
      const goals = await setBirthDate('1985-03-20');

      expect(goals.birthDate).toBe('1985-03-20');
      expect(goals.updatedAt).toBe(TEST_TIMESTAMP);
    } finally {
      restorePlatform();
    }
  });

  it('should add milestone to a goal', async () => {
    const goal = await createGoal({ title: 'With milestones' });
    const milestone = await addMilestone(goal.id, {
      title: 'First milestone',
      targetDate: '2026-06-01'
    });

    expect(milestone.id).toMatch(/^ms-/);
    expect(milestone.id.slice('ms-'.length)).toMatch(UUID_RE);
    expect(milestone.title).toBe('First milestone');
    expect(milestone.targetDate).toBe('2026-06-01');
    expect(milestone.completedAt).toBeNull();
  });

  it('should return null when adding milestone to non-existent goal', async () => {
    const result = await addMilestone('nonexistent', { title: 'Nope' });
    expect(result).toBeNull();
  });

  it('should complete a milestone and open it again', async () => {
    const goal = await createGoal({ title: 'With milestones' });
    const milestone = await addMilestone(goal.id, { title: 'Complete me' });
    vi.setSystemTime(new Date(TEST_TIMESTAMP));
    const completed = await completeMilestone(goal.id, milestone.id);

    expect(completed).toMatchObject({ id: milestone.id, completedAt: TEST_TIMESTAMP });
    expect(await completeMilestone(goal.id, milestone.id)).toMatchObject({ id: milestone.id, completedAt: null });
  });

  it('should return null for completing non-existent milestone', async () => {
    const goal = await createGoal({ title: 'Test' });
    expect(await completeMilestone(goal.id, 'nonexistent')).toBeNull();
    expect(await completeMilestone('nonexistent', 'fake')).toBeNull();
  });

  it('should create a goal with parentId', async () => {
    const parent = await createGoal({ title: 'Parent Goal' });
    const child = await createGoal({ title: 'Child Goal', parentId: parent.id });

    expect(child.parentId).toBe(parent.id);
  });

  it('should create a goal with tags', async () => {
    const goal = await createGoal({ title: 'Tagged Goal', tags: ['fitness', 'health'] });

    expect(goal.tags).toEqual(['fitness', 'health']);
  });

  it('should update tags on a goal', async () => {
    const goal = await createGoal({ title: 'Tag Test' });
    const updated = await updateGoal(goal.id, { tags: ['career', 'growth'] });

    expect(updated.tags).toEqual(['career', 'growth']);
  });

  it('should reject update with invalid parentId', async () => {
    const goal = await createGoal({ title: 'Orphan' });

    await expect(updateGoal(goal.id, { parentId: 'nonexistent' }))
      .rejects.toMatchObject({ code: 'INVALID_PARENT' });
  });

  it('should reject update that creates a cycle', async () => {
    const a = await createGoal({ title: 'A' });
    const b = await createGoal({ title: 'B', parentId: a.id });
    const c = await createGoal({ title: 'C', parentId: b.id });

    await expect(updateGoal(a.id, { parentId: c.id }))
      .rejects.toMatchObject({ code: 'CYCLE_DETECTED' });
  });

  it('should reparent children when deleting a middle node', async () => {
    const grandparent = await createGoal({ title: 'Grandparent' });
    const parent = await createGoal({ title: 'Parent', parentId: grandparent.id });
    const child = await createGoal({ title: 'Child', parentId: parent.id });

    expect(await deleteGoal(parent.id)).toBe(true);

    const goals = await getGoals();
    const updatedChild = goals.goals.find(g => g.id === child.id);
    expect(updatedChild.parentId).toBe(grandparent.id);
  });

  it('should promote children to root when deleting a root parent', async () => {
    const root = await createGoal({ title: 'Root' });
    const child = await createGoal({ title: 'Child', parentId: root.id });

    expect(await deleteGoal(root.id)).toBe(true);

    const goals = await getGoals();
    const updatedChild = goals.goals.find(g => g.id === child.id);
    expect(updatedChild.parentId).toBeNull();
  });
});

describe('Integration: Goal Tree', () => {
  let createGoal, getGoalsTree;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true, markerCount: 0, uploadedAt: '2025-01-01T00:00:00.000Z', savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    createGoal = mod.createGoal;
    getGoalsTree = mod.getGoalsTree;
  });

  it('should return correct tree structure with roots and children', async () => {
    const parent = await createGoal({ title: 'Parent' });
    const child = await createGoal({ title: 'Child', parentId: parent.id });

    const tree = await getGoalsTree();

    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0].id).toBe(parent.id);
    expect(tree.roots[0].children).toHaveLength(1);
    expect(tree.roots[0].children[0].id).toBe(child.id);
    expect(tree.flat).toHaveLength(2);
  });

  it('should build tagIndex mapping tags to goal ids', async () => {
    const g1 = await createGoal({ title: 'G1', tags: ['fitness', 'health'] });
    const g2 = await createGoal({ title: 'G2', tags: ['fitness'] });

    const tree = await getGoalsTree();

    expect(tree.tagIndex.fitness).toContain(g1.id);
    expect(tree.tagIndex.fitness).toContain(g2.id);
    expect(tree.tagIndex.health).toEqual([g1.id]);
  });

  it('should return empty roots for no goals', async () => {
    const tree = await getGoalsTree();

    expect(tree.roots).toHaveLength(0);
    expect(tree.flat).toHaveLength(0);
    expect(tree.tagIndex).toEqual({});
  });
});

describe('Integration: Progress Log', () => {
  let createGoal, addProgressEntry, deleteProgressEntry;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true, markerCount: 0, uploadedAt: '2025-01-01T00:00:00.000Z', savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    createGoal = mod.createGoal;
    addProgressEntry = mod.addProgressEntry;
    deleteProgressEntry = mod.deleteProgressEntry;
  });

  it('should add a progress entry to a goal', async () => {
    const goal = await createGoal({ title: 'Meditate' });
    const entry = await addProgressEntry(goal.id, { date: '2025-06-01', note: '10 min session', durationMinutes: 10 });

    expect(entry.id).toMatch(/^prog-/);
    expect(entry.id.slice('prog-'.length)).toMatch(UUID_RE);
    expect(entry.note).toBe('10 min session');
    expect(entry.durationMinutes).toBe(10);
    expect(entry.date).toBe('2025-06-01');
  });

  it('should return null for non-existent goal', async () => {
    const result = await addProgressEntry('nonexistent', { date: '2025-06-01', note: 'test' });
    expect(result).toBeNull();
  });

  it('should delete a progress entry', async () => {
    const goal = await createGoal({ title: 'Meditate' });
    const entry = await addProgressEntry(goal.id, { date: '2025-06-01', note: 'session' });
    const result = await deleteProgressEntry(goal.id, entry.id);
    expect(result).toEqual({ deleted: true });
  });

  it('should return null when deleting non-existent entry', async () => {
    const goal = await createGoal({ title: 'Meditate' });
    const result = await deleteProgressEntry(goal.id, 'nonexistent');
    expect(result).toBeNull();
  });

  it('should return null when deleting from non-existent goal', async () => {
    const result = await deleteProgressEntry('nonexistent', 'entry-id');
    expect(result).toBeNull();
  });
});

describe('Integration: Calendar Linking', () => {
  let createGoal, linkCalendarToGoal, unlinkCalendarFromGoal, _getGoals;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: true, markerCount: 0, uploadedAt: '2025-01-01T00:00:00.000Z', savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    createGoal = mod.createGoal;
    linkCalendarToGoal = mod.linkCalendarToGoal;
    unlinkCalendarFromGoal = mod.unlinkCalendarFromGoal;
    _getGoals = mod.getGoals;
  });

  it('should link a calendar to a goal', async () => {
    const goal = await createGoal({ title: 'Exercise' });
    const updated = await linkCalendarToGoal(goal.id, {
      subcalendarId: 'cal-123', subcalendarName: 'Gym', matchPattern: 'workout'
    });

    expect(updated.linkedCalendars).toHaveLength(1);
    expect(updated.linkedCalendars[0].subcalendarId).toBe('cal-123');
    expect(updated.linkedCalendars[0].subcalendarName).toBe('Gym');
    expect(updated.linkedCalendars[0].matchPattern).toBe('workout');
  });

  it('should update existing link on duplicate subcalendarId', async () => {
    const goal = await createGoal({ title: 'Exercise' });
    await linkCalendarToGoal(goal.id, {
      subcalendarId: 'cal-123', subcalendarName: 'Gym', matchPattern: 'workout'
    });
    const updated = await linkCalendarToGoal(goal.id, {
      subcalendarId: 'cal-123', subcalendarName: 'Gym Updated', matchPattern: 'lifting'
    });

    expect(updated.linkedCalendars).toHaveLength(1);
    expect(updated.linkedCalendars[0].subcalendarName).toBe('Gym Updated');
    expect(updated.linkedCalendars[0].matchPattern).toBe('lifting');
  });

  it('should return null when linking to non-existent goal', async () => {
    const result = await linkCalendarToGoal('nonexistent', { subcalendarId: 'cal-123', subcalendarName: 'Gym' });
    expect(result).toBeNull();
  });

  it('should unlink a calendar from a goal', async () => {
    const goal = await createGoal({ title: 'Exercise' });
    await linkCalendarToGoal(goal.id, {
      subcalendarId: 'cal-123', subcalendarName: 'Gym'
    });
    const updated = await unlinkCalendarFromGoal(goal.id, 'cal-123');

    expect(updated.linkedCalendars).toHaveLength(0);
  });

  it('should return goal unchanged when unlinking non-existent calendar', async () => {
    const goal = await createGoal({ title: 'Exercise' });
    const updated = await unlinkCalendarFromGoal(goal.id, 'nonexistent');
    expect(updated).toEqual(goal);
  });

  it('should return null when unlinking from non-existent goal', async () => {
    const result = await unlinkCalendarFromGoal('nonexistent', 'cal-123');
    expect(result).toBeNull();
  });
});

// =============================================================================
// Goal Hierarchy Organization
// =============================================================================

describe('Integration: applyGoalOrganization', () => {
  let createGoal, getGoals, applyGoalOrganization;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: false, markerCount: 0, uploadedAt: null, savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    const mod = await import('./identity.js');
    createGoal = mod.createGoal;
    getGoals = mod.getGoals;
    applyGoalOrganization = mod.applyGoalOrganization;
  });

  it('should apply goalType and parentId changes to goals', async () => {
    const apex = await createGoal({ title: 'Apex Goal' });
    const sub = await createGoal({ title: 'Sub Apex Goal' });
    const standard = await createGoal({ title: 'Standard Goal' });

    const result = await applyGoalOrganization([
      { id: apex.id, goalType: 'apex', suggestedParentId: null },
      { id: sub.id, goalType: 'sub-apex', suggestedParentId: apex.id },
      { id: standard.id, goalType: 'standard', suggestedParentId: sub.id }
    ]);

    expect(result.applied).toBe(3);

    const goals = await getGoals();
    const updatedApex = goals.goals.find(g => g.id === apex.id);
    const updatedSub = goals.goals.find(g => g.id === sub.id);
    const updatedStandard = goals.goals.find(g => g.id === standard.id);

    expect(updatedApex.goalType).toBe('apex');
    expect(updatedApex.parentId).toBeNull();
    expect(updatedSub.goalType).toBe('sub-apex');
    expect(updatedSub.parentId).toBe(apex.id);
    expect(updatedStandard.goalType).toBe('standard');
    expect(updatedStandard.parentId).toBe(sub.id);
  });

  it('should prevent a goal from becoming its own parent', async () => {
    const goal = await createGoal({ title: 'Self Referencing' });

    await applyGoalOrganization([
      { id: goal.id, goalType: 'standard', suggestedParentId: goal.id }
    ]);

    const goals = await getGoals();
    const updated = goals.goals.find(g => g.id === goal.id);

    // parentId should remain null — self-cycle prevented
    expect(updated.parentId).toBeNull();
  });

  it('should prevent ancestor cycles in reparenting', async () => {
    const a = await createGoal({ title: 'A' });
    const b = await createGoal({ title: 'B', parentId: a.id });
    const c = await createGoal({ title: 'C', parentId: b.id });

    // Try to make A a child of C (would create A->B->C->A cycle)
    await applyGoalOrganization([
      { id: a.id, suggestedParentId: c.id }
    ]);

    const goals = await getGoals();
    const updatedA = goals.goals.find(g => g.id === a.id);

    // parentId should remain null — cycle prevented
    expect(updatedA.parentId).toBeNull();
  });

  it('promotes a child above its former parent whichever one is listed first', async () => {
    const oldRoot = await createGoal({ title: 'Old root' });
    const pillar = await createGoal({ title: 'Pillar', parentId: oldRoot.id });
    const leaf = await createGoal({ title: 'Leaf', parentId: oldRoot.id });

    const result = await applyGoalOrganization([
      { id: oldRoot.id, goalType: 'sub-apex', suggestedParentId: pillar.id },
      { id: pillar.id, goalType: 'apex', suggestedParentId: null },
      { id: leaf.id, goalType: 'standard', suggestedParentId: pillar.id }
    ]);

    expect(result.applied).toBe(3);
    const parents = Object.fromEntries((await getGoals()).goals.map(g => [g.title, g.parentId]));
    expect(parents).toEqual({ 'Old root': pillar.id, Pillar: null, Leaf: pillar.id });
  });

  it('keeps a goal under its current parent when the suggested one would form a cycle', async () => {
    const root = await createGoal({ title: 'Root' });
    const mid = await createGoal({ title: 'Mid', parentId: root.id });
    const leaf = await createGoal({ title: 'Leaf', parentId: mid.id });

    const result = await applyGoalOrganization([{ id: mid.id, suggestedParentId: leaf.id }]);

    expect(result.applied).toBe(0);
    expect((await getGoals()).goals.find(g => g.id === mid.id).parentId).toBe(root.id);
  });

  it('should ignore invalid goalType values', async () => {
    const goal = await createGoal({ title: 'Test Goal', goalType: 'standard' });

    await applyGoalOrganization([
      { id: goal.id, goalType: 'bogus' }
    ]);

    const goals = await getGoals();
    const updated = goals.goals.find(g => g.id === goal.id);

    // goalType should remain unchanged
    expect(updated.goalType).toBe('standard');
  });

  it('should accept all valid goalType values', async () => {
    const g1 = await createGoal({ title: 'Goal 1' });
    const g2 = await createGoal({ title: 'Goal 2' });
    const g3 = await createGoal({ title: 'Goal 3' });

    await applyGoalOrganization([
      { id: g1.id, goalType: 'apex' },
      { id: g2.id, goalType: 'sub-apex' },
      { id: g3.id, goalType: 'standard' }
    ]);

    const goals = await getGoals();
    expect(goals.goals.find(g => g.id === g1.id).goalType).toBe('apex');
    expect(goals.goals.find(g => g.id === g2.id).goalType).toBe('sub-apex');
    expect(goals.goals.find(g => g.id === g3.id).goalType).toBe('standard');
  });

  it('should skip non-existent goal IDs without error', async () => {
    const goal = await createGoal({ title: 'Exists' });

    const result = await applyGoalOrganization([
      { id: 'nonexistent', goalType: 'apex' },
      { id: goal.id, goalType: 'sub-apex' }
    ]);

    // Only the existing goal counts as changed
    expect(result.applied).toBe(1);

    const goals = await getGoals();
    expect(goals.goals.find(g => g.id === goal.id).goalType).toBe('sub-apex');
  });

  it('should skip reparenting to a non-existent parent', async () => {
    const goal = await createGoal({ title: 'Goal' });

    await applyGoalOrganization([
      { id: goal.id, suggestedParentId: 'nonexistent-parent' }
    ]);

    const goals = await getGoals();
    const updated = goals.goals.find(g => g.id === goal.id);

    // parentId should remain null — target parent doesn't exist
    expect(updated.parentId).toBeNull();
  });

  it('should allow clearing parentId by setting it to null', async () => {
    const parent = await createGoal({ title: 'Parent' });
    const child = await createGoal({ title: 'Child', parentId: parent.id });

    await applyGoalOrganization([
      { id: child.id, suggestedParentId: null }
    ]);

    const goals = await getGoals();
    const updated = goals.goals.find(g => g.id === child.id);
    expect(updated.parentId).toBeNull();
  });
});

describe('Integration: organizeGoals', () => {
  let organizeGoals, createGoal;

  beforeEach(async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: false, markerCount: 0, uploadedAt: null, savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    vi.doMock('./provider/providers.js', () => ({
      getActiveProvider: vi.fn(async () => ({
        id: 'mock-provider',
        name: 'Mock AI',
        type: 'api',
        defaultModel: 'mock-model'
      })),
      getProviderById: vi.fn(async () => ({
        id: 'mock-provider',
        name: 'Mock AI',
        type: 'api',
        defaultModel: 'mock-model'
      }))
    }));

    // callProviderAISimple mock set per-test to use actual goal IDs
    vi.doMock('./aiProvider.js', () => ({
      callProviderAISimple: vi.fn(async () => ({ text: '{}' })),
      parseLLMJSON: vi.fn((text) => JSON.parse(text))
    }));

    const mod = await import('./identity.js');
    organizeGoals = mod.organizeGoals;
    createGoal = mod.createGoal;
  });

  it('should return LLM organization suggestion', async () => {
    const goal1 = await createGoal({ title: 'Health & Fitness' });
    const goal2 = await createGoal({ title: 'Learn Spanish' });

    // Re-mock with actual goal IDs
    const { callProviderAISimple, parseLLMJSON } = await import('./aiProvider.js');
    callProviderAISimple.mockResolvedValue({
      text: JSON.stringify({
        apexGoal: { existingId: null, suggestedTitle: 'Live fully', suggestedDescription: 'The ultimate purpose' },
        organization: [
          { id: goal1.id, goalType: 'sub-apex', suggestedParentId: null, reasoning: 'Major life pillar' },
          { id: goal2.id, goalType: 'standard', suggestedParentId: goal1.id, reasoning: 'Supports pillar' }
        ],
        suggestedSubApex: [],
        analysis: 'Your goals center around personal growth.'
      })
    });
    parseLLMJSON.mockImplementation((text) => JSON.parse(text));

    const result = await organizeGoals();

    expect(result.apexGoal).toEqual({
      existingId: null,
      suggestedTitle: 'Live fully',
      suggestedDescription: 'The ultimate purpose'
    });
    expect(result.organization).toHaveLength(2);
    expect(result.organization[0].goalType).toBe('sub-apex');
    expect(result.organization[1].suggestedParentId).toBe(goal1.id);
    expect(result.analysis).toContain('personal growth');
  });

  it('names the categories to the model and returns only pillars that can be saved', async () => {
    await createGoal({ title: 'Goal A' });
    await createGoal({ title: 'Goal B' });
    const { callProviderAISimple } = await import('./aiProvider.js');
    const organize = async (suggestedSubApex) => {
      callProviderAISimple.mockResolvedValue({ text: JSON.stringify({ apexGoal: { suggestedTitle: 'Live fully' }, organization: [], suggestedSubApex }) });
      return (await organizeGoals()).suggestedSubApex;
    };

    expect(await organize([
      { title: '  ', category: 'health' },
      { title: 'Good work', description: 'd'.repeat(2500), category: 'career' },
      { title: 't'.repeat(300), category: 'health' },
      { description: 'no title' },
      { title: 'Third', category: 'family' },
      { title: 'Fourth', category: 'family' },
    ])).toEqual([
      { title: 'Good work', description: 'd'.repeat(2000), category: 'legacy' },
      { title: 't'.repeat(200), description: '', category: 'health' },
      { title: 'Third', description: '', category: 'family' },
    ]);
    expect(await organize(undefined)).toEqual([]);
    expect(callProviderAISimple.mock.calls[0].join(' ')).toContain('"creative"|"family"|"health"|"financial"|"legacy"|"mastery"');
  });

  it('returns only moves that Apply can save, and refuses a reply without a main goal', async () => {
    const [first, second] = [await createGoal({ title: 'Goal A' }), await createGoal({ title: 'Goal B', goalType: 'sub-apex' })];
    const { callProviderAISimple } = await import('./aiProvider.js');
    const { applyOrganizationInputSchema } = await import('../lib/identityValidation.js');
    const organize = (apexGoal) => {
      callProviderAISimple.mockResolvedValue({ text: JSON.stringify({
        apexGoal,
        organization: [
          { id: first.id, goalType: 'sub_apex', suggestedParentId: 'goal-made-up', reasoning: ['a', 'b'] },
          { id: second.id, goalType: 'pillar', suggestedParentId: '__new_apex__', reasoning: 'Fits.' },
          null,
        ],
        analysis: { summary: 'nested' },
      }) });
      return organizeGoals();
    };

    const result = await organize({ existingId: 'goal-made-up', suggestedTitle: 't'.repeat(300), suggestedDescription: 7 });
    expect(result).toEqual({
      apexGoal: { existingId: null, suggestedTitle: 't'.repeat(200), suggestedDescription: '' },
      organization: [
        { id: first.id, goalType: 'standard', reasoning: '' },
        { id: second.id, goalType: 'sub-apex', suggestedParentId: '__new_apex__', reasoning: 'Fits.' },
      ],
      suggestedSubApex: [],
      analysis: '',
    });
    expect(applyOrganizationInputSchema.safeParse(result).success).toBe(true);
    await expect(organize({ existingId: 'goal-made-up' })).rejects.toMatchObject({ code: 'AI_PARSE_ERROR' });
  });

  it('should throw when fewer than 2 active goals', async () => {
    await createGoal({ title: 'Only one' });

    await expect(organizeGoals()).rejects.toMatchObject({ code: 'TOO_FEW_GOALS' });
  });

  it('should throw when no AI provider is available', async () => {
    vi.resetModules();

    mockIdentityStorage();

    vi.doMock('./genome.js', () => ({
      getGenomeSummary: vi.fn(async () => ({
        uploaded: false, markerCount: 0, uploadedAt: null, savedMarkers: {}
      }))
    }));

    vi.doMock('./taste-questionnaire.js', () => ({
      getTasteProfile: vi.fn(async () => ({
        completedCount: 0, totalSections: 5, overallPercentage: 0, lastSessionAt: null
      }))
    }));

    vi.doMock('./provider/providers.js', () => ({
      getActiveProvider: vi.fn(async () => null),
      getProviderById: vi.fn(async () => null)
    }));

    vi.doMock('./aiProvider.js', () => ({
      callProviderAISimple: vi.fn(),
      parseLLMJSON: vi.fn()
    }));

    const mod = await import('./identity.js');
    const localCreateGoal = mod.createGoal;
    const localOrganizeGoals = mod.organizeGoals;

    await localCreateGoal({ title: 'Goal A' });
    await localCreateGoal({ title: 'Goal B' });

    await expect(localOrganizeGoals()).rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });
});
