import { describe, expect, it, vi } from 'vitest';
import { sanitizeRecordForWire } from '../../lib/syncWire.js';
import { runDailySynthSketch } from './dailySynthSketch.js';

const score = `import { note, song } from "portos-synth";
const lead = note("<[c4 e4] [d4 g4]>").sound("sine").gain(0.25);
export default song({ bpm: 120, bars: 32 }, { lead });`;

function fixture() {
  const commission = {
    id: 'commission-example', enabled: true, targetAbility: 'music', dailySynthPreset: true,
    schedule: { kind: 'DAILY', timezone: 'America/Los_Angeles' },
    dailySynth: { styleNotes: ['Warm tape wobble', 'Subtle odd-meter pulse'] },
    runs: [],
  };
  return {
    commission, trigger: 'schedule', profile: {}, now: new Date('2026-12-11T04:00:00Z'),
    reload: vi.fn(async () => commission),
    persist: vi.fn(async (entry) => ({ run: entry })),
    charge: vi.fn(async () => {}),
    composeSketch: vi.fn(async () => ({ code: score })),
    saveSketch: vi.fn(async () => 'track-example'),
    notifySketch: vi.fn(async () => {}),
  };
}

describe('Daily Synth Sketch', () => {
  it('turns exactly one note into a real 64-second WAV and hands the saved track to Review Hub', async () => {
    const run = fixture();
    await expect(runDailySynthSketch(run)).resolves.toMatchObject({ status: 'completed', trackId: 'track-example' });
    expect(run.composeSketch).toHaveBeenCalledExactlyOnceWith({ note: 'Warm tape wobble', profile: {} });
    const output = run.saveSketch.mock.calls[0][0];
    expect(output.code).toBe(score);
    expect(output.wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(output.wav.readUInt32LE(40)).toBe(64 * 48_000 * 4);
    expect(run.persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      consumedStyleNote: 'Warm tape wobble', synthDay: '2026-12-10', synthTrackId: 'track-example',
    }));
    expect(run.notifySketch).toHaveBeenCalledExactlyOnceWith('track-example');
  }, 30_000);

  it('does not call a model for an empty queue or a second scheduled sketch on the same local date', async () => {
    const run = fixture();
    run.commission.runs.push({ synthDay: '2026-12-10', synthTrackId: 'track-example' });
    await expect(runDailySynthSketch(run)).resolves.toMatchObject({ status: 'skipped', reason: 'A Synth sketch already finished today' });
    run.commission.runs = [];
    run.commission.dailySynth.styleNotes = [];
    await expect(runDailySynthSketch(run)).resolves.toMatchObject({ status: 'skipped', reason: 'Add a listening note to the Synth queue' });
    expect(run.composeSketch).not.toHaveBeenCalled();
  });

  it('does not save or consume a note when the run fails or the queue changes during generation', async () => {
    const run = fixture();
    run.renderSketch = vi.fn(async () => ({ durationSeconds: 5 }));
    await expect(runDailySynthSketch(run)).resolves.toMatchObject({ status: 'failed' });
    run.renderSketch.mockImplementationOnce(async () => {
      run.commission.dailySynth.styleNotes = [];
      return { durationSeconds: 66 };
    });
    await expect(runDailySynthSketch(run)).resolves.toMatchObject({ status: 'skipped' });
    expect(run.saveSketch).not.toHaveBeenCalled();
    expect(run.persist).not.toHaveBeenCalled();
    expect(run.notifySketch).not.toHaveBeenCalled();
  });

  it('never sends a listening note in the commission federation payload', () => {
    const { commission } = fixture();
    const wire = sanitizeRecordForWire('creativeCommission', commission);
    expect(wire.dailySynthPreset).toBe(true);
    expect(wire).not.toHaveProperty('dailySynth');
    expect(JSON.stringify(wire)).not.toContain('Warm tape wobble');
  });
});

it('reports the structured compose timeout without leaking private model output or consuming the note', async () => {
  const run = fixture();
  run.composeSketch.mockRejectedValueOnce(Object.assign(new Error('private model text'), {
    code: 'RUN_RUNTIME_BUDGET_EXHAUSTED',
    timeoutBound: 'absolute',
  }));
  const result = await runDailySynthSketch(run);
  expect(result).toMatchObject({ status: 'failed', error: expect.stringMatching(/timed out while composing/) });
  expect(result.error).not.toContain('private model text');
  expect(run.composeSketch).toHaveBeenCalledTimes(1);
  expect(run.charge).not.toHaveBeenCalled();
  expect(run.saveSketch).not.toHaveBeenCalled();
  expect(run.persist).not.toHaveBeenCalled();
  expect(run.commission.dailySynth.styleNotes).toHaveLength(2);
});
