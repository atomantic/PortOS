import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

vi.mock('../../services/apiMedia.js', () => ({
  uploadFile: vi.fn(() => Promise.resolve({ filename: 'up.wav' })),
  getUploadUrl: (f) => `/api/uploads/${f}`,
}));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../lib/audioRecorder', () => ({
  startMemoRecording: vi.fn(),
  arrayBufferToBase64: vi.fn(() => 'b64'),
}));

// Control the reference-audio-import hook (#2120) so the "Download from URL"
// control is exercised without a real yt-dlp/SSE round-trip. `state` is mutated
// per-test to simulate the active (downloading) vs idle render.
const refImport = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  onComplete: null,
  target: undefined,
  state: { active: false, percent: 0, stage: null },
}));
vi.mock('./useReferenceAudioImport.js', () => ({
  default: (opts = {}) => {
    refImport.onComplete = opts.onComplete;
    refImport.target = opts.target;
    return { ...refImport.state, start: refImport.start, cancel: refImport.cancel };
  },
}));

import ReferenceAudioAttach from './ReferenceAudioAttach.jsx';

describe('ReferenceAudioAttach', () => {
  it('offers upload + mic capture when no audio is attached', () => {
    render(<ReferenceAudioAttach reference={{ id: 'r', url: 'https://x.com' }} onUpdate={vi.fn()} />);
    // The upload control is a <label> + file input (native picker activation),
    // so it's found by its accessible label, not by button role.
    expect(screen.getByLabelText(/upload audio/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /capture from mic/i })).toBeTruthy();
  });

  it('shows the attached state and clears audio AND segments via Remove audio', () => {
    const onUpdate = vi.fn();
    render(<ReferenceAudioAttach reference={{ id: 'r', url: 'https://x.com', audioFilename: 'a.wav' }} onUpdate={onUpdate} />);
    expect(screen.getByText(/audio attached/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /remove audio/i }));
    expect(onUpdate).toHaveBeenCalledWith('audioFilename', '');
    // Segments are offsets into the removed audio — cleared with it so stale
    // ranges can't resurrect against a later, different recording.
    expect(onUpdate).toHaveBeenCalledWith('segments', []);
  });

  // #9943: the server attaches the finished download to a SAVED reference, so a
  // reload before Save keeps it. A row still carrying a temp id exists only in
  // this draft — there is nothing server-side to attach to, so no target.
  describe('download target (#9943)', () => {
    const targetFor = (reference, roundId) => {
      render(<ReferenceAudioAttach reference={reference} roundId={roundId} onUpdate={vi.fn()} />);
      return refImport.target;
    };

    it('names the saved reference so the server can attach the file', () => {
      expect(targetFor({ id: 'ref-1a2b3c4d', url: 'https://x.com' }, 'round-1')).toEqual({ roundId: 'round-1', referenceId: 'ref-1a2b3c4d' });
    });

    it('sends no target for a reference that only exists in the unsaved draft', () => {
      expect(targetFor({ id: 'ref-new-1', url: 'https://x.com' }, 'round-1')).toBeNull();
    });

    it('sends no target when the round id is unknown', () => {
      expect(targetFor({ id: 'ref-1a2b3c4d', url: 'https://x.com' }, undefined)).toBeNull();
    });
  });

  it('starts a URL download and wires the finished filename onto the reference draft (#2120)', () => {
    refImport.start.mockClear();
    refImport.state = { active: false, percent: 0, stage: null };
    const onUpdate = vi.fn();
    render(<ReferenceAudioAttach reference={{ id: 'r', url: 'https://x.com' }} onUpdate={onUpdate} />);

    const input = screen.getByLabelText(/reference audio url/i);
    fireEvent.change(input, { target: { value: 'https://tiktok.com/@a/video/1' } });
    fireEvent.click(screen.getByRole('button', { name: /download/i }));
    expect(refImport.start).toHaveBeenCalledWith('https://tiktok.com/@a/video/1');

    // Simulate the SSE 'complete' frame landing an uploads-dir filename.
    act(() => refImport.onComplete('dl.mp3'));
    expect(onUpdate).toHaveBeenCalledWith('audioFilename', 'dl.mp3');
  });

  it('shows live progress and disables upload while a download is active (#2120)', () => {
    refImport.state = { active: true, percent: 42, stage: null };
    render(<ReferenceAudioAttach reference={{ id: 'r', url: 'https://x.com' }} onUpdate={vi.fn()} />);
    expect(screen.getByText(/downloading 42%/i)).toBeTruthy();
    expect(screen.getByLabelText(/upload audio/i).disabled).toBe(true);
    refImport.state = { active: false, percent: 0, stage: null }; // reset for other tests
  });
});
