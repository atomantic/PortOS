/**
 * The DAW's playback engine: every lane plays on one AudioContext clock.
 *
 * Graph: clip sources → clip gain (fades) → lane strip (gain → 3-band EQ →
 * pan → mute/solo gate → meter) → group bus (same strip) or master → master
 * (trim → 3-band EQ → gain → limiter → analyser) → speakers. Clips are
 * `AudioBufferSourceNode`s started with sample-accurate `start(when, offset)`.
 * A PortOS Synth lane whose score compiled in the browser plays live: a Synth
 * session's AudioWorklet on this context feeds the lane strip, and each pass is
 * cued with the same `when`/offset as a clip would be, so an edit swaps in
 * without stopping the transport and audio and synth lanes can never drift
 * apart. The strip
 * mirrors the server bounce (`server/lib/daw/dawMixGraph.js`): the same EQ
 * bands, pan law, solo rules and one-pass synth placement. Sidechain ducking
 * exists only in the bounce.
 *
 * The returned object is the `StudioDeck` controls contract (`start, stop,
 * pause, resume, seek, position, loops, analyser, setTrackLevel, trackPeaks`)
 * plus `setSession`, `setBuffer`, `decode`, `lanePeak`, `setLiveSynth`,
 * `liveSynth`, `captureStream` and `dispose`.
 */

import { dawReturnMonitor, orderDawReturns, sendEntries } from '../../../../../server/lib/daw/dawReturnRouting.js';
import { connectDawSends, createDawReturnEffect, measureDawDelayFeedback, pruneDawSends } from './dawReturnAudio.js';
import { acquireAudioSession, resumeAudioContext } from '../../../lib/audioContext.js';
import {
  arrangementSeconds, audibleLaneIds, clipEnvelope, clipPlaySeconds, dbToGain,
  evaluateAutomationCurve, hasActiveAutomation, synthTrackMixOf, synthTrackSilentNames,
} from './dawArrangement.js';

const START_LEAD_SEC = 0.03;
// The next loop pass is scheduled this long before it starts, on the audio clock.
const LOOP_LOOKAHEAD_SEC = 0.25;
const EQ_BANDS = [['lowshelf', 120], ['peaking', 1000], ['highshelf', 6000]];

/** The `sources` key of a Synth lane's timeline picture (its length and waveform peaks). */
export const synthBufferKey = (laneId) => `synth:${laneId}`;

/** A synth lane's pass as a clip for the timeline, placed from bar 1 as playback and the bounce place it. */
export const synthClip = (lane, seconds) => ({
  id: `${lane.id}-synth`, label: 'Synth', audioFilename: synthBufferKey(lane.id), startSec: 0, durationSec: seconds,
  inSec: 0, outSec: seconds, fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false,
});

const bufferFor = (clip, buffers) => buffers.get(clip.audioFilename) ?? null;

function createStrip(context) {
  // Explicit stereo so a mono clip is up-mixed before the balance splits it.
  const input = context.createGain();
  input.channelCount = 2;
  input.channelCountMode = 'explicit';
  input.channelInterpretation = 'speakers';
  const eq = EQ_BANDS.map(([type, frequency]) => {
    const band = context.createBiquadFilter();
    band.type = type;
    band.frequency.value = frequency;
    // The bounce's mid band is one octave wide.
    if (type === 'peaking') band.Q.value = Math.SQRT2;
    return band;
  });
  const splitter = context.createChannelSplitter(2);
  const left = context.createGain();
  const right = context.createGain();
  const merger = context.createChannelMerger(2);
  const gate = context.createGain();
  const meter = context.createAnalyser();
  meter.fftSize = 512;
  input.connect(eq[0]);
  eq[0].connect(eq[1]);
  eq[1].connect(eq[2]);
  eq[2].connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);
  left.connect(merger, 0, 0);
  right.connect(merger, 0, 1);
  merger.connect(gate);
  gate.connect(meter);
  return { input, eq, left, right, gate, meter, output: meter, target: null, sends: new Map(), scratch: new Float32Array(meter.fftSize) };
}

