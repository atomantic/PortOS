/**
 * Synth AudioWorklet entry point for playback, pause fades and clock reports.
 *
 * Two modes. Free-running (the Code tab): the engine plays from where it is
 * told and the page pauses by fading and suspending its own context. Cued (a
 * DAW lane, set by the first `cue` or `clear`): the engine sounds only inside
 * the passes it is given, each `{ at, position, end }` in audio-clock seconds,
 * so it starts and stops on the same sample as the clips scheduled with
 * `AudioBufferSourceNode.start(when)` on that context.
 */

import { createSongSynthEngine } from '../../../../server/lib/songSynth/songSynthEngine.js';

const STATUS_QUANTA = 8;

// AudioWorklet requires a processor class.
class PortosSongSynthProcessor extends globalThis.AudioWorkletProcessor {
  constructor() {
    super();
    const { sampleRate } = globalThis;
    this.engine = null;
    this.quanta = 0;
    this.ramp = Math.ceil(sampleRate * 0.012);
    this.level = this.ramp;
    this.hold = false;
    // null while free-running; the pending passes once cued.
    this.passes = null;
    this.closed = false;
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'fade') {
        this.hold = true;
        this.request = msg.id;
        this.silence = Math.max(2048, Math.ceil(sampleRate * 0.05));
      } else if (msg.type === 'wake') {
        this.hold = false;
      } else if (msg.type === 'cue') {
        (this.passes ??= []).push({ at: msg.at, position: msg.position, end: msg.end, started: false });
      } else if (msg.type === 'clear') {
        this.passes = [];
      } else if (msg.type === 'close') {
        this.closed = true;
      } else if (msg.type === 'load') {
        if (this.engine) this.engine.setScore(msg.score);
        else this.engine = createSongSynthEngine(msg.score, sampleRate, { intensity: msg.intensity });
        this.engine.setLoop(...(msg.range || []));
        if (typeof msg.position === 'number') {
          this.hold = false;
          this.engine.seek(msg.position);
        }
        for (const [name, level] of msg.levels || []) this.engine.setTrackLevel(name, level);
      } else if (!this.engine) return;
      else if (msg.type === 'range') this.engine.setLoop(...(msg.range || []));
      else if (msg.type === 'seek') this.engine.seek(msg.seconds);
      else if (msg.type === 'intensity') this.engine.setIntensity(msg.value);
      else if (msg.type === 'remix') this.engine.setRemix(msg.name, msg.layer, msg.values);
      else if (msg.type === 'groupRemix') this.engine.setGroupRemix(msg.group, msg.values);
      else if (msg.type === 'level') this.engine.setTrackLevel(msg.name, msg.level);
    };
  }
  /** Render the parts of this quantum inside cued passes; the rest stays silent. */
  processPasses(out) {
    const size = out[0].length;
    const { sampleRate, currentTime } = globalThis;
    let frame = 0;
    while (frame < size && this.passes.length) {
      const pass = this.passes[0];
      const endFrame = Math.round((pass.end - currentTime) * sampleRate);
      if (endFrame <= frame) {
        this.passes.shift();
        continue;
      }
      const startFrame = Math.max(frame, Math.round((pass.at - currentTime) * sampleRate));
      if (startFrame >= size) break;
      if (!pass.started) {
        pass.started = true;
        // A cue that arrived after its start time joins where the pass has reached by now.
        this.engine.seek(pass.position + Math.max(0, currentTime + startFrame / sampleRate - pass.at));
      }
      const count = Math.min(size, endFrame) - startFrame;
      this.engine.process(out[0].subarray(startFrame), out[1].subarray(startFrame), count);
      frame = startFrame + count;
    }
  }
  process(_inputs, outputs) {
    if (this.closed) return false;
    const out = outputs[0];
    if (!this.engine || !out || out.length < 2) return true;
    if (this.passes) {
      this.processPasses(out);
      this.report();
      return true;
    }
    // Fade on the sample clock, then drain silent buffers before the host
    // suspends output. Silence must not advance notes, delay lines or loops.
    const size = out[0].length;
    const count = this.hold ? Math.min(this.level, size) : size;
    if (count) this.engine.process(out[0], out[1], count);
    if (this.hold || this.level < this.ramp) {
      for (let i = 0; i < count; ++i) {
        this.level = Math.min(this.ramp, this.level + (this.hold ? -1 : 1));
        const scale = this.level / this.ramp;
        out[0][i] *= scale;
        out[1][i] *= scale;
      }
    }
    if (this.hold) {
      // AudioWorklet supplies zeroed output for the unrendered frames.
      this.silence -= size - count;
      if (this.request && this.silence <= 0) {
        this.port.postMessage({ quiet: this.request, position: this.engine.position() });
        this.request = 0;
      }
      return true;
    }
    this.report();
    return true;
  }
  report() {
    this.quanta += 1;
    if (this.quanta < STATUS_QUANTA) return;
    this.quanta = 0;
    const peaks = this.engine.trackPeaks.slice();
    this.engine.trackPeaks.fill(0);
    this.port.postMessage({ position: this.engine.position(), loops: this.engine.loops(), at: globalThis.currentTime, peaks });
  }
}
globalThis.registerProcessor('portos-song-synth', PortosSongSynthProcessor);
