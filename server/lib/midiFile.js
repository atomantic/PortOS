// Minimal Standard MIDI File parser + normalizer for the MIDI visualization UI (#2477) — in-tree, zero
// deps.
//
// `parseMidiFile(arrayBuffer)` parses SMF format 0/1 (running status, note-on vel-0-as-off, tempo map
// incl. mid-file changes, SMPTE division, track names) into the piano-roll view-model `{ durationSec,
// minMidi, maxMidi, notes:[{id,midi,startSec,durationSec,velocity,track,name}], tracks, tempos }`.
// Throws on non-MIDI bytes. Consumed by the client's `useMidiNotes` → `<MidiPianoRoll>` and the music
// video song digest (`musicVideoMidiDigest.js`). NOT the lead-sheet parser
// (`scoreNotation.js`).
//
// Minimal Standard MIDI File (SMF) parser + normalizer for the MIDI
// visualization UI (<MidiVisualization> / <MidiPianoRoll>). Parses format 0/1
// files down to the events the piano-roll needs — note-on/off, tempo map,
// track names — and normalizes them into a stable view-model with absolute
// seconds. Pure byte math, no canvas/React/fetch, so it's unit-testable with
// hand-built fixture bytes. Intentionally in-tree (no MIDI dependency): the
// roll only needs notes + tempo, not CC lanes or sysex payloads.
//
// View-model shape (consumed by useMidiNotes → MidiPianoRoll):
// {
//   durationSec, minMidi, maxMidi,
//   notes: [{ id, midi, startSec, durationSec, velocity, track, name }],
//   tracks: [{ index, name?, noteCount, program (GM 0-127 or null), drums }],
//   tempos: [{ timeSec, bpm }],
//   timeSignatures: [{ timeSec, numerator, denominator }],
// }
//
// `encodeMidiFile(model)` is the inverse: it writes that view-model (the
// fields above, read loosely) back to SMF Format 1 bytes.

import { midiNoteName } from './pitchNames.js';

const DEFAULT_TEMPO_US = 500000; // 120 BPM — the SMF default until a Set Tempo event

/** Read a big-endian uint of `bytes` length at `pos`. */
const readUint = (view, pos, bytes) => {
  let v = 0;
  for (let i = 0; i < bytes; i += 1) v = (v << 8) | view.getUint8(pos + i);
  return v >>> 0;
};

/** Read a MIDI variable-length quantity. Returns { value, next }. */
const readVarLen = (view, pos, end) => {
  let value = 0;
  let p = pos;
  for (let i = 0; i < 4 && p < end; i += 1) {
    const byte = view.getUint8(p);
    p += 1;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, next: p };
  }
  return { value, next: p };
};

const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: false }) : null;
const decodeText = (view, pos, len) => {
  if (!textDecoder) return '';
  return textDecoder.decode(new Uint8Array(view.buffer, view.byteOffset + pos, len)).trim();
};

/**
 * Parse one MTrk chunk body into raw tick-timed events.
 * Handles running status, note-on velocity 0 as note-off, and skips
 * sysex/meta payloads it doesn't care about.
 */
