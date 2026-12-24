import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ chronotypeData: null }));

vi.mock('./store.js', () => ({
  queueDerivedIdentityWrite: (_file, work) => work(),
  CHRONOTYPE_FILE: 'chronotype.json',
  DEFAULT_CHRONOTYPE: { type: null, confidence: 0, behavioralData: {} },
  loadJSON: vi.fn(async () => structuredClone(h.chronotypeData)),
  saveJSON: vi.fn(async (_file, data) => { h.chronotypeData = data; })
}));

vi.mock('../genome.js', () => ({
  getGenomeSummary: vi.fn(async () => ({ savedMarkers: {} }))
}));

const { deriveChronotype, getChronotype, getEnergySchedule, updateChronotypeBehavioral } = await import('./chronotype.js');
const { saveJSON } = await import('./store.js');

describe('deriveChronotype log line', () => {
  let logs;

  beforeEach(() => {
    logs = [];
    h.chronotypeData = { type: null, confidence: 0, behavioralData: { preferredWakeTime: '05:30', preferredSleepTime: '21:00' } };
    vi.spyOn(console, 'log').mockImplementation((...args) => { logs.push(args.join(' ')); });
  });
  afterEach(() => vi.restoreAllMocks());

  it('logs only the marker count, never the chronotype type or confidence', async () => {
    const result = await deriveChronotype();
    const line = logs.find(l => l.includes('Chronotype derived'));
    expect(line).toMatch(/Chronotype derived: \d+ markers$/);
    expect(line).not.toMatch(/morning|intermediate|evening/);
    expect(line).not.toContain(String(result.confidence));
  });
});

it('writes a behavioral edit and its derived values in one save', async () => {
  h.chronotypeData = { behavioralData: { preferredSleepTime: '01:00' } };
  saveJSON.mockClear();
  const updated = await updateChronotypeBehavioral({ preferredWakeTime: '10:00' });

  expect(updated).toMatchObject({
    behavioralData: { preferredSleepTime: '01:00', preferredWakeTime: '10:00' },
    type: 'evening',
    scores: { behavioral: 1, composite: 1 },
  });
  expect(saveJSON).toHaveBeenCalledExactlyOnceWith('chronotype.json', updated);
});

describe('getEnergySchedule', () => {
  beforeEach(() => {
    h.chronotypeData = { type: null, confidence: 0, recommendations: {}, behavioralData: {} };
  });

  it.each([
    ['morning', ['wake', 360, 390], ['exercise', 390, 480], ['peak-focus', 480, 720], ['caffeine-cutoff', 840, 840], ['meal-cutoff', 1140, 1140], ['wind-down', 1230, 1320]],
    ['intermediate', ['wake', 420, 450], ['exercise', 450, 540], ['peak-focus', 570, 780], ['caffeine-cutoff', 900, 900], ['meal-cutoff', 1200, 1200], ['wind-down', 1290, 1380]],
    ['evening', ['wake', 510, 540], ['exercise', 600, 720], ['peak-focus', 660, 900], ['caffeine-cutoff', 960, 960], ['meal-cutoff', 1260, 1260], ['wind-down', 1380, 1440]],
  ])('%s template produces its six schedule bands', async (type, ...expected) => {
    const recs = {
      morning: { wakeTime: '06:00', sleepTime: '22:00', peakFocusStart: '08:00', peakFocusEnd: '12:00', exerciseWindow: '06:30-08:00', windDownStart: '20:30', caffeineCutoff: '14:00', lastMealCutoff: '19:00' },
      intermediate: { wakeTime: '07:00', sleepTime: '23:00', peakFocusStart: '09:30', peakFocusEnd: '13:00', exerciseWindow: '07:30-09:00', windDownStart: '21:30', caffeineCutoff: '15:00', lastMealCutoff: '20:00' },
      evening: { wakeTime: '08:30', sleepTime: '00:30', peakFocusStart: '11:00', peakFocusEnd: '15:00', exerciseWindow: '10:00-12:00', windDownStart: '23:00', caffeineCutoff: '16:00', lastMealCutoff: '21:00' },
    };
    h.chronotypeData = { type, confidence: 0.8, derivedAt: 'now', recommendations: recs[type] };

    const result = await getEnergySchedule();

    expect(result.zones.map(({ id, startMin, endMin }) => [id, startMin, endMin])).toEqual(expected);
    expect(result).toMatchObject({ type, confidence: 0.8 });
  });

  it('omits malformed times and reversed exercise windows', async () => {
    h.chronotypeData = {
      type: 'intermediate', confidence: 0.8, derivedAt: 'now', recommendations: {
        wakeTime: '25:99',
        exerciseWindow: '09:00-07:30',
        peakFocusStart: '25:99',
        peakFocusEnd: '13:00',
        windDownStart: '25:99',
        sleepTime: '22:00',
      }
    };

    expect((await getEnergySchedule()).zones).toEqual([]);
  });

  it('returns an empty schedule when recommendations are absent', async () => {
    h.chronotypeData = { type: 'evening', confidence: 0.8, derivedAt: 'now' };

    expect(await getEnergySchedule()).toEqual({ zones: [], type: null, confidence: 0 });
  });
});

