import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';
import { Sampler } from './StudioInputs';
import { importSample } from './sampleBank';

vi.mock('./sampleBank', () => ({ importSample: vi.fn(), sampleAudio: vi.fn() }));

describe('<Sampler> microphone recording', () => {
  let microphone;
  let update;
  beforeEach(() => {
    vi.clearAllMocks();
    microphone = { stop: vi.fn() };
    update = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [microphone] })) } });
    vi.stubGlobal('MediaRecorder', function MediaRecorder(stream) {
      this.stream = stream;
      this.state = 'inactive';
      this.mimeType = 'audio/webm';
      this.start = () => { this.state = 'recording'; };
      this.stop = () => {
        this.state = 'inactive';
        queueMicrotask(() => act(() => {
          this.ondataavailable({ data: new Blob(['take']) });
          this.onstop?.();
        }));
      };
    });
  });
  afterEach(() => {
    cleanup();
    delete navigator.mediaDevices;
    vi.unstubAllGlobals();
  });

  const record = async (user) => {
    render(
      <MemoryRouter initialEntries={['/here']}>
        <Link to="/there">Go elsewhere</Link>
        <Routes>
          <Route path="/here" element={<Sampler bpm={120} update={update} />} />
          <Route path="/there" element={<p>There</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await user.click(screen.getByText(/^Sampler/));
    await user.click(screen.getByRole('button', { name: 'Record microphone' }));
    const dialog = screen.getByRole('dialog', { name: 'Record a sample' });
    await within(dialog).findByRole('button', { name: /^Stop recording/ });
    return dialog;
  };

  it('stays open while recording, and keeps a take whose save failed', async () => {
    const user = userEvent.setup();
    importSample.mockRejectedValueOnce(new Error('No space')).mockResolvedValueOnce('abc');
    const dialog = await record(user);
    await user.keyboard('{Escape}');
    await user.click(dialog.parentElement);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Still recording.');
    expect(microphone.stop).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: /^Stop recording/ }));
    const again = await within(dialog).findByRole('button', { name: 'Save the recording again' });
    expect(within(dialog).getByText('No space')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();

    await user.click(again);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(importSample.mock.calls[1][0]).toBe(importSample.mock.calls[0][0]);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ sample: expect.objectContaining({ id: 'abc', origin: 'recording' }) }));
  });

  it('does not save a cut-off recording until asked', async () => {
    const user = userEvent.setup();
    importSample.mockResolvedValue('cut');
    let recorder;
    const Fake = globalThis.MediaRecorder;
    vi.stubGlobal('MediaRecorder', function MediaRecorder(stream) {
      Fake.call(this, stream);
      recorder = this;
    });
    const dialog = await record(user);
    act(() => { recorder.onerror(); recorder.stop(); });
    const save = await within(dialog).findByRole('button', { name: 'Save the recording' });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Microphone recording failed.');
    expect(importSample).not.toHaveBeenCalled();
    await user.click(save);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  it('asks before the page is left, and Discard closes the microphone', async () => {
    const user = userEvent.setup();
    const dialog = await record(user);
    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(true);
    act(() => screen.getByText('Go elsewhere').click());
    await user.click(await screen.findByRole('button', { name: 'Stay' }));
    expect(microphone.stop).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Discard' }));
    expect(microphone.stop).toHaveBeenCalled();
    expect(dialog).not.toBeInTheDocument();
    expect(importSample).not.toHaveBeenCalled();
  });
});
