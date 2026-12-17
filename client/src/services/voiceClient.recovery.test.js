import { FakeAudioContext, FakeAudioWorkletNode, FakeMediaRecorder, FakeSpeechRecognition, audioRecorderStub, recognition, socket } from './voiceClient.testFixtures.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';

let voiceClient;

const installMic = (track) => {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }),
      enumerateDevices: vi.fn().mockResolvedValue([]),
    },
  });
};

describe('voice capture failure recovery', () => {
  const previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

  beforeAll(async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    window.AudioContext = FakeAudioContext;
    window.SpeechRecognition = FakeSpeechRecognition;
    window.MediaRecorder = FakeMediaRecorder;
    voiceClient = await import('./voiceClient.js');
  });

  beforeEach(() => {
    audioRecorderStub.float32ToWav16k = null;
    socket.emit.mockClear();
    voiceClient.disposeCaptureOwner();
  });

  afterEach(() => {
    voiceClient.disposeCaptureOwner();
    voiceClient.stopWebSpeechCapture();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (previousMediaDevices) Object.defineProperty(navigator, 'mediaDevices', previousMediaDevices);
    else delete navigator.mediaDevices;
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('releases the mic and permits a retry when MediaRecorder.start() throws', async () => {
    const track = { stop: vi.fn() };
    installMic(track);
    const start = vi.spyOn(FakeMediaRecorder.prototype, 'start').mockImplementationOnce(() => {
      throw new DOMException('no', 'NotSupportedError');
    });

    await expect(voiceClient.startCapture()).rejects.toMatchObject({ name: 'NotSupportedError' });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(voiceClient.isCapturing()).toBe(false);

    start.mockRestore();
    await expect(voiceClient.startCapture()).resolves.toEqual({ mimeType: expect.any(String) });
    expect(voiceClient.isCapturing()).toBe(true);
  });

  it('stops without waiting when the recorder already went inactive', async () => {
    installMic({ stop: vi.fn() });
    await voiceClient.startCapture();
    FakeMediaRecorder.last.state = 'inactive';
    const stop = vi.spyOn(FakeMediaRecorder.prototype, 'stop');

    await expect(voiceClient.stopCapture({ submit: false })).resolves.toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(voiceClient.isCapturing()).toBe(false);
  });

  it('settles stopCapture when stop() throws or the stop event never fires', async () => {
    installMic({ stop: vi.fn() });
    await voiceClient.startCapture();
    vi.spyOn(FakeMediaRecorder.prototype, 'stop').mockImplementationOnce(() => {
      throw new DOMException('gone', 'InvalidStateError');
    });
    await expect(voiceClient.stopCapture({ submit: false })).resolves.toBeNull();

    await voiceClient.startCapture();
    vi.spyOn(FakeMediaRecorder.prototype, 'stop').mockImplementationOnce(() => {});
    vi.useFakeTimers();
    const settled = vi.fn();
    const pending = voiceClient.stopCapture({ submit: false }).then(settled);
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toHaveBeenCalledOnce();
  });

  it('settles a VAD turn whose submission rejects', async () => {
    installMic({ stop: vi.fn() });
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    audioRecorderStub.float32ToWav16k = vi.fn(async () => { throw new Error('encode failed'); });
    const onSubmit = vi.fn();
    await voiceClient.startContinuous({ onSubmit });
    const frame = FakeAudioWorkletNode.last.port.onmessage;
    now = 1700;
    frame({ data: new Float32Array(128) });
    for (let i = 0; i < 40; i++) {
      now += 25;
      frame({ data: new Float32Array(128).fill(0.5) });
    }
    now += 20;
    frame({ data: new Float32Array(128) });
    now += 800;
    frame({ data: new Float32Array(128) });

    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ submitted: false, peak: 0, discarded: true }));
  });

  it('tears down and reports when Web Speech start() throws at startup', () => {
    vi.spyOn(FakeSpeechRecognition.prototype, 'start').mockImplementation(() => {
      throw new DOMException('busy', 'InvalidStateError');
    });
    const onError = vi.fn();
    voiceClient.startWebSpeechCapture({ onError });

    expect(onError).toHaveBeenCalledWith('InvalidStateError');
    expect(voiceClient.isWebSpeechCapturing()).toBe(false);
  });

  it('tears down and reports when the Web Speech restart start() throws', () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    voiceClient.startWebSpeechCapture({ onError });
    vi.spyOn(FakeSpeechRecognition.prototype, 'start').mockImplementation(() => {
      throw new DOMException('busy', 'InvalidStateError');
    });
    recognition.onend();
    expect(() => vi.advanceTimersByTime(60)).not.toThrow();
    expect(onError).toHaveBeenCalledWith('InvalidStateError');
    expect(voiceClient.isWebSpeechCapturing()).toBe(false);
  });
});
