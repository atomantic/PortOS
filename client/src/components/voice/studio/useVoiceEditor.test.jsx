import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { NEUTRAL_VOICE } from '../../../../../server/lib/voice/sampleControls.js';
import useVoiceEditor from './useVoiceEditor';
import useVoicePlayback from './useVoicePlayback';
import * as apiVoice from '../../../services/apiVoice';
import * as sampleAudio from './sampleAudio';

vi.mock('../../../services/apiVoice', () => ({
  addSampleOutput: vi.fn(),
  createSampleVoice: vi.fn(),
  deleteSampleOutput: vi.fn(),
  deleteVoiceProfile: vi.fn(),
  renameSampleOutput: vi.fn(),
  renameStudioVoice: vi.fn(),
  renderStudioBase: vi.fn(),
}));

vi.mock('./sampleAudio', () => ({
  decodeSample: vi.fn(),
  loadSample: vi.fn(),
  sampleUrl: (id, name) => `/data/voice-profiles/${id}/${name}`,
  sampleWav: () => new Uint8Array([1, 2, 3, 4]).buffer,
}));

vi.mock('./useVoiceRender', () => ({
  default: (samples) => ({
    current: samples ? { samples } : null,
    previous: samples || undefined,
    pending: false,
    retry: vi.fn(),
  }),
}));

const wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleProfile = {
  id: 'sample-1',
  label: 'Sample One',
  engine: 'sample',
  sample: {
    outputs: [{ id: 'out-1', label: 'Take 1', start: 0, end: 4, settings: { pitch: 0 } }],
  },
};

