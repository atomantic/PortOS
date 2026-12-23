import { describe, expect, it } from 'vitest';
import { measureMix } from './mixCheck.js';

const RATE = 48000;
const tone = (seconds, hz, amplitude, phase = 0) => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => amplitude * Math.sin(2 * Math.PI * hz * i / RATE + phase));
const texts = (report) => report.findings.map((note) => note.text).join('\n');

describe('measureMix', () => {
  it('reads a 1 kHz tone at -20 dBFS in both channels as -20 LUFS, centred and mono', () => {
    const left = tone(6, 1000, 0.1);
    const report = measureMix(left, left.slice(), RATE);
    expect(report.integratedLufs).toBeCloseTo(-20, 0);
    expect(Math.abs(report.integratedLufs + 20)).toBeLessThan(0.3);
    expect(report.samplePeakDb).toBeCloseTo(-20, 0);
    expect(report.correlation).toBeCloseTo(1, 2);
    expect(report.bands.mids.shareDb).toBeGreaterThan(-0.5);
  });

  it('finds an intersample peak the samples miss', () => {
    // A quarter-rate tone at 45 degrees lands every sample at 0.707 of its crest.
    const left = tone(2, RATE / 4, 0.9, Math.PI / 4);
    const report = measureMix(left, left.slice(), RATE);
    expect(report.samplePeakDb).toBeCloseTo(20 * Math.log10(0.9 * Math.SQRT1_2), 0);
    expect(report.truePeakDb).toBeGreaterThan(report.samplePeakDb + 2);
    expect(texts(report)).toMatch(/True peak/);
  });

  it('warns about a stereo low end and reports the loudness of each eight bars', () => {
    const quiet = tone(20, 60, 0.05);
    const loud = tone(20, 60, 0.4);
    const left = new Float32Array([...quiet, ...loud]);
    const right = left.map((value) => -value);
    const report = measureMix(left, right, RATE, { bpm: 96 });
    expect(report.lowCorrelation).toBeLessThan(-0.9);
    expect(texts(report)).toMatch(/low end is stereo/);
    expect(report.sections[0]).toMatchObject({ fromBar: 0, toBar: 8 });
    expect(report.sections[0].lufs).toBeLessThan(report.sections.at(-1).lufs - 10);
  });

  it('says a silent take has no measurable audio', () => {
    const silent = new Float32Array(RATE * 2);
    const report = measureMix(silent, silent, RATE);
    expect(report.integratedLufs).toBeNull();
    expect(report.findings).toEqual([{ level: 'warn', text: 'No measurable audio: the take is silent.' }]);
  });
});
