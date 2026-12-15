/** Audio, socket and capture fixtures for the voice client test suites. */

import { vi } from 'vitest';

const { socket, listeners, audio, FakeAudioContext } = vi.hoisted(() => {
  const listeners = new Map();
  const audio = {
    decodeCalls: 0,
    decodeImpl: () => Promise.resolve({}),
    sources: [],
  };
  const socket = {
    connected: false,
    on: vi.fn((event, handler) => {
      const handlers = listeners.get(event) || [];
      handlers.push(handler);
      listeners.set(event, handlers);
      return socket;
    }),
    off: vi.fn((event, handler) => {
      listeners.set(event, (listeners.get(event) || []).filter((fn) => fn !== handler));
      return socket;
    }),
    emit: vi.fn(),
  };
  class FakeAudioContext {
    constructor() {
      this.destination = {};
      this.state = 'running';
      this.sampleRate = 48_000;
      this.currentTime = 2;
      this.audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
    }

    resume() {
      return Promise.resolve();
    }

    decodeAudioData(bytes) {
      audio.decodeCalls++;
      return audio.decodeImpl(bytes);
    }

    createBufferSource() {
      const source = {
        buffer: null,
        connect: vi.fn(),
        onended: null,
        start: vi.fn(),
        stop: vi.fn(),
      };
      audio.sources.push(source);
      return source;
    }

    createMediaStreamSource() {
      return { connect: vi.fn((target) => target), disconnect: vi.fn() };
    }

    createGain() {
      return { gain: { value: 1 }, connect: vi.fn((target) => target) };
    }

    close() {
      this.state = 'closed';
      return Promise.resolve();
    }
  }
  return { socket, listeners, audio, FakeAudioContext };
});

const audioRecorderStub = vi.hoisted(() => ({ blobToWav16k: null, float32ToWav16k: null }));

vi.mock('../lib/audioRecorder.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    float32ToWav16k: (...args) => audioRecorderStub.float32ToWav16k
      ? audioRecorderStub.float32ToWav16k(...args)
      : actual.float32ToWav16k(...args),
    blobToWav16k: (...args) => audioRecorderStub.blobToWav16k
      ? audioRecorderStub.blobToWav16k(...args)
      : actual.blobToWav16k(...args),
  };
});

vi.mock('./socket', () => ({ default: socket }));

let recognition;

class FakeSpeechRecognition {
  constructor() {
    recognition = this;
    this.startCalls = 0;
    this.stopCalls = 0;
  }
  start() { this.startCalls += 1; }
  stop() { this.stopCalls += 1; }
  abort() { this.stop(); }
}

class FakeAudioWorkletNode {
  constructor() {
    this.port = { onmessage: null };
    this.disconnect = vi.fn();
    FakeAudioWorkletNode.last = this;
  }

  connect(target) { return target; }
}

class FakeMediaRecorder {
  static isTypeSupported() { return true; }

  constructor(stream, { mimeType }) {
    this.stream = stream;
    this.mimeType = mimeType;
    this.handlers = new Map();
    this.state = 'inactive';
    FakeMediaRecorder.last = this;
  }

  addEventListener(event, handler) {
    const handlers = this.handlers.get(event) || [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  dispatch(event, payload) {
    for (const handler of this.handlers.get(event) || []) handler(payload);
  }

  start() { this.state = 'recording'; }

  stop() {
    this.state = 'inactive';
    this.dispatch('dataavailable', { data: { size: 1_000 } });
    this.dispatch('stop');
  }
}

const recognizeFinal = (text) => recognition.onresult({
  resultIndex: 0,
  results: [Object.assign([{ transcript: text }], { isFinal: true })],
});

const trigger = (event, payload) => {
  for (const handler of listeners.get(event) || []) handler(payload);
};

// Turn records are module state, so every test names its turns afresh.
let turnSeq = 0;

const nextTurnId = () => `turn-${++turnSeq}`;

const startServerTurn = (turnId = nextTurnId()) => {
  trigger('voice:transcript', { turnId, text: 'example request' });
  return turnId;
};

// A frame with no turnId is what an older server sends.
const emitTtsAudio = (sentence, turnId) => trigger('voice:tts:audio', {
  sentence,
  wav: new ArrayBuffer(8),
  ...(turnId && { turnId }),
});

export {
  FakeAudioContext,
  FakeAudioWorkletNode,
  FakeMediaRecorder,
  FakeSpeechRecognition,
  audio,
  audioRecorderStub,
  emitTtsAudio,
  listeners,
  nextTurnId,
  recognition,
  recognizeFinal,
  socket,
  startServerTurn,
  trigger,
};