describe('useVoiceEditor async lifetime, naming and session isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hydrates partial legacy output settings with neutral modulation defaults and renames saved voices and outputs', async () => {
    sampleAudio.loadSample.mockResolvedValue({
      samples: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      baseWav: new ArrayBuffer(16),
    });
    const renamedVoice = { ...sampleProfile, label: 'Adam' };
    const renamedOutputVoice = {
      ...renamedVoice,
      sample: { outputs: [{ ...sampleProfile.sample.outputs[0], label: 'Natural take' }] },
    };
    apiVoice.renameStudioVoice.mockResolvedValue({ profile: renamedVoice });
    apiVoice.renameSampleOutput.mockResolvedValue({ profile: renamedOutputVoice });
    const onChanged = vi.fn();

    const { result, rerender } = renderHook(
      (props) => useVoiceEditor(props),
      {
        wrapper,
        initialProps: {
          profile: sampleProfile,
          reference: sampleProfile,
          recipe: null,
          generator: null,
          sessionKey: 'sample:sample-1:sample-1::0',
          onCreated: vi.fn(),
          onChanged,
          onDeleted: vi.fn(),
        },
      },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.settings).toEqual(NEUTRAL_VOICE);

    // Blank rename restores the saved profile name without calling the server
    act(() => {
      result.current.take.setName('   ');
    });
    await act(async () => {
      await result.current.renameVoice('   ');
    });
    expect(apiVoice.renameStudioVoice).not.toHaveBeenCalled();
    expect(result.current.take.name).toBe('Sample One');

    // Valid rename updates the profile and syncs take.name when parent prop updates
    await act(async () => {
      await result.current.renameVoice('  Adam  ');
    });
    expect(apiVoice.renameStudioVoice).toHaveBeenCalledWith('sample-1', 'Adam', { silent: true });
    expect(onChanged).toHaveBeenCalledWith(renamedVoice);

    rerender({
      profile: renamedVoice,
      reference: renamedVoice,
      recipe: null,
      generator: null,
      sessionKey: 'sample:sample-1:sample-1::0',
      onCreated: vi.fn(),
      onChanged,
      onDeleted: vi.fn(),
    });
    expect(result.current.take.name).toBe('Adam');

    // Rename saved output clip
    await act(async () => {
      await result.current.renameOutput('out-1', '  Natural take  ');
    });
    expect(apiVoice.renameSampleOutput).toHaveBeenCalledWith('sample-1', 'out-1', 'Natural take', { silent: true });
    expect(onChanged).toHaveBeenLastCalledWith(renamedOutputVoice);
  });

  it('ignores a delayed file decode after sessionKey changes and does not block the new session', async () => {
    const firstDecode = deferred();
    const secondDecode = deferred();
    sampleAudio.decodeSample
      .mockReturnValueOnce(firstDecode.promise)
      .mockReturnValueOnce(secondDecode.promise);

    const { result, rerender } = renderHook(
      (props) => useVoiceEditor(props),
      {
        wrapper,
        initialProps: {
          profile: null,
          reference: null,
          recipe: null,
          generator: null,
          sessionKey: 'sample:::0',
          onCreated: vi.fn(),
          onChanged: vi.fn(),
          onDeleted: vi.fn(),
        },
      },
    );

    const fileA = new File(['a'], 'session-a.wav', { type: 'audio/wav' });
    let importPromise;
    act(() => {
      importPromise = result.current.take.importTake(fileA);
    });
    expect(result.current.take.busy).toBe('Decoding recording…');

    // Discard / navigate to a new session while decode is still pending
    rerender({
      profile: null,
      reference: null,
      recipe: null,
      generator: null,
      sessionKey: 'sample:::1',
      onCreated: vi.fn(),
      onChanged: vi.fn(),
      onDeleted: vi.fn(),
    });
    expect(result.current.take.busy).toBe('');

    // Late decode from session 0 settles — must NOT populate session 1
    await act(async () => {
      firstDecode.resolve({ samples: new Float32Array([0.1, 0.2]), baseWav: new ArrayBuffer(8) });
      await importPromise;
    });
    expect(result.current.take.samples).toBeUndefined();
    expect(result.current.take.name).toBe('');

    // New session must not be blocked by the stale import lock
    const fileB = new File(['b'], 'session-b.wav', { type: 'audio/wav' });
    let importPromiseB;
    act(() => {
      importPromiseB = result.current.take.importTake(fileB);
    });
    await act(async () => {
      secondDecode.resolve({ samples: new Float32Array([0.5, 0.6]), baseWav: new ArrayBuffer(8) });
      await importPromiseB;
    });
    expect(result.current.take.name).toBe('session-b');
    expect(result.current.take.samples).toEqual(new Float32Array([0.5, 0.6]));
  });

  it('aborts and ignores a delayed renderStudioBase after sessionKey changes', async () => {
    const renderReq = deferred();
    let capturedSignal;
    apiVoice.renderStudioBase.mockImplementation((_recipe, opts) => {
      capturedSignal = opts?.signal;
      return renderReq.promise;
    });

    const { result, rerender } = renderHook(
      (props) => useVoiceEditor(props),
      {
        wrapper,
        initialProps: {
          profile: null,
          reference: null,
          recipe: null,
          generator: null,
          sessionKey: 'sample:::0',
          onCreated: vi.fn(),
          onChanged: vi.fn(),
          onDeleted: vi.fn(),
        },
      },
    );

    let importPromise;
    act(() => {
      importPromise = result.current.take.importTake(null, { engine: 'piper', voice: 'amy', text: 'Hello' });
    });
    expect(capturedSignal?.aborted).toBe(false);

    rerender({
      profile: null,
      reference: null,
      recipe: null,
      generator: null,
      sessionKey: 'inactive:voice-2:0',
      onCreated: vi.fn(),
      onChanged: vi.fn(),
      onDeleted: vi.fn(),
    });
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      renderReq.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
      await importPromise;
    });
    expect(sampleAudio.decodeSample).not.toHaveBeenCalled();
    expect(result.current.take.samples).toBeUndefined();
  });

  it('cancels an active renderStudioBase via cancelImport without error and allows immediate resubmission', async () => {
    const firstReq = deferred();
    const secondReq = deferred();
    const signals = [];
    apiVoice.renderStudioBase
      .mockImplementationOnce((_recipe, opts) => {
        signals.push(opts?.signal);
        return firstReq.promise;
      })
      .mockImplementationOnce((_recipe, opts) => {
        signals.push(opts?.signal);
        return secondReq.promise;
      });
    sampleAudio.decodeSample.mockResolvedValue({
      samples: new Float32Array([0.2, 0.3]),
      baseWav: new ArrayBuffer(8),
    });

    const { result } = renderHook(
      (props) => useVoiceEditor(props),
      {
        wrapper,
        initialProps: {
          profile: null,
          reference: null,
          recipe: null,
          generator: null,
          sessionKey: 'sample:::0',
          onCreated: vi.fn(),
          onChanged: vi.fn(),
          onDeleted: vi.fn(),
        },
      },
    );

    let firstImport;
    act(() => {
      firstImport = result.current.take.importTake(null, { engine: 'zonos-small', instructions: 'Warm alto', seed: 42, text: 'Hello' });
    });
    expect(result.current.take.busy).toBe('Generating base voice…');
    expect(signals[0]?.aborted).toBe(false);

    act(() => {
      result.current.take.cancelImport();
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(result.current.take.busy).toBe('');
    expect(result.current.take.error).toBe('');

    // Immediate resubmission succeeds while the aborted promise settles with AbortError
    let secondImport;
    act(() => {
      secondImport = result.current.take.importTake(null, { engine: 'zonos-small', instructions: 'Warm alto', seed: 43, text: 'Hello again' });
    });
    expect(result.current.take.busy).toBe('Generating base voice…');
    expect(signals[1]?.aborted).toBe(false);

    await act(async () => {
      firstReq.reject(new DOMException('Aborted', 'AbortError'));
      await firstImport;
    });
    expect(result.current.take.error).toBe('');
    expect(result.current.take.busy).toBe('Generating base voice…');

    await act(async () => {
      secondReq.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
      await secondImport;
    });
    expect(result.current.take.busy).toBe('');
    expect(result.current.take.name).toBe('Zonos voice');
    expect(result.current.take.samples).toEqual(new Float32Array([0.2, 0.3]));
  });

  it('fences a cancelled pending decodeSample in the same session so a newer import is not overwritten', async () => {
    const firstDecode = deferred();
    const secondDecode = deferred();
    sampleAudio.decodeSample
      .mockReturnValueOnce(firstDecode.promise)
      .mockReturnValueOnce(secondDecode.promise);

    const { result } = renderHook(
      (props) => useVoiceEditor(props),
      {
        wrapper,
        initialProps: {
          profile: null,
          reference: null,
          recipe: null,
          generator: null,
          sessionKey: 'sample:::0',
          onCreated: vi.fn(),
          onChanged: vi.fn(),
          onDeleted: vi.fn(),
        },
      },
    );

    const firstFile = new File(['a'], 'first.wav', { type: 'audio/wav' });
    let firstImport;
    act(() => {
      firstImport = result.current.take.importTake(firstFile);
    });
    expect(result.current.take.busy).toBe('Decoding recording…');

    act(() => {
      result.current.take.cancelImport();
    });
    expect(result.current.take.busy).toBe('');
    expect(result.current.take.error).toBe('');

    const newerFile = new File(['b'], 'newer.wav', { type: 'audio/wav' });
    let secondImport;
    act(() => {
      secondImport = result.current.take.importTake(newerFile);
    });
    expect(result.current.take.busy).toBe('Decoding recording…');

    await act(async () => {
      secondDecode.resolve({ samples: new Float32Array([0.5, 0.6]), baseWav: new ArrayBuffer(8) });
      await secondImport;
    });
    expect(result.current.take.busy).toBe('');
    expect(result.current.take.name).toBe('newer');
    expect(result.current.take.samples).toEqual(new Float32Array([0.5, 0.6]));

    // Late resolution of the cancelled decode must NOT overwrite the newer active take
    await act(async () => {
      firstDecode.resolve({ samples: new Float32Array([0.1, 0.2]), baseWav: new ArrayBuffer(8) });
      await firstImport;
    });
    expect(result.current.take.name).toBe('newer');
    expect(result.current.take.samples).toEqual(new Float32Array([0.5, 0.6]));
  });

  it('ignores delayed save and deleteVoice callbacks after navigating to another session', async () => {
    const saveReq = deferred();
    const deleteReq = deferred();
    apiVoice.addSampleOutput.mockReturnValue(saveReq.promise);
    apiVoice.deleteVoiceProfile.mockReturnValue(deleteReq.promise);
    sampleAudio.loadSample.mockResolvedValue({
      samples: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      baseWav: new ArrayBuffer(16),
    });

    const onCreated = vi.fn();
    const onChanged = vi.fn();
    const onDeleted = vi.fn();

    const { result, rerender } = renderHook(
      (props) => useVoiceEditor(props),
      {
        wrapper,
        initialProps: {
          profile: sampleProfile,
          reference: sampleProfile,
          recipe: null,
          generator: null,
          sessionKey: 'sample:sample-1:sample-1::0',
          onCreated,
          onChanged,
          onDeleted,
        },
      },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.take.samples).toBeDefined();

    // Start save, then navigate away before it settles
    let savePromise;
    act(() => {
      savePromise = result.current.save();
    });

    rerender({
      profile: null,
      reference: null,
      recipe: null,
      generator: null,
      sessionKey: 'inactive:voice-2:0',
      onCreated,
      onChanged,
      onDeleted,
    });

    await act(async () => {
      saveReq.resolve({ profile: sampleProfile });
      await savePromise;
    });
    expect(onChanged).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();

    // Start delete in a loaded session, navigate away, then resolve
    rerender({
      profile: sampleProfile,
      reference: sampleProfile,
      recipe: null,
      generator: null,
      sessionKey: 'sample:sample-1:sample-1::1',
      onCreated,
      onChanged,
      onDeleted,
    });
    await act(async () => {
      await Promise.resolve();
    });

    let deletePromise;
    act(() => {
      deletePromise = result.current.deleteVoice();
    });

    rerender({
      profile: null,
      reference: null,
      recipe: null,
      generator: null,
      sessionKey: 'inactive:new:1',
      onCreated,
      onChanged,
      onDeleted,
    });

    await act(async () => {
      deleteReq.resolve({});
      await deletePromise;
    });
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it('disposes pending getUserMedia and active MediaRecorder when sessionKey changes', async () => {
    const micReq = deferred();
    const stopTrack = vi.fn();
    const mockStream = { getTracks: () => [{ stop: stopTrack }] };
    const origMediaDevices = navigator.mediaDevices;
    const origMediaRecorder = globalThis.MediaRecorder;
    const recorderStop = vi.fn();

    class FakeMediaRecorder {
      constructor(stream) {
        this.stream = stream;
        this.state = 'inactive';
        this.mimeType = 'audio/webm';
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        recorderStop();
        this.onstop?.();
      }
    }

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockReturnValueOnce(micReq.promise).mockResolvedValueOnce(mockStream) },
    });
    globalThis.MediaRecorder = FakeMediaRecorder;

    try {
      const { result, rerender } = renderHook(
        (props) => useVoiceEditor(props),
        {
          wrapper,
          initialProps: {
            profile: null,
            reference: null,
            recipe: null,
            generator: null,
            sessionKey: 'sample:::0',
            onCreated: vi.fn(),
            onChanged: vi.fn(),
            onDeleted: vi.fn(),
          },
        },
      );

      // Start mic while permission prompt is pending, then change session
      let startPromise;
      act(() => {
        startPromise = result.current.take.mic.start();
      });
      expect(result.current.take.mic.opening).toBe(true);

      rerender({
        profile: null,
        reference: null,
        recipe: null,
        generator: null,
        sessionKey: 'sample:::1',
        onCreated: vi.fn(),
        onChanged: vi.fn(),
        onDeleted: vi.fn(),
      });
      expect(result.current.take.mic.opening).toBe(false);

      await act(async () => {
        micReq.resolve(mockStream);
        await startPromise;
      });
      expect(stopTrack).toHaveBeenCalledTimes(1);
      expect(result.current.take.mic.recording).toBe(false);

      // Now start an active recording in session 1 and switch to session 2
      await act(async () => {
        await result.current.take.mic.start();
      });
      expect(result.current.take.mic.recording).toBe(true);

      rerender({
        profile: null,
        reference: null,
        recipe: null,
        generator: null,
        sessionKey: 'sample:::2',
        onCreated: vi.fn(),
        onChanged: vi.fn(),
        onDeleted: vi.fn(),
      });
      expect(recorderStop).toHaveBeenCalledTimes(1);
      expect(stopTrack).toHaveBeenCalledTimes(2);
      expect(result.current.take.mic.recording).toBe(false);
      expect(result.current.take.mic.unsaved).toBe(false);
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMediaDevices });
      globalThis.MediaRecorder = origMediaRecorder;
    }
  });
});

