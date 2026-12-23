import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import toast from '../../ui/Toast';
import DawVisualizer from './DawVisualizer';

vi.mock('../../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

const fakeTrack = () => ({ stop: vi.fn() });
const fakeStream = (track) => ({ getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [track] });

describe('<DawVisualizer> recording', () => {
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
});
