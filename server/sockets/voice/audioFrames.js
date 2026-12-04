// Shared audio payload caps, binary frame decoders, and VAD option mapping for
// the voice socket protocols.

import { SOCKET_MEDIA_MAX_BYTES } from '../../lib/socketPayloadLimits.js';

// Payload size caps. Voice audio is typically 16 kHz mono PCM/WebM (~32 KB/s),
// so 8 MB leaves headroom for ~4 min of audio even in WAV.
export const MAX_AUDIO_BYTES = SOCKET_MEDIA_MAX_BYTES;
// Encoded data-URL string length, including the prefix; not decoded image bytes.
export const MAX_SCREENSHOT_BYTES = SOCKET_MEDIA_MAX_BYTES;
// One PCM frame from the call host. The page ships ~20 ms of 16 kHz mono Int16
// (640 bytes); 64 KB is two seconds of headroom for a delayed flush and rejects
// a runaway client without ever clipping a normal burst.
export const MAX_CALL_FRAME_BYTES = 64 * 1024;

// Persisted voice.vad thresholds -> endpointer options. Absent keys are omitted
// (not undefined) because createCallEndpointer spreads options over its defaults.
export const vadEndpointerOptions = (config) => {
  const { endOfSpeechMs, minUtteranceMs } = config?.vad || {};
  return {
    ...(Number.isFinite(endOfSpeechMs) && { silenceMs: endOfSpeechMs }),
    ...(Number.isFinite(minUtteranceMs) && { minUtteranceMs }),
  };
};

export const audioByteLength = (audio) => {
  if (Buffer.isBuffer(audio)) return audio.byteLength;
  if (audio instanceof ArrayBuffer) return audio.byteLength;
  if (ArrayBuffer.isView(audio)) return audio.byteLength;
  return 0;
};

// An incoming binary payload as a Buffer, copying a view's bytes so the buffer
// never aliases a larger backing store.
export const audioBuffer = (audio) => {
  if (Buffer.isBuffer(audio)) return audio;
  if (ArrayBuffer.isView(audio)) return Buffer.from(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength));
  return Buffer.from(audio);
};

// Reinterpret an incoming audio payload as Int16 samples WITHOUT aliasing a
// misaligned backing store. A websocket frame's payload is a subarray of the
// receiver's read buffer, so its byteOffset is routinely ODD — `ws` advances
// the offset by each frame's payload plus its 2–14 byte header — and
// `new Int16Array(buffer, byteOffset, …)` THROWS a RangeError on an odd
// offset rather than failing soft. The caller's catch would swallow that and
// the frame's audio would simply vanish from the endpointer, so copy the
// bytes on the misaligned path instead; a 640-byte copy per 20 ms frame is
// negligible next to STT. A trailing odd byte is truncated either way.
export const toInt16Samples = (audio) => {
  if (!Buffer.isBuffer(audio) && !ArrayBuffer.isView(audio)) {
    if (!(audio instanceof ArrayBuffer)) return new Int16Array(0);
    return new Int16Array(audio, 0, Math.floor(audio.byteLength / 2));
  }
  const samples = Math.floor(audio.byteLength / 2);
  if (audio.byteOffset % 2 === 0) return new Int16Array(audio.buffer, audio.byteOffset, samples);
  return new Int16Array(audio.buffer.slice(audio.byteOffset, audio.byteOffset + samples * 2));
};
