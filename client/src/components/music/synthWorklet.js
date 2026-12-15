/** Synth AudioWorklet entry point for playback, pause fades and clock reports. */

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
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'fade') {
        this.hold = true;
        this.request = msg.id;
        this.silence = Math.max(2048, Math.ceil(sampleRate * 0.05));
      } else if (msg.type === 'wake') {
        this.hold = false;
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
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!this.engine || !out || out.length < 2) return true;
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
    this.quanta += 1;
    if (this.quanta >= STATUS_QUANTA) {
      this.quanta = 0;
      const peaks = this.engine.trackPeaks.slice();
      this.engine.trackPeaks.fill(0);
      this.port.postMessage({ position: this.engine.position(), loops: this.engine.loops(), at: globalThis.currentTime, peaks });
    }
    return true;
  }
}
globalThis.registerProcessor('portos-song-synth', PortosSongSynthProcessor);
