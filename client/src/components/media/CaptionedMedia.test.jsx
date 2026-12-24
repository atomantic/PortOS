import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { buildWebVtt, formatVttTimestamp, useWebVttTrack } from './useWebVttTrack.js';
import { CaptionedAudio, CaptionedVideo } from './CaptionedMedia.jsx';

describe('WebVTT formatting helpers', () => {
  it('formats timestamps into HH:MM:SS.mmm and clamps invalid/negative values to zero', () => {
    expect(formatVttTimestamp(0)).toBe('00:00:00.000');
    expect(formatVttTimestamp(-5)).toBe('00:00:00.000');
    expect(formatVttTimestamp(Number.NaN)).toBe('00:00:00.000');
    expect(formatVttTimestamp(65.432)).toBe('00:01:05.432');
    expect(formatVttTimestamp(3661.5)).toBe('01:01:01.500');
  });

  it('builds valid WEBVTT from plain text and duration', () => {
    const vtt = buildWebVtt({ text: 'Hello world --> test', duration: 12.5 });
    expect(vtt).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:12.500\nHello world -> test\n');
  });

  it('builds valid WEBVTT from cue arrays and skips blank cues', () => {
    const vtt = buildWebVtt({
      cues: [
        { start: 0, end: 2.5, text: 'First line' },
        { start: 2.5, end: 4, text: '   ' },
        { start: 4, end: 7.25, text: 'Second line' },
      ],
    });
    expect(vtt).toBe(
      'WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nFirst line\n\n00:00:04.000 --> 00:00:07.250\nSecond line\n',
    );
  });

  it('returns null when neither cues nor non-empty text are provided', () => {
    expect(buildWebVtt({})).toBeNull();
    expect(buildWebVtt({ text: '   ' })).toBeNull();
    expect(buildWebVtt({ cues: [{ start: 0, end: 1, text: '' }] })).toBeNull();
  });
});

describe('useWebVttTrack', () => {
  let createObjectURL;
  let revokeObjectURL;
  let blobCounter;

  beforeEach(() => {
    blobCounter = 0;
    createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:vtt-${++blobCounter}`);
    revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates a text/vtt blob URL, revokes the previous URL on update, and revokes on unmount', () => {
    const { result, rerender, unmount } = renderHook(
      ({ text, duration }) => useWebVttTrack({ text, duration }),
      { initialProps: { text: 'First line', duration: 5 } },
    );

    expect(result.current.trackSrc).toBe('blob:vtt-1');
    expect(result.current.hasCaptions).toBe(true);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const createdBlob = createObjectURL.mock.calls[0][0];
    expect(createdBlob).toBeInstanceOf(Blob);
    expect(createdBlob.type).toContain('text/vtt');
    expect(revokeObjectURL).not.toHaveBeenCalled();

    rerender({ text: 'Updated line', duration: 8 });
    expect(result.current.trackSrc).toBe('blob:vtt-2');
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:vtt-1');

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:vtt-2');
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('passes through an explicit external .vtt src without creating a blob', () => {
    const { result } = renderHook(() => useWebVttTrack({ src: '/captions/demo.vtt', text: 'Ignored' }));
    expect(result.current.trackSrc).toBe('/captions/demo.vtt');
    expect(result.current.hasCaptions).toBe(true);
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('returns null trackSrc when no caption source exists', () => {
    const { result } = renderHook(() => useWebVttTrack({ text: '' }));
    expect(result.current.trackSrc).toBeNull();
    expect(result.current.hasCaptions).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});

describe('CaptionedVideo and CaptionedAudio', () => {
  beforeEach(() => {
    let counter = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:media-vtt-${++counter}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('binds a WebVTT caption track on CaptionedVideo when captions text is supplied', () => {
    const { container } = render(
      <CaptionedVideo src="/clip.mp4" controls captions="Scene opening dialogue" aria-label="Clip preview" />,
    );
    const video = container.querySelector('video');
    const track = video.querySelector('track');
    expect(track).not.toBeNull();
    expect(track).toHaveAttribute('kind', 'captions');
    expect(track).toHaveAttribute('src', 'blob:media-vtt-1');
    expect(track).toHaveAttribute('srclang', 'en');
    expect(track).toHaveAttribute('label', 'English captions');
  });

  it('omits <track> completely when neither captionSrc nor caption text exists', () => {
    const { container } = render(
      <>
        <CaptionedVideo src="/raw.mp4" controls aria-label="Raw clip" />
        <CaptionedAudio src="/raw.mp3" controls aria-label="Raw audio" />
      </>,
    );
    expect(container.querySelectorAll('track')).toHaveLength(0);
  });

  it('shows a captions-unavailable indicator when opted in for unscripted media', () => {
    render(<CaptionedAudio src="/raw.mp3" controls aria-label="Voiceover" showUnavailableNotice />);
    expect(screen.getByText('Captions unavailable')).toBeInTheDocument();
  });

  it('provides a toggleable transcript panel on CaptionedAudio for dialogue playback', () => {
    const { container } = render(
      <CaptionedAudio
        src="/line.wav"
        controls
        captions="Stay sharp, the storm is rolling in."
        showTranscriptToggle
        aria-label="Dialogue line"
      />,
    );
    const track = container.querySelector('audio track');
    expect(track).toHaveAttribute('src', 'blob:media-vtt-1');
    const toggle = screen.getByRole('button', { name: 'Captions' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Hide captions' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Stay sharp, the storm is rolling in.')).toBeInTheDocument();
  });

  it('applies mediaAlternativeLabel for text-alternative audio without rendering empty tracks', () => {
    const { container } = render(
      <CaptionedAudio
        src="/narration.wav"
        mediaAlternativeLabel="Read-aloud audio alternative for visible prose"
      />,
    );
    const audio = container.querySelector('audio');
    expect(audio).toHaveAttribute('aria-label', 'Read-aloud audio alternative for visible prose');
    expect(audio).toHaveAttribute('aria-description', 'Read-aloud audio alternative for visible prose');
    expect(audio.querySelector('track')).toBeNull();
  });
});