function expandPanPoints(points) {
  const expanded = [];
  for (let i = 0; i < points.length; i += 1) {
    const p0 = points[i];
    expanded.push(p0);
    const p1 = points[i + 1];
    if (!p1 || p0.shape === 'hold') continue;
    if ((p0.value < 0 && p1.value > 0) || (p0.value > 0 && p1.value < 0)) {
      const ratio = (0 - p0.value) / (p1.value - p0.value);
      expanded.push({ atSec: p0.atSec + ratio * (p1.atSec - p0.atSec), value: 0, shape: 'linear' });
    }
  }
  return expanded;
}

function scheduleParamCurve(param, curve, from, at, until, mapValue, fallbackValue, { cancelFrom = at, exponential = false } = {}) {
  if (cancelFrom !== null) param.cancelScheduledValues?.(cancelFrom);
  const scheduleLinear = (value, time, previousValue) => {
    if (!exponential) {
      param.linearRampToValueAtTime(mapValue(value), time);
    } else if (value === previousValue) {
      param.setValueAtTime(mapValue(value), time);
    } else {
      // An exponential amplitude ramp is linear in dB. Mapped dB values are strictly positive.
      param.exponentialRampToValueAtTime(mapValue(value), time);
    }
  };
  const pts = curve.points;
  const startVal = evaluateAutomationCurve(curve, from, fallbackValue);
  param.setValueAtTime(mapValue(startVal), at);
  for (let i = 0; i < pts.length; i += 1) {
    const point = pts[i];
    if (point.atSec <= from || point.atSec > until) continue;
    const prev = i > 0 ? pts[i - 1] : null;
    const time = at + (point.atSec - from);
    if (prev && prev.shape === 'linear') {
      scheduleLinear(point.value, time, prev.value);
    } else {
      param.setValueAtTime(mapValue(point.value), time);
    }
  }
  const nextIdx = pts.findIndex((point) => point.atSec > until);
  if (nextIdx > 0) {
    const prev = pts[nextIdx - 1];
    if (prev.atSec < until && prev.shape === 'linear') {
      const endVal = evaluateAutomationCurve(curve, until, fallbackValue);
      scheduleLinear(endVal, at + (until - from), prev.value);
    }
  }
}

function clearStripAutomation(strip, cancelFrom = 0) {
  strip.input.gain.cancelScheduledValues?.(cancelFrom);
  strip.left.gain.cancelScheduledValues?.(cancelFrom);
  strip.right.gain.cancelScheduledValues?.(cancelFrom);
  strip.gate.gain.cancelScheduledValues?.(cancelFrom);
}

function applyStrip(strip, { gainDb = 0, pan = 0, eq }, open) {
  strip.input.gain.value = dbToGain(gainDb);
  strip.eq[0].gain.value = eq.lowDb;
  strip.eq[1].gain.value = eq.midDb;
  strip.eq[2].gain.value = eq.highDb;
  // The bounce's balance law: the far channel fades and the near one stays at unity.
  strip.left.gain.value = 1 - Math.max(0, pan);
  strip.right.gain.value = 1 + Math.min(0, pan);
  strip.gate.gain.value = open ? 1 : 0;
}

function route(strip, target) {
  if (strip.target === target) return;
  if (strip.target) strip.output.disconnect(strip.target);
  if (target) strip.output.connect(target);
  strip.target = target;
}

function peakOf(analyser, data) {
  if (!analyser) return 0;
  analyser.getFloatTimeDomainData(data);
  let peak = 0;
  for (const value of data) peak = Math.max(peak, Math.abs(value));
  return peak;
}

/** The arrangement facts that decide what is scheduled; mix moves change none of them. */
const scheduleKey = (session) => JSON.stringify([session.loopRange, session.bars, session.bpm, session.timeSignature,
  session.lanes.map((lane) => [lane.id, lane.kind, lane.clips])]);

