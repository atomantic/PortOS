/**
 * Pure helpers behind the DAW's audio-intelligence actions: which library take a selection
 * stands for, how a take's seconds map onto the timeline, and the session, lane and
 * peak edits that analysis, stems and MIDI produce. Nothing here touches the network.
 */

import { parseMidiFile } from '../../../../../server/lib/midiFile.js';
import { midiToSynthScore } from '../../../../../server/lib/songSynth/songSynthMidi.js';
import { LIBRARY_SAMPLE_SECONDS, normalizeSynthSample } from '../../../../../server/lib/songSynth/songSynthSample.js';
import { DAW_MAX_SECONDS, DAW_SYNTH_SOURCE_MAX } from '../../../../../server/lib/daw/dawLimits.js';
import { writeStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { barSeconds, mapLane, newDawId } from './dawArrangement.js';
import { newLane } from './dawLaneStarters.js';

const MAX_SECTIONS = 256;
const round2 = (value) => Math.round(value * 100) / 100;

const sourceClip = (lane) => lane?.clips.find((clip) => clip.sourceTrackId) ?? null;

/**
 * The library take the selection stands for: the selected clip, else the selected lane's first
 * library clip, else the first library clip in the session. Null when the session has none.
 */
export function intelTargetOf(session, selection) {
  const lanes = session?.lanes ?? [];
  const selected = lanes.find((lane) => lane.id === selection?.laneId);
  const picked = selected?.clips.find((clip) => clip.id === selection?.clipId && clip.sourceTrackId);
  const lane = picked ? selected : (sourceClip(selected) ? selected : lanes.find((candidate) => sourceClip(candidate)));
  const clip = picked ?? sourceClip(lane);
  if (lane && clip) {
    return { trackId: clip.sourceTrackId, renderId: clip.sourceRenderId ?? null, laneId: lane.id, clipId: clip.id, laneName: lane.name, clip };
  }
  if (session?.trackId) {
    return { trackId: session.trackId, renderId: null, laneId: null, clipId: null, laneName: session.title, clip: null };
  }
  return null;
}

export const intelTargetKey = (target) => (target ? `${target.trackId}:${target.renderId ?? ''}` : '');

/** Convert between a take's own seconds and timeline seconds through the clip that places it. */
export function clipTimeMapper(clip) {
  const rate = clip?.playbackRate || 1;
  const inSec = clip?.inSec ?? 0;
  const startSec = clip?.startSec ?? 0;
  return {
    toTimeline: (sourceSec) => startSec + (sourceSec - inSec) / rate,
    toSource: (timelineSec) => inSec + (timelineSec - startSec) * rate,
  };
}

/** The tempo, key and section markers a session takes from a track's analysis; null fields are left alone. */
export function sessionSyncPatch(session, analysis, mapper) {
  const patch = {};
  const rate = mapper.toTimeline(1) - mapper.toTimeline(0);
  if (analysis.bpm > 0) patch.bpm = Math.min(300, Math.max(30, round2(analysis.bpm / (rate > 0 ? rate : 1))));
  if (analysis.key?.key) patch.key = `${analysis.key.key} ${analysis.key.mode ?? ''}`.trim().slice(0, 40);
  const sections = (analysis.sections ?? []).flatMap((section) => {
    const startSec = Math.max(0, round2(mapper.toTimeline(section.startSec)));
    const endSec = Math.min(DAW_MAX_SECONDS, round2(mapper.toTimeline(section.endSec)));
    const label = String(section.label ?? '').trim().slice(0, 200);
    return label && endSec > startSec ? [{ id: newDawId('section'), label, startSec, endSec }] : [];
  }).slice(0, MAX_SECTIONS);
  if (sections.length) patch.sections = sections;
  return { ...session, ...patch };
}

/**
 * Lay freshly imported stem lanes over the clip they came from: same place, trim, speed and
 * fades, and mute the full-mix lane so the stems are what plays. Missing lanes or clips are skipped.
 */
export function alignStemLanes(session, { laneId, clipId }, stemLaneIds) {
  const source = session.lanes.find((lane) => lane.id === laneId)?.clips.find((clip) => clip.id === clipId);
  if (!source) return session;
  const aligned = stemLaneIds.reduce((next, id) => mapLane(next, id, (lane) => ({
    clips: lane.clips.map((clip) => ({
      ...clip,
      startSec: source.startSec, durationSec: source.durationSec, inSec: source.inSec, outSec: source.outSec,
      playbackRate: source.playbackRate, loop: source.loop, fadeInSec: source.fadeInSec, fadeOutSec: source.fadeOutSec, gainDb: source.gainDb,
    })),
  })), session);
  return mapLane(aligned, laneId, () => ({ muted: true }));
}

const stemName = (clip) => (clip.stemRole ? clip.stemRole[0].toUpperCase() + clip.stemRole.slice(1) : 'Sample');

/**
 * A PortOS Synth lane that plays a library clip through the sampler (or, with `vocoder`, uses it as
 * the modulator of a sawtooth carrier). The slice starts at the clip's trim point, plays at the
 * source speed and starts where the clip does, within the session's length limit, for at most the sampler's
 * `LIBRARY_SAMPLE_SECONDS`. `fileSeconds` is the decoded length of the whole file.
 */
export function samplerLane(clip, { bpm, fileSeconds, vocoder = false }) {
  if (!(fileSeconds > 0)) throw new Error('Wait for the clip audio to finish loading.');
  const barSec = barSeconds({ bpm, timeSignature: [4, 4] });
  const offset = Math.max(0, clip.startSec);
  const bars = Math.max(1, Math.floor(DAW_MAX_SECONDS / barSec));
  const lengthSec = bars * barSec;
  if (offset >= lengthSec - 0.1) throw new Error(`A Synth lane lasts at most ${DAW_MAX_SECONDS / 3600} hours from bar 1. Move the clip earlier first.`);
  const hold = Math.min(clip.durationSec, lengthSec - offset - 0.05, LIBRARY_SAMPLE_SECONDS);
  const sliceEnd = Math.min(clip.outSec, clip.inSec + hold);
  const usedBars = Math.min(bars, Math.max(1, Math.ceil((offset + hold + 0.5) / barSec)));
  const label = `${stemName(clip)} · ${clip.label}`.slice(0, 255);
  const sample = normalizeSynthSample({
    origin: 'library', filename: clip.audioFilename, label,
    start: Math.min(1, clip.inSec / fileSeconds), end: Math.min(1, sliceEnd / fileSeconds),
  });
  const tracks = vocoder
    ? `  voice: note("~").volume(0),\n  carrier: note("c3").sound("sawtooth").vocode("voice"),\n`
    : '  voice: note("~"),\n';
  const base = `import { note, song } from "portos-synth";\n\nexport default song({ title: ${JSON.stringify(label)}, bpm: ${Math.round(bpm)}, bars: ${usedBars} }, {\n${tracks}});\n`;
  const synthSource = writeStudio(base, { patches: [{ track: 'voice', layer: 0, add: [{ t: round2(offset), n: sample.root, d: round2(hold) }], sample }] });
  return newLane('synth', `${vocoder ? 'Vocoder' : 'Sampler'} · ${stemName(clip)}`.slice(0, 200), { synthSource });
}

/**
 * One editable Synth lane per MIDI track of a transcription, placed through the clip's time map and
 * written as real time at `bpm`. Notes past the session's length limit, and parts too big for one
 * lane's source, are counted in `dropped` rather than lost silently.
 */
export function midiSynthLanes(bytes, { title, bpm, mapper }) {
  const parsed = parseMidiFile(bytes);
  const barSec = barSeconds({ bpm, timeSignature: [4, 4] });
  const maxBars = Math.max(1, Math.floor(DAW_MAX_SECONDS / barSec));
  const rate = mapper.toTimeline(1) - mapper.toTimeline(0) || 1;
  const placed = parsed.notes.flatMap((note) => {
    const startSec = mapper.toTimeline(note.startSec);
    return startSec >= 0 ? [{ ...note, startSec, durationSec: (note.durationSec ?? 0) * rate }] : [];
  });
  const lanes = [];
  const dropped = { notes: parsed.notes.length - placed.length, lanes: 0 };
  for (const track of new Set(placed.map((note) => note.track))) {
    const notes = placed.filter((note) => note.track === track);
    try {
      const result = midiToSynthScore({ ...parsed, notes, tracks: (parsed.tracks ?? []).filter((item) => item.index === track) }, { title, maxBars, ...(parsed.tempos.length <= 1 && { bpm }) });
      if (result.source.length > DAW_SYNTH_SOURCE_MAX) throw new Error('part too large');
      dropped.notes += result.dropped.notes;
      lanes.push(newLane('synth', (result.parts[0]?.name || `Track ${track + 1}`).slice(0, 200), { synthSource: result.source }));
    } catch {
      dropped.lanes += 1;
      dropped.notes += notes.length;
    }
  }
  return { lanes, dropped, bpm };
}

/** The chord and section segments of an analysis on the timeline, dropping any that fall before bar 1. */
export function timelineSegments(items, mapper) {
  return (items ?? []).flatMap((item) => {
    const startSec = mapper.toTimeline(item.startSec);
    const endSec = mapper.toTimeline(item.endSec);
    return endSec > 0 && endSec > startSec ? [{ ...item, startSec: Math.max(0, startSec), endSec }] : [];
  });
}

/** The peak tier that resolves `totalPx` pixels (else the finest), as the clip waveform's interleaved `[min, max]` array. */
export function peakTierFor(tiers, totalPx) {
  if (!Array.isArray(tiers) || !tiers.length) return null;
  const tier = tiers.find((candidate) => candidate.min.length >= totalPx) ?? tiers.at(-1);
  const peaks = new Float32Array(tier.min.length * 2);
  tier.min.forEach((low, bucket) => {
    peaks[bucket * 2] = low;
    peaks[bucket * 2 + 1] = tier.max[bucket];
  });
  return peaks;
}

/**
 * `sources` with the analysed take's waveform swapped for the analysis' finer peaks when they have more
 * buckets than the decoded preview and describe the same audio length.
 */
export function withIntelPeaks(sources, { audioFilename, durationSec, waveformPeaks }, pxPerSec) {
  const source = sources[audioFilename];
  if (source?.status !== 'ready' || !Array.isArray(waveformPeaks) || Math.abs(source.seconds - durationSec) > 0.5) return sources;
  const peaks = peakTierFor(waveformPeaks, durationSec * pxPerSec);
  return peaks && peaks.length > source.peaks.length ? { ...sources, [audioFilename]: { ...source, peaks } } : sources;
}

