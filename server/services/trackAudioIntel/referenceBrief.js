/** Measure pitch peaks and describe a track's local audio evidence for Synth. */
import { fftInPlace, fftPlan, hannWindow } from '../../lib/audioBeatDsp.js';
import { midiNoteName, pitchClass } from '../../lib/pitchNames.js';

// Sample the mixed spectrum twice per second to retain early pitch contours.
const WINDOW = 4096;
const fixed = (n) => n.toFixed(1);

export function pitchClues(samples, sampleRate) {
  const plan = fftPlan(WINDOW);
  const window = hannWindow(WINDOW);
  const real = new Float64Array(WINDOW);
  const imag = new Float64Array(WINDOW);
  const step = Math.round(sampleRate / 2);
  const peaks = [];
  const binHz = sampleRate / WINDOW;
  for (let offset = 0; offset + WINDOW <= samples.length; offset += step) {
    for (let i = 0; i < WINDOW; i++) real[i] = samples[offset + i] * window[i];
    imag.fill(0);
    fftInPlace(real, imag, plan);
    const mag = (bin) => Math.hypot(real[bin], imag[bin]);
    const candidates = [];
    for (let bin = Math.ceil(55 / binHz); bin <= Math.floor(1500 / binHz); bin++) {
      const left = mag(bin - 1);
      const center = mag(bin);
      const right = mag(bin + 1);
      if (center <= 0.05 || center <= left || center < right) continue;
      const hz = (bin + 0.5 * (left - right) / (left - 2 * center + right)) * binHz;
      candidates.push({ midi: Math.round(69 + 12 * Math.log2(hz / 440)), strength: center });
    }
    candidates.sort((a, b) => b.strength - a.strength);
    const strongest = candidates.slice(0, 4).filter(p => p.strength >= candidates[0].strength * 0.2);
    if (strongest.length) peaks.push({ time: (offset + WINDOW / 2) / sampleRate, pitches: strongest.map(p => p.midi) });
  }
  return peaks;
}

export function arrangementBrief(analysis, pitches) {
  const tempo = analysis.tempoSource === 'manual'
    ? `Manual tempo: ${analysis.bpm} BPM.`
    : analysis.bpm && analysis.tempoConfidence >= 0.45
    ? `Estimated tempo: ${Math.round(analysis.bpm)} BPM (half/double time may also fit).`
    : 'No reliable tempo detected.';
  return [
    `Analyzed the first ${fixed(analysis.durationSec)} seconds of the reference mix. ${tempo}`,
    ...(analysis.key ? [`Estimated key: ${analysis.key.key} ${analysis.key.mode}.`] : []),
    ...(analysis.chords?.length ? [`Early chord estimates: ${analysis.chords.slice(0, 12).map(c => `${fixed(c.startSec)}s ${c.label}`).join(', ')}.`] : []),
    ...analysis.sections.slice(0, 8).map(({ startSec, endSec, energy }) => {
      const frames = pitches.filter(({ time }) => time >= startSec && time < endSec);
      const counts = new Map();
      for (const { pitches: notes } of frames) {
        for (const note of new Set(notes.map(pitchClass))) counts.set(note, (counts.get(note) ?? 0) + 1);
      }
      const prominent = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([pc]) => midiNoteName(pc + 60).slice(0, -1));
      const contour = frames.slice(0, 8).map(({ time, pitches: [note] }) => `${fixed(time)}s ${midiNoteName(note)}`);
      const attacks = Object.entries(analysis.features?.onsets ?? {}).map(([band, times]) => {
        const starts = times.filter(time => time >= startSec && time < endSec).slice(0, 4);
        return starts.length ? `${band}: ${starts.map(fixed).join(', ')}` : '';
      }).filter(Boolean);
      return `${fixed(startSec)}–${fixed(endSec)}s: relative energy ${Math.round(energy * 100)}%`
        + (prominent.length ? `; prominent pitch classes ${prominent.join(', ')}; strongest early peaks ${contour.join(', ')}` : '')
        + (attacks.length ? `; first band attacks in seconds (${attacks.join(' / ')})` : '') + '.';
    }),
    'Pitch peaks may include overtones, percussion or vocals. Treat these as clues, not an exact melody, chord chart or stem transcription.',
  ].join('\n');
}