const parseTrackEvents = (view, start, end) => {
  const events = []; // { tick, type: 'on'|'off'|'tempo'|'name', ... }
  let pos = start;
  let tick = 0;
  let runningStatus = 0;
  while (pos < end) {
    const delta = readVarLen(view, pos, end);
    tick += delta.value;
    pos = delta.next;
    if (pos >= end) break;

    let status = view.getUint8(pos);
    if (status & 0x80) {
      pos += 1;
    } else {
      // Running status: reuse the previous channel-message status byte.
      if (!(runningStatus & 0x80)) break; // malformed — bail out of this track
      status = runningStatus;
    }

    if (status === 0xff) {
      // Meta event: type byte + varlen payload.
      const metaType = view.getUint8(pos);
      const len = readVarLen(view, pos + 1, end);
      const dataPos = len.next;
      if (metaType === 0x51 && len.value >= 3) {
        events.push({ tick, type: 'tempo', usPerQuarter: readUint(view, dataPos, 3) });
      } else if (metaType === 0x58 && len.value >= 2) {
        events.push({ tick, type: 'meter', numerator: view.getUint8(dataPos), denominator: 2 ** view.getUint8(dataPos + 1) });
      } else if (metaType === 0x03 && len.value > 0) {
        events.push({ tick, type: 'name', name: decodeText(view, dataPos, len.value) });
      } else if (metaType === 0x2f) {
        break; // End of Track — `pos` is not read after the loop, so don't bother advancing it
      }
      pos = dataPos + len.value;
      runningStatus = 0; // meta/sysex cancel running status
      continue;
    }
    if (status === 0xf0 || status === 0xf7) {
      const len = readVarLen(view, pos, end);
      pos = len.next + len.value;
      runningStatus = 0;
      continue;
    }

    runningStatus = status;
    const kind = status & 0xf0;
    const channel = status & 0x0f;
    const dataLen = kind === 0xc0 || kind === 0xd0 ? 1 : 2;
    if (pos + dataLen > end) break;
    if (kind === 0xc0) {
      events.push({ tick, type: 'program', program: view.getUint8(pos), channel });
    } else if (kind === 0x90 || kind === 0x80) {
      const midi = view.getUint8(pos);
      const velocity = view.getUint8(pos + 1);
      if (kind === 0x90 && velocity > 0) events.push({ tick, type: 'on', midi, velocity, channel });
      else events.push({ tick, type: 'off', midi, channel });
    }
    pos += dataLen;
  }
  return events;
};

/**
 * Build a tick→seconds converter from the file's tempo events.
 * PPQ division uses the piecewise tempo map; SMPTE division is a fixed
 * seconds-per-tick and ignores tempo events entirely (per the SMF spec).
 */
const buildTickToSec = (division, tempoEvents) => {
  if (division & 0x8000) {
    // SMPTE: high byte is negative frames/sec, low byte is ticks/frame.
    const fps = 256 - ((division >> 8) & 0xff); // two's complement of the negative byte
    const ticksPerFrame = division & 0xff;
    const secPerTick = 1 / (fps * ticksPerFrame || 1);
    return (tick) => tick * secPerTick;
  }
  const ppq = division || 480;
  // Piecewise segments: seconds accumulated up to each tempo change.
  const changes = [...tempoEvents].sort((a, b) => a.tick - b.tick);
  const segments = [];
  let curTick = 0;
  let curSec = 0;
  let curUs = DEFAULT_TEMPO_US;
  changes.forEach((c) => {
    if (c.tick > curTick) {
      curSec += ((c.tick - curTick) * curUs) / (ppq * 1e6);
      curTick = c.tick;
    }
    curUs = c.usPerQuarter;
    segments.push({ tick: curTick, sec: curSec, usPerQuarter: curUs });
  });
  const DEFAULT_BASE = { tick: 0, sec: 0, usPerQuarter: DEFAULT_TEMPO_US };
  return (tick) => {
    // Binary-search the last segment whose tick ≤ the query tick (segments are
    // sorted ascending). Falls back to the SMF default tempo for ticks before
    // the first tempo change. O(log segments) instead of a per-note linear scan
    // — only material for tempo-automation-dense files, but free to get right.
    let lo = 0;
    let hi = segments.length - 1;
    let base = DEFAULT_BASE;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].tick <= tick) { base = segments[mid]; lo = mid + 1; } else { hi = mid - 1; }
    }
    return base.sec + ((tick - base.tick) * base.usPerQuarter) / (ppq * 1e6);
  };
};

