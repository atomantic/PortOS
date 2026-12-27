/** Pack downmixed 48 kHz input into MRT3's 40 ms frames. */
// AudioWorklet requires a processor subclass.
class MrtInput extends globalThis.AudioWorkletProcessor {
  frame = new Int16Array(1920);
  offset = 0;

  process([channels]) {
    if (!channels?.length) return true;
    for (let i = 0; i < channels[0].length; i++) {
      const sample = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
      this.frame[this.offset++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame);
        this.offset = 0;
      }
    }
    return true;
  }
}
globalThis.registerProcessor('mrt-input', MrtInput);