it('clears a behavioral time sent as null and keeps one left out', async () => {
  h.chronotypeData = { behavioralData: { preferredWakeTime: '05:00', preferredSleepTime: '21:00' } };
  const updated = await updateChronotypeBehavioral({ preferredWakeTime: null });

  expect(updated.behavioralData).toEqual({ preferredSleepTime: '21:00' });
  expect(updated).toMatchObject({ type: 'morning', scores: { behavioral: -1 } });

  const cleared = await updateChronotypeBehavioral({ preferredSleepTime: null });
  expect(cleared.behavioralData).toEqual({});
  expect(cleared).toMatchObject({ type: 'intermediate', confidence: 0 });
});

describe('the CRY1 marker (#26793)', () => {
  const others = {
    clockGene: { rsid: 'rs1801260', status: 'beneficial', signal: -1 },
    per2: { rsid: 'rs35333999', status: 'beneficial', signal: -1 },
    dec2: { rsid: 'rs57875989', status: 'beneficial', signal: -1 },
    mtnr1b: { rsid: 'rs4753426', status: 'beneficial', signal: 0 },
  };
  const derivedAt = '2026-01-01T00:00:00.000Z';
  const stored = (geneticMarkers) => ({ type: 'morning', confidence: 0.5, scores: { genetic: -0.85 }, behavioralData: {}, derivedAt, recommendations: { wakeTime: '06:00' }, geneticMarkers });

  it.each([
    ['concern', -1, 1, -0.25, 'intermediate'],
    ['beneficial', 1, -1, -0.85, 'morning'],
  ])('corrects a %s stored with the signal %i on the next read, without a genome here', async (status, old, signal, genetic, type) => {
    h.chronotypeData = stored({ ...others, cry1: { rsid: 'rs2287161', status, signal: old } });
    const corrected = await getChronotype();
    expect(corrected).toMatchObject({ type, scores: { genetic }, derivedAt, geneticMarkers: { ...others, cry1: { signal } } });
    expect(h.chronotypeData).toMatchObject({ type, geneticMarkers: { cry1: { signal } } });
  });

  it('leaves a record without it as it is', async () => {
    h.chronotypeData = stored(others);
    saveJSON.mockClear();
    expect(await getChronotype()).toEqual(stored(others));
    expect(saveJSON).not.toHaveBeenCalled();
  });
});

describe('saved wake and sleep times (#26608)', () => {
  const bands = async () => Object.fromEntries((await getEnergySchedule()).zones.map(({ id, startMin, endMin }) => [id, [startMin, endMin]]));

  it.each([
    // [saved times, wake band, wind-down band]
    [{ preferredWakeTime: '10:00', preferredSleepTime: '02:00' }, [600, 630], [30, 120]],
    [{ preferredWakeTime: '05:15', preferredSleepTime: '21:15' }, [315, 345], [1185, 1275]],
    [{ preferredSleepTime: '00:00' }, [510, 540], [1350, 1440]],
    [{ preferredWakeTime: '10:00' }, [600, 630], [1380, 1440]],
    [{}, [420, 450], [1290, 1380]],
  ])('%j give the wake and wind-down bands', async (saved, wake, windDown) => {
    h.chronotypeData = { behavioralData: {} };
    await updateChronotypeBehavioral(saved);
    expect(await bands()).toMatchObject({ wake, 'wind-down': windDown });
  });

  it('keeps the other times of the type', async () => {
    h.chronotypeData = { behavioralData: {} };
    const { recommendations } = await updateChronotypeBehavioral({ preferredWakeTime: '10:00', preferredSleepTime: '02:00' });
    expect(recommendations).toMatchObject({
      wakeTime: '10:00', sleepTime: '02:00', windDownStart: '00:30',
      peakFocusStart: '11:00', peakFocusEnd: '15:00', exerciseWindow: '10:00-12:00', caffeineCutoff: '14:00', lastMealCutoff: '20:30',
    });
  });

  it('shows the saved times of a record that was stored with those of the type, without a write', async () => {
    h.chronotypeData = {
      type: 'evening', confidence: 0.3, derivedAt: '2026-01-01T00:00:00.000Z',
      behavioralData: { preferredWakeTime: '10:00', preferredSleepTime: '02:00' },
      recommendations: { wakeTime: '08:30', sleepTime: '00:30', windDownStart: '23:00', caffeineCutoff: '12:00' },
    };
    saveJSON.mockClear();
    expect((await getChronotype()).recommendations).toEqual({
      wakeTime: '10:00', sleepTime: '02:00', windDownStart: '00:30', caffeineCutoff: '12:00',
    });
    expect(saveJSON).not.toHaveBeenCalled();
  });
});
