import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from '../../ui/Toast';
import DawVisualizer from './DawVisualizer';

vi.mock('../../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

const fakeTrack = () => ({ stop: vi.fn() });
const fakeStream = (track) => ({ getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [track] });

describe('<DawVisualizer>', () => {
  let video;
  let audio;
  let release;
  let controls;

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('MediaStream', function MediaStream() {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({});
    video = fakeTrack();
    audio = fakeTrack();
    release = vi.fn();
    controls = { start: vi.fn() };
    HTMLCanvasElement.prototype.captureStream = () => fakeStream(video);
    toast.error.mockClear();
  });
  afterEach(() => {
    cleanup();
    delete HTMLCanvasElement.prototype.captureStream;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const record = (Recorder) => {
    vi.stubGlobal('MediaRecorder', Object.assign(Recorder, { isTypeSupported: () => true }));
    const engine = { captureStream: () => ({ stream: fakeStream(audio), release }) };
    render(<DawVisualizer session={{ title: 'Duet', lanes: [] }} engine={engine} controls={controls}
      transport={{ playing: false, paused: false }} live={{}} sources={{}} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Record video' }));
  };

  it.each([
    ['construction', function Recorder() { throw new Error('no encoder'); }],
    ['start()', function Recorder() { this.start = () => { throw new Error('no encoder'); }; }],
  ])('releases the capture and says why when recorder %s fails', (_stage, Recorder) => {
    record(Recorder);
    expect(release).toHaveBeenCalledTimes(1);
    expect(video.stop).toHaveBeenCalled();
    expect(audio.stop).toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('no encoder'));
    expect(controls.start).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Record video' })).toBeTruthy();
  });

  it('starts playback with the recording', () => {
    record(function Recorder() { this.state = 'inactive'; this.start = vi.fn(); });
    expect(controls.start).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Stop recording' })).toBeTruthy();
  });

  it('holds keyboard focus while open, keeps Escape off a recording, and gives focus back on close', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('MediaRecorder', Object.assign(function Recorder() {
      this.state = 'recording';
      this.start = vi.fn();
      this.stop = () => { this.state = 'inactive'; this.onstop(); };
    }, { isTypeSupported: () => true }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', Object.assign(function Url() {}, { createObjectURL: () => 'blob:demo', revokeObjectURL: vi.fn() }));
    const engine = { captureStream: () => ({ stream: fakeStream(audio), release }) };
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Visualizer</button>
          {open && <DawVisualizer session={{ title: 'Duet', lanes: [] }} engine={engine} controls={controls}
            transport={{ playing: true, paused: false }} live={{}} sources={{}} onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<Page />);
    const opener = screen.getByRole('button', { name: 'Visualizer' });
    opener.focus();
    await user.keyboard('{Enter}');
    const play = screen.getByRole('button', { name: 'Pause' });
    expect(play).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Close visualizer' })).toHaveFocus();
    await user.tab();
    expect(play).toHaveFocus();

    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.keyboard('{Escape}');
    const refusal = 'Recording. Press Stop recording to save the video first.';
    expect(screen.getByRole('alert')).toHaveTextContent(refusal);
    const first = screen.getByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Close visualizer' }));
    expect(screen.getByRole('alert')).toHaveTextContent(refusal);
    expect(screen.getByRole('alert')).not.toBe(first);
    const stop = screen.getByRole('button', { name: 'Stop recording' });
    expect(stop).toHaveFocus();
    await user.keyboard('{Enter}{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});