describe('useVoicePlayback disposal across sessionKey changes', () => {
  it('pauses, detaches src, and resets progress when sessionKey changes', () => {
    const instances = [];
    const OrigAudio = globalThis.Audio;
    class FakeAudio {
      constructor(src) {
        this.src = src;
        this.duration = 10;
        this.currentTime = 5;
        this.ended = false;
        this.pause = vi.fn();
        this.removeAttribute = vi.fn();
        this.play = vi.fn().mockResolvedValue(undefined);
        instances.push(this);
      }
    }
    globalThis.Audio = FakeAudio;

    try {
      const samples = new Float32Array([0.1, 0.2, 0.3, 0.4]);
      const editor = {
        take: { samples, range: { start: 0, end: 4 } },
        render: { current: { samples }, previous: samples, pending: false },
      };
      const { result, rerender } = renderHook(
        ({ sessionKey }) => useVoicePlayback(editor, sampleProfile, sessionKey),
        { initialProps: { sessionKey: 'sample:sample-1::0' } },
      );

      act(() => {
        result.current.toggle();
      });
      expect(result.current.playing).toBe(true);
      expect(instances).toHaveLength(1);

      rerender({ sessionKey: 'sample:sample-2::0' });
      expect(instances[0].pause).toHaveBeenCalled();
      expect(instances[0].removeAttribute).toHaveBeenCalledWith('src');
      expect(result.current.playing).toBe(false);
      expect(result.current.position).toBe(0);
      expect(result.current.side).toBe('edit');
    } finally {
      globalThis.Audio = OrigAudio;
    }
  });
});