/**
 * Parse an SMF file into the piano-roll view-model.
 *
 * @param {ArrayBuffer|Uint8Array} buffer — raw `.mid` bytes.
 * @returns {{ durationSec:number, minMidi:number, maxMidi:number,
 *   notes:Array<{id:string,midi:number,startSec:number,durationSec:number,velocity:number,track:number,name:string}>,
 *   tracks:Array<{index:number,name:string|null,noteCount:number,program:number|null,drums:boolean}>,
 *   tempos:Array<{timeSec:number,bpm:number}>,
 *   timeSignatures:Array<{timeSec:number,numerator:number,denominator:number}> }}
 * @throws {Error} when the buffer is not a parseable SMF file.
 */
export const parseMidiFile = (buffer) => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 14 || readUint(view, 0, 4) !== 0x4d546864) {
    throw new Error('Not a MIDI file (missing MThd header)');
  }
  const headerLen = readUint(view, 4, 4);
  const trackCount = readUint(view, 10, 2);
  const division = readUint(view, 12, 2);

  // Walk the MTrk chunks (skip unknown chunk types per the spec).
  const rawTracks = [];
  let pos = 8 + headerLen;
  while (pos + 8 <= bytes.length && rawTracks.length < trackCount) {
    const chunkType = readUint(view, pos, 4);
    const chunkLen = readUint(view, pos + 4, 4);
    const bodyStart = pos + 8;
    const bodyEnd = Math.min(bodyStart + chunkLen, bytes.length);
    if (chunkType === 0x4d54726b) rawTracks.push(parseTrackEvents(view, bodyStart, bodyEnd));
    pos = bodyStart + chunkLen;
  }
  if (!rawTracks.length) throw new Error('MIDI file has no tracks');

  const tempoEvents = rawTracks.flat().filter((e) => e.type === 'tempo');
  const meterEvents = rawTracks.flat().filter((e) => e.type === 'meter').sort((a, b) => a.tick - b.tick);
  const tickToSec = buildTickToSec(division, tempoEvents);

  const notes = [];
  const tracks = [];
  rawTracks.forEach((events, trackIndex) => {
    // Keyed per channel+pitch so a multi-channel format-0 file can't have one
    // channel's note-off truncate a same-pitch note held on another channel.
    const open = new Map(); // (channel<<8)|midi → { startTick, velocity } (last-on wins)
    let name = null;
    let program = null;
    let drumNotes = 0;
    let noteCount = 0;
    events.forEach((ev) => {
      if (ev.type === 'name' && !name) name = ev.name;
      if (ev.type === 'program' && program === null) program = ev.program;
      // General MIDI channel 10 (index 9) is the percussion kit.
      if (ev.type === 'on' && ev.channel === 9) drumNotes += 1;
      if (ev.type !== 'on' && ev.type !== 'off') return;
      const key = ((ev.channel || 0) << 8) | ev.midi;
      if (ev.type === 'on') {
        // Retrigger of an already-open pitch closes the previous note first.
        const prev = open.get(key);
        if (prev) pushNote(prev, ev.tick);
        open.set(key, { midi: ev.midi, startTick: ev.tick, velocity: ev.velocity });
      } else {
        const prev = open.get(key);
        if (prev) { pushNote(prev, ev.tick); open.delete(key); }
      }
    });
    // Notes left open at end-of-track get a minimal duration instead of vanishing.
    open.forEach((prev) => pushNote(prev, prev.startTick + 1));

    function pushNote(prev, endTick) {
      const startSec = tickToSec(prev.startTick);
      const endSec = tickToSec(Math.max(endTick, prev.startTick + 1));
      notes.push({
        id: `${trackIndex}:${notes.length}`,
        midi: prev.midi,
        startSec,
        durationSec: Math.max(endSec - startSec, 0.001),
        velocity: prev.velocity / 127,
        track: trackIndex,
        name: midiNoteName(prev.midi),
      });
      noteCount += 1;
    }
    tracks.push({ index: trackIndex, name, noteCount, program, drums: noteCount > 0 && drumNotes * 2 >= noteCount });
  });

  notes.sort((a, b) => a.startSec - b.startSec || a.midi - b.midi);
  let durationSec = 0;
  let minMidi = 127;
  let maxMidi = 0;
  notes.forEach((n) => {
    durationSec = Math.max(durationSec, n.startSec + n.durationSec);
    minMidi = Math.min(minMidi, n.midi);
    maxMidi = Math.max(maxMidi, n.midi);
  });
  if (!notes.length) { minMidi = 60; maxMidi = 71; }

  return {
    durationSec,
    minMidi,
    maxMidi,
    notes,
    tracks: tracks.filter((t) => t.noteCount > 0 || tracks.length === 1),
    tempos: tempoEvents
      .sort((a, b) => a.tick - b.tick)
      .map((e) => ({ timeSec: tickToSec(e.tick), bpm: Math.round(60e6 / e.usPerQuarter) })),
    timeSignatures: meterEvents.map((e) => ({ timeSec: tickToSec(e.tick), numerator: e.numerator, denominator: e.denominator })),
  };
};