export function createDawEngine({
  AudioContextCtor = globalThis.AudioContext,
  // `({ context, destination }) => session` from `createSynthSession`; without it Synth lanes are silent.
  createSynth = null,
  onStateChange = () => {},
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  let context = null;
  let master = null;
  let session = null;
  let key = '';
  const buffers = new Map();
  const strips = new Map();
  const groups = new Map();
  const returns = new Map();
  let returnOrder = [];
  let feedbackLatency = 0;
  let feedbackProbe = null;
  // laneId → { session, seconds, ready }: Synth lanes playing live on this context.
  const live = new Map();
  let voices = [];
  let state = 'stopped';
  let playRequest = 0;
  let held = 0;
  // Anchors map the audio clock to timeline seconds: the latest one already reached is current.
  let anchors = [];
  let currentPass = null;
  let loopCount = 0;
  let auditionLoop = null;
  let timer = null;
  let releaseOutput = null;
  let masterTrim = 1;

  const setState = (next) => {
    if (state === next) return;
    state = next;
    onStateChange({ playing: state === 'playing', paused: state === 'paused' });
  };

  let disposed = false;

  const ensureContext = () => {
    if (context) return context;
    if (disposed) throw Object.assign(new Error('The DAW engine was closed'), { code: 'DAW_ENGINE_CLOSED' });
    if (!AudioContextCtor) throw new Error('This browser has no Web Audio support');
    context = new AudioContextCtor({ sampleRate: 48000 });
    const trim = context.createGain();
    const strip = createStrip(context);
    const limiter = context.createDynamicsCompressor();
    const gain = context.createGain();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    trim.connect(strip.input);
    // Level before the limiter, as the bounce runs it, so the limiter catches a master raised above 0 dB.
    strip.output.connect(gain);
    gain.connect(limiter);
    limiter.connect(analyser);
    analyser.connect(context.destination);
    master = { trim, strip, limiter, gain, analyser, scratch: new Float32Array(analyser.fftSize) };
    if (session) syncMix();
    return context;
  };

  const clearAllAutomation = (cancelFrom = 0) => {
    if (master) {
      clearStripAutomation(master.strip, cancelFrom);
      master.gain.gain.cancelScheduledValues?.(cancelFrom);
    }
    for (const strip of groups.values()) clearStripAutomation(strip, cancelFrom);
    for (const strip of strips.values()) clearStripAutomation(strip, cancelFrom);
  };

  const scheduleStripAutomation = (
    strip, owner, open, from, at, until,
    { includeGain = true, includePan = true, includeMute = true, gainParam = strip.input.gain, cancelFrom = at } = {},
  ) => {
    const immediate = cancelFrom !== null && cancelFrom <= context.currentTime;
    if (includeGain) {
      if (hasActiveAutomation(owner, 'gainDb')) {
        scheduleParamCurve(gainParam, owner.automation.gainDb, from, at, until, dbToGain, owner.gainDb ?? 0, { cancelFrom, exponential: true });
      } else if (cancelFrom !== null) {
        gainParam.cancelScheduledValues?.(cancelFrom);
        if (immediate) gainParam.value = dbToGain(owner.gainDb ?? 0);
      }
    }
    if (includePan) {
      if (hasActiveAutomation(owner, 'pan')) {
        const panCurve = { enabled: true, points: expandPanPoints(owner.automation.pan.points) };
        scheduleParamCurve(strip.left.gain, panCurve, from, at, until, (pan) => 1 - Math.max(0, pan), owner.pan ?? 0, { cancelFrom });
        scheduleParamCurve(strip.right.gain, panCurve, from, at, until, (pan) => 1 + Math.min(0, pan), owner.pan ?? 0, { cancelFrom });
      } else if (cancelFrom !== null) {
        strip.left.gain.cancelScheduledValues?.(cancelFrom);
        strip.right.gain.cancelScheduledValues?.(cancelFrom);
        if (immediate) {
          const pan = owner.pan ?? 0;
          strip.left.gain.value = 1 - Math.max(0, pan);
          strip.right.gain.value = 1 + Math.min(0, pan);
        }
      }
    }
    if (includeMute) {
      if (open && hasActiveAutomation(owner, 'muted')) {
        scheduleParamCurve(strip.gate.gain, owner.automation.muted, from, at, until, (m) => (m === 1 ? 0 : 1), owner.muted ? 1 : 0, { cancelFrom });
      } else if (cancelFrom !== null) {
        strip.gate.gain.cancelScheduledValues?.(cancelFrom);
        if (immediate) strip.gate.gain.value = open ? 1 : 0;
      }
    }
  };

  const audibleLanes = () => audibleLaneIds(session, (id) => live.get(id)?.trackNames ?? []);

  const scheduleAutomation = (from, at, until, cancelFrom = at) => {
    if (!context || !session || !master) return;
    scheduleStripAutomation(master.strip, session.master, true, from, at, until, {
      includeGain: true, includePan: true, includeMute: false, gainParam: master.gain.gain, cancelFrom,
    });
    for (const group of session.groups) {
      const strip = groups.get(group.id);
      if (!strip) continue;
      const groupOpen = hasActiveAutomation(group, 'muted')
        ? !group.automation.muted.points.every((point) => point.value === 1)
        : !group.muted;
      scheduleStripAutomation(strip, group, groupOpen, from, at, until, { cancelFrom });
    }
    const audible = audibleLanes();
    for (const lane of session.lanes) {
      const strip = strips.get(lane.id);
      if (!strip) continue;
      scheduleStripAutomation(strip, lane, audible.has(lane.id), from, at, until, { cancelFrom });
    }
  };

  const releaseStrip = (strip) => {
    route(strip, null);
    pruneDawSends(strip, new Map(), returns);
  };

  const syncReturns = (reset = false) => {
    if (!feedbackProbe && returnOrder.some(({ effect }) => effect.kind === 'delay' && effect.feedback > 0)) {
      const host = context;
      // Run off the live clock. A browser without offline rendering can still play the native delay.
      feedbackProbe = measureDawDelayFeedback(host.sampleRate).then((frames) => {
        if (context !== host || feedbackLatency === frames) return;
        feedbackLatency = frames;
        syncMix();
      });
    }

    const ids = new Set(returnOrder.map(({ id }) => id));
    for (const [id, { strip, effect }] of returns) {
      if (ids.has(id)) continue;
      releaseStrip(strip);
      for (const node of effect.nodes) node.disconnect();
      returns.delete(id);
    }
    const { dry, wet } = dawReturnMonitor(returnOrder);
    const owners = [];
    for (const bus of returnOrder) {
      const stamp = JSON.stringify([bus.effect, bus.effect.beats ? session.bpm : null, bus.effect.feedback ? feedbackLatency : 0]);
      const existing = returns.get(bus.id);
      const strip = existing?.strip ?? createStrip(context);
      if (reset || existing?.stamp !== stamp) {
        for (const node of existing?.effect.nodes ?? []) node.disconnect();
        const effect = createDawReturnEffect(context, bus.effect, session.bpm, strip.input, feedbackLatency);
        returns.set(bus.id, { strip, effect, stamp });
      }
      applyStrip(strip, bus, !bus.muted);
      route(strip, wet.has(bus.id) ? master.trim : null);
      owners.push([strip, bus]);
    }
    return { dry, owners };
  };

  const syncMix = (resetReturns = false) => {
    if (!context || !session) return;
    const { master: mix } = session;
    applyStrip(master.strip, { eq: mix.eq }, true);
    master.gain.gain.value = dbToGain(mix.gainDb);
    master.trim.gain.value = masterTrim;
    // A brick-wall stand-in for the bounce's true-peak limiter (-2 dBFS ceiling).
    const { limiter } = master;
    limiter.threshold.value = mix.limiterTruePeak ? -2 : 0;
    limiter.ratio.value = mix.limiterTruePeak ? 20 : 1;
    limiter.knee.value = 0;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;

    const { dry, owners } = syncReturns(resetReturns);
    for (const [id, strip] of groups) {
      if (session.groups.some((group) => group.id === id)) continue;
      releaseStrip(strip);
      groups.delete(id);
    }
    for (const group of session.groups) {
      if (!groups.has(group.id)) groups.set(group.id, createStrip(context));
      const strip = groups.get(group.id);
      const groupOpen = hasActiveAutomation(group, 'muted')
        ? !group.automation.muted.points.every((point) => point.value === 1)
        : !group.muted;
      applyStrip(strip, group, groupOpen);
      route(strip, dry ? master.trim : null);
      owners.push([strip, group]);
    }
    for (const [id, strip] of strips) {
      if (session.lanes.some((lane) => lane.id === id)) continue;
      releaseStrip(strip);
      strips.delete(id);
      dropLive(id);
    }
    const audible = audibleLanes();
    for (const lane of session.lanes) {
      if (!strips.has(lane.id)) strips.set(lane.id, createStrip(context));
      const strip = strips.get(lane.id);
      applyStrip(strip, lane, audible.has(lane.id));
      route(strip, groups.get(lane.groupId)?.input ?? (dry ? master.trim : null));
      owners.push([strip, lane]);
      applySynthMix(lane);
    }
    // Disconnect stale edges first, so replacing A → B with B → A never briefly feeds back.
    const sendPlans = owners.map(([strip, owner]) => [strip, new Map(sendEntries(owner))]);
    for (const [strip, sends] of sendPlans) pruneDawSends(strip, sends, returns);
    for (const [strip, sends] of sendPlans) connectDawSends(context, strip, sends, returns);
    if (state === 'playing' && currentPass) {
      const now = context.currentTime;
      const from = position();
      if (now < currentPass.at && anchors.length > 1) {
        // A loop wrap is already queued. Rebuild the remaining automation on both sides of it.
        scheduleAutomation(from, now, currentPass.until);
        scheduleAutomation(currentPass.from, currentPass.at, currentPass.until, null);
      } else if (from < currentPass.until) {
        scheduleAutomation(from, now, currentPass.until);
      }
    }
  };

  /** Push a Synth lane's per-track faders, mutes, solos and intensity into its live worklet. */
  const applySynthMix = (lane) => {
    const entry = lane.kind === 'synth' ? live.get(lane.id) : null;
    if (!entry?.ready) return;
    const mix = synthTrackMixOf(lane);
    const names = entry.trackNames ?? [];
    entry.session.setIntensity?.(mix.intensity);
    for (const name of names) {
      const level = Object.hasOwn(mix.levels, name) ? mix.levels[name] : 1;
      entry.session.setTrackLevel?.(name, level);
    }
    entry.session.setSilent?.(synthTrackSilentNames(lane, names));
  };

  /** The live Synth session a lane plays through, once its score is loaded. */
  const liveFor = (lane) => {
    const entry = lane.kind === 'synth' ? live.get(lane.id) : null;
    return entry?.ready ? entry : null;
  };

  function dropLive(laneId) {
    const entry = live.get(laneId);
    if (!entry) return false;
    live.delete(laneId);
    entry.session.stop();
    return entry.ready;
  }

  const stopVoices = () => {
    currentPass = null;
    clearAllAutomation(0);
    for (const entry of live.values()) entry.session.clearCues();
    for (const voice of voices) {
      voice.source.onended = null;
      try { voice.source.stop(); } catch { /* a source that never started or already stopped */ }
      voice.source.disconnect();
      voice.envelope.disconnect();
    }
    voices = [];
  };

  const clearTimers = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  const totalSeconds = () => arrangementSeconds(session, Object.fromEntries(session.lanes
    .filter((lane) => liveFor(lane))
    .map((lane) => [lane.id, liveFor(lane).seconds])));

  /** Start every clip that sounds between timeline seconds `from` and `until`, with `from` landing at `at`. */
  const schedule = (from, at, until) => {
    for (const lane of session.lanes) {
      const strip = strips.get(lane.id);
      if (!strip) continue;
      const synth = liveFor(lane);
      if (synth) {
        // One pass from bar 1, as the timeline draws it and the bounce places it.
        const end = Math.min(synth.seconds, until);
        if (from < end) synth.session.cue(from, at, at + (end - from));
        continue;
      }
      for (const clip of lane.clips) {
        const buffer = bufferFor(clip, buffers);
        if (!buffer) continue;
        const clipEnd = Math.min(clip.startSec + clipPlaySeconds(clip), until);
        if (clipEnd <= from || clip.startSec >= until) continue;
        const elapsed = Math.max(0, from - clip.startSec);
        const passLength = clip.outSec - clip.inSec;
        const offset = clip.inSec + (clip.loop ? (elapsed * clip.playbackRate) % passLength : elapsed * clip.playbackRate);
        if (offset >= buffer.duration) continue;
        const when = at + Math.max(0, clip.startSec - from);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = clip.playbackRate;
        if (clip.loop) {
          source.loop = true;
          source.loopStart = clip.inSec;
          source.loopEnd = clip.outSec;
        }
        const envelope = context.createGain();
        const points = clipEnvelope(clip, elapsed);
        envelope.gain.setValueAtTime(points[0][1], when);
        for (const [time, value] of points.slice(1)) envelope.gain.linearRampToValueAtTime(value, when + time);
        source.connect(envelope);
        envelope.connect(strip.input);
        source.start(when, offset);
        source.stop(at + (clipEnd - from));
        const voice = { source, envelope };
        source.onended = () => {
          voices = voices.filter((other) => other !== voice);
          source.disconnect();
          envelope.disconnect();
        };
        voices.push(voice);
      }
    }
  };

  const loopRange = () => {
    const range = auditionLoop ?? session?.loopRange;
    return range && range.endSec > range.startSec ? range : null;
  };

  const finish = () => {
    clearTimers();
    stopVoices();
    held = 0;
    anchors = [];
    releaseOutput?.();
    releaseOutput = null;
    setState('stopped');
  };

  /** Play one pass from `from`, landing at audio time `at`, and arrange what follows it. */
  const playPass = (from, at, { continueLinearly = false, appendAutomation = false } = {}) => {
    if (auditionLoop && (from < auditionLoop.startSec || from >= auditionLoop.endSec)) from = auditionLoop.startSec;
    const range = continueLinearly ? null : loopRange();
    const looping = range && from >= range.startSec && from < range.endSec;
    const until = looping ? range.endSec : totalSeconds();
    if (from >= until) {
      finish();
      return;
    }
    schedule(from, at, until);
    const passEnd = at + (until - from);
    currentPass = { from, at, until, passEnd };
    // Canceling at the wrap would also remove the preceding pass's ramp endpoint.
    scheduleAutomation(from, at, until, appendAutomation ? null : at);
    anchors = [...anchors.slice(-1), { position: from, time: at }];
    const wake = Math.max(0, (passEnd - (looping ? LOOP_LOOKAHEAD_SEC : 0) - context.currentTime) * 1000);
    timer = setTimer(() => {
      timer = null;
      if (state !== 'playing') return;
      if (looping) {
        loopCount += 1;
        playPass(range.startSec, passEnd, { appendAutomation: true });
      } else {
        finish();
      }
    }, wake);
  };

  const position = () => {
    if (state !== 'playing' || !context) return held;
    const now = context.currentTime;
    const anchor = anchors.findLast((candidate) => candidate.time <= now) ?? anchors[0];
    // During the start lead the clock has not reached the anchor yet: hold at its position.
    return anchor ? anchor.position + Math.max(0, now - anchor.time) : held;
  };

  const rescheduleFrom = (from, at, continueLinearly = false) => {
    clearTimers();
    stopVoices();
    if (returnOrder.length) syncMix(true);
    anchors = [];
    setState('playing');
    playPass(from, at, { continueLinearly });
  };

  const playFrom = async (from) => {
    const request = ++playRequest;
    const host = ensureContext();
    syncMix();
    releaseOutput ??= acquireAudioSession('playback');
    await resumeAudioContext(host);
    if (feedbackProbe) await feedbackProbe;
    if (context === host && request === playRequest) rescheduleFrom(from, host.currentTime + START_LEAD_SEC);
  };

  const halt = (next) => {
    playRequest += 1;
    held = position();
    clearTimers();
    stopVoices();
    if (returnOrder.length) syncMix(true);
    anchors = [];
    releaseOutput?.();
    releaseOutput = null;
    setState(next);
  };

  return {
    setSession(next) {
      const ordered = orderDawReturns(next);
      if (!ordered) throw new Error('Invalid DAW return routing');
      const previousKey = key;
      returnOrder = ordered;
      session = next;
      key = scheduleKey(next);
      syncMix();
      if (state === 'playing' && key !== previousKey) void playFrom(position());
    },
    setAuditionLoop(range) {
      const next = range?.endSec > range?.startSec ? range : null;
      if (next?.startSec === auditionLoop?.startSec && next?.endSec === auditionLoop?.endSec) return;
      const from = position();
      auditionLoop = next;
      if (state === 'playing') {
        if (anchors.length > 1 && anchors.at(-1).time > context.currentTime) loopCount -= 1;
        rescheduleFrom(from, context.currentTime, next === null);
      } else if (next && (from < next.startSec || from >= next.endSec)) {
        held = next.startSec;
      }
    },
    setBuffer(bufferKey, buffer) {
      if (buffer) buffers.set(bufferKey, buffer);
      else buffers.delete(bufferKey);
      if (state === 'playing') void playFrom(position());
    },
    /**
     * Play a Synth lane live from its validated score (`validateSynthScore`), or
     * pass null to silence it. A new score for a playing lane swaps
     * in at its place in the bar; only a change of length re-cues the transport.
     * Resolves true once the score is loaded.
     */
    async setLiveSynth(laneId, validated) {
      if (!validated) {
        if (dropLive(laneId)) {
          syncMix();
          if (state === 'playing') void playFrom(position());
        }
        return false;
      }
      if (!createSynth) return false;
      ensureContext();
      syncMix();
      const strip = strips.get(laneId);
      if (!strip) return false;
      let entry = live.get(laneId);
      if (!entry) {
        entry = { session: createSynth({ context, destination: strip.input }), seconds: 0, ready: false };
        live.set(laneId, entry);
      }
      const before = entry.ready ? entry.seconds : null;
      await entry.session.prepare(validated);
      if (live.get(laneId) !== entry || disposed) return false;
      entry.seconds = validated.engineScore.seconds;
      entry.trackNames = (validated.engineScore.tracks ?? []).map((track) => track.name);
      entry.ready = true;
      syncMix();
      if (state === 'playing' && before !== entry.seconds) void playFrom(position());
      return true;
    },
    liveSynth: (laneId) => (live.get(laneId)?.ready ? live.get(laneId).session : null),
    synthTrackPeak: (laneId, trackIndex) => {
      const entry = live.get(laneId);
      if (!entry?.ready) return 0;
      const peaks = entry.session.trackPeaks?.();
      return typeof peaks?.[trackIndex] === 'number' ? peaks[trackIndex] : 0;
    },
    hasBuffer: (bufferKey) => buffers.has(bufferKey),
    bufferSeconds: (bufferKey) => buffers.get(bufferKey)?.duration ?? null,
    decode: async (bytes) => {
      const buffer = await ensureContext().decodeAudioData(bytes);
      if (disposed) throw Object.assign(new Error('The DAW engine was closed'), { code: 'DAW_ENGINE_CLOSED' });
      return buffer;
    },
    seconds: () => (session ? totalSeconds() : 0),
    start: () => {
      loopCount = 0;
      return playFrom(0);
    },
    resume: () => playFrom(held),
    pause: () => halt('paused'),
    stop: () => {
      halt('stopped');
      held = 0;
      loopCount = 0;
    },
    seek(seconds) {
      const target = Math.max(0, seconds);
      if (state === 'playing') void playFrom(target);
      else held = target;
    },
    position,
    loops: () => loopCount - (anchors.length > 1 && context && anchors.at(-1).time > context.currentTime ? 1 : 0),
    analyser: () => master?.analyser ?? null,
    /**
     * The master output as a MediaStream (for recording a visualizer with its sound),
     * tapped after the master analyser so it carries exactly what the speakers play.
     * Returns `{ stream, release }`, or null where the browser cannot capture audio.
     */
    captureStream() {
      const ctx = ensureContext();
      if (typeof ctx.createMediaStreamDestination !== 'function') return null;
      const tap = ctx.createMediaStreamDestination();
      master.analyser.connect(tap);
      return {
        stream: tap.stream,
        release: () => { try { master?.analyser.disconnect(tap); } catch { /* already gone */ } },
      };
    },
    setTrackLevel(_name, level) {
      masterTrim = Math.min(1, Math.max(0, level));
      if (master) master.trim.gain.value = masterTrim;
    },
    trackPeaks: () => [master ? peakOf(master.analyser, master.scratch) : 0],
    lanePeak: (laneId) => {
      const strip = strips.get(laneId);
      return strip ? peakOf(strip.meter, strip.scratch) : 0;
    },
    isPlaying: () => state === 'playing',
    dispose() {
      disposed = true;
      clearTimers();
      stopVoices();
      for (const id of [...live.keys()]) dropLive(id);
      releaseOutput?.();
      releaseOutput = null;
      const closing = context;
      context = null;
      master = null;
      strips.clear();
      groups.clear();
      returns.clear();
      buffers.clear();
      state = 'stopped';
      return closing?.close?.();
    },
  };
}