// ---------------------------------------------------------------------------
// Encoding.

const DRUM_CHANNEL = 9;
const clampInt = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)));

/** A MIDI variable-length quantity as bytes. */
const varLen = (value) => {
  let v = Math.max(0, Math.floor(value));
  const out = [v & 0x7f];
  while ((v >>= 7) > 0) out.unshift((v & 0x7f) | 0x80);
  return out;
};

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const metaText = (type, text) => {
  const bytes = textEncoder ? [...textEncoder.encode(String(text))].slice(0, 255) : [];
  return [0xff, type, ...varLen(bytes.length), ...bytes];
};

const chunk = (type, body) => [
  ...[...type].map((c) => c.charCodeAt(0)),
  (body.length >>> 24) & 0xff, (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff,
  ...body,
];

/** Write `[{ tick, bytes }]` as an MTrk body with delta times and an End of Track. */
const trackBody = (events) => {
  const body = [];
  let last = 0;
  for (const { tick, bytes } of events) {
    body.push(...varLen(tick - last), ...bytes);
    last = tick;
  }
  body.push(0x00, 0xff, 0x2f, 0x00);
  return body;
};

/**
 * Seconds → ticks through a piecewise tempo map, the inverse of the parser's
 * tick → seconds. Tempo changes land on whole ticks so both directions agree.
 */
const buildSecToTick = (tempos, ppq) => {
  const changes = (Array.isArray(tempos) ? tempos : [])
    .filter((t) => Number.isFinite(t?.timeSec) && t.timeSec >= 0 && Number.isFinite(t?.bpm) && t.bpm > 0)
    .map((t) => ({ timeSec: t.timeSec, usPerQuarter: clampInt(60e6 / t.bpm, 1, 0xffffff) }))
    .sort((a, b) => a.timeSec - b.timeSec);
  const segments = [{ tick: 0, sec: 0, usPerQuarter: DEFAULT_TEMPO_US }];
  for (const change of changes) {
    const prev = segments[segments.length - 1];
    const tick = prev.tick + Math.round(((change.timeSec - prev.sec) * ppq * 1e6) / prev.usPerQuarter);
    const sec = prev.sec + ((tick - prev.tick) * prev.usPerQuarter) / (ppq * 1e6);
    if (tick === prev.tick) segments[segments.length - 1] = { ...prev, usPerQuarter: change.usPerQuarter };
    else segments.push({ tick, sec, usPerQuarter: change.usPerQuarter });
  }
  const secToTick = (sec) => {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].sec <= sec + 1e-9) lo = mid; else hi = mid - 1;
    }
    const base = segments[lo];
    return base.tick + Math.max(0, Math.round(((sec - base.sec) * ppq * 1e6) / base.usPerQuarter));
  };
  return { segments, secToTick };
};

/**
 * Encode a `parseMidiFile`-shaped model as Standard MIDI File Format 1 bytes:
 * a conductor track (title, tempo map, time signatures) and one track per
 * entry in `model.tracks` with its name, program change and notes. Drum
 * tracks play on General MIDI channel 10; the others take channels in order,
 * skipping 10. Note velocities are 0..1 as the parser returns them. Notes name
 * their track by `track` (a `tracks[].index`, or the array position when the
 * tracks carry no index).
 *
 * @param {{ title?:string, tempos?:Array<{timeSec:number,bpm:number}>,
 *   timeSignatures?:Array<{timeSec:number,numerator:number,denominator:number}>,
 *   tracks?:Array<{index?:number,name?:string|null,program?:number|null,drums?:boolean}>,
 *   notes?:Array<{midi:number,startSec:number,durationSec:number,velocity?:number,track?:number}> }} model
 * @param {{ ppq?:number }} [options]
 * @returns {Uint8Array}
 */
export const encodeMidiFile = (model, { ppq = 480 } = {}) => {
  const division = clampInt(ppq, 24, 0x7fff);
  const { segments, secToTick } = buildSecToTick(model?.tempos, division);

  const conductor = [];
  if (model?.title) conductor.push({ tick: 0, bytes: metaText(0x03, model.title) });
  for (const { tick, usPerQuarter } of segments) {
    conductor.push({ tick, bytes: [0xff, 0x51, 0x03, (usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff] });
  }
  for (const meter of Array.isArray(model?.timeSignatures) ? model.timeSignatures : []) {
    const numerator = clampInt(meter?.numerator, 1, 255);
    const power = clampInt(Math.log2(meter?.denominator > 0 ? meter.denominator : 4), 0, 7);
    if (!Number.isFinite(meter?.timeSec)) continue;
    conductor.push({ tick: secToTick(Math.max(0, meter.timeSec)), bytes: [0xff, 0x58, 0x04, numerator, power, 24, 8] });
  }
  conductor.sort((a, b) => a.tick - b.tick);

  const tracks = Array.isArray(model?.tracks) ? model.tracks : [];
  const notes = Array.isArray(model?.notes) ? model.notes : [];
  let nextChannel = 0;
  const chunks = [chunk('MTrk', trackBody(conductor))];
  tracks.forEach((track, position) => {
    const key = Number.isInteger(track?.index) ? track.index : position;
    let channel = DRUM_CHANNEL;
    if (!track?.drums) {
      channel = nextChannel % 15;
      if (channel >= DRUM_CHANNEL) channel += 1;
      nextChannel += 1;
    }
    const events = [];
    if (track?.name) events.push({ tick: 0, order: 0, bytes: metaText(0x03, track.name) });
    if (Number.isInteger(track?.program) && !track.drums) {
      events.push({ tick: 0, order: 1, bytes: [0xc0 | channel, clampInt(track.program, 0, 127)] });
    }
    for (const note of notes) {
      if ((note?.track ?? 0) !== key || !Number.isFinite(note.midi) || !Number.isFinite(note.startSec)) continue;
      const midi = clampInt(note.midi, 0, 127);
      const start = secToTick(Math.max(0, note.startSec));
      const end = Math.max(start + 1, secToTick(Math.max(0, note.startSec) + Math.max(0, Number(note.durationSec) || 0)));
      const velocity = clampInt((Number.isFinite(note.velocity) ? note.velocity : 0.8) * 127, 1, 127);
      // Note-offs sort before note-ons on the same tick so a repeated pitch retriggers cleanly.
      events.push({ tick: start, order: 3, bytes: [0x90 | channel, midi, velocity] });
      events.push({ tick: end, order: 2, bytes: [0x80 | channel, midi, 0] });
    }
    events.sort((a, b) => a.tick - b.tick || a.order - b.order);
    chunks.push(chunk('MTrk', trackBody(events)));
  });

  const header = chunk('MThd', [0x00, 0x01, (chunks.length >> 8) & 0xff, chunks.length & 0xff, (division >> 8) & 0xff, division & 0xff]);
  return new Uint8Array([...header, ...chunks.flat()]);
};
