import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { buildWebVtt, formatVttTimestamp, normalizeCaptionSrc, useWebVttTrack } from './useWebVttTrack.js';
import { CaptionedAudio, CaptionedVideo } from './CaptionedMedia.jsx';

describe('WebVTT formatting helpers', () => {
  it('formats timestamps into HH:MM:SS.mmm and clamps invalid/negative values to zero', () => {
    expect(formatVttTimestamp(0)).toBe('00:00:00.000');
    expect(formatVttTimestamp(-5)).toBe('00:00:00.000');
    expect(formatVttTimestamp(Number.NaN)).toBe('00:00:00.000');
    expect(formatVttTimestamp(65.432)).toBe('00:01:05.432');
    expect(formatVttTimestamp(3661.5)).toBe('01:01:01.500');
  });

  it('builds valid WEBVTT from validated timed cue arrays and skips invalid, blank, or sub-ms collapsed cues', () => {
    const vtt = buildWebVtt({
      cues: [
        { start: 0, end: 2.5, text: 'First line' },
        { start: 2.5, end: 4, text: '   ' },
        { start: -1, end: 3, text: 'Negative start ignored' },
        { start: 5, end: 5, text: 'Zero-length ignored' },
        { start: 6, end: 4, text: 'Reversed range ignored' },
        { start: 4, end: Number.NaN, text: 'Untimed end ignored' },
        { start: 1.0001, end: 1.0004, text: 'Sub-millisecond collapsed span ignored' },
        { start: 0, end: 0.0004, text: 'Zero-rounded span ignored' },
        { start: 1e16, end: 1e16 + 1, text: 'Unsafe integer overflow ignored' },
        { start: 1.0004, end: 1.0006, text: 'Distinct rounded ms kept' },
        { start: 4, end: 7.25, text: 'Second line --> test' },
      ],
    });
    expect(vtt).toBe(
      'WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nFirst line\n\n00:00:01.000 --> 00:00:01.001\nDistinct rounded ms kept\n\n00:00:04.000 --> 00:00:07.250\nSecond line -> test\n',
    );
  });

  it('strips blank lines inside multiline cue text so WebVTT cues are not prematurely terminated', () => {
    const vtt = buildWebVtt({
      cues: [
        {
          start: 1,
          end: 4.5,
          text: 'Line one\r\n\r\nLine two\n   \nLine three',
        },
      ],
    });
    expect(vtt).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:04.500\nLine one\nLine two\nLine three\n');
  });

  it('returns null when no validated timed cues are provided (never fabricates cues from plain text)', () => {
    expect(buildWebVtt({})).toBeNull();
    expect(buildWebVtt({ text: 'Untimed script should not become a WebVTT track', duration: 12 })).toBeNull();
    expect(buildWebVtt({ cues: [] })).toBeNull();
    expect(buildWebVtt({ cues: [{ start: 0, end: 1, text: '   ' }] })).toBeNull();
    expect(buildWebVtt({ cues: [{ start: 0, text: 'Missing end timestamp' }] })).toBeNull();
    expect(buildWebVtt({ cues: [{ start: 2.0001, end: 2.0004, text: 'Rounds to equal ms' }] })).toBeNull();
  });

  it('restricts captionSrc to supported, same-origin WebVTT media URLs', () => {
    const origin = window.location.origin;
    expect(normalizeCaptionSrc('/captions/demo.vtt')).toBe('/captions/demo.vtt');
    expect(normalizeCaptionSrc('/data/audio/line-1.VTT?v=2')).toBe('/data/audio/line-1.VTT?v=2');
    expect(normalizeCaptionSrc(`${origin}/data/videos/clip.vtt?v=1#frag`)).toBe('/data/videos/clip.vtt?v=1');
    expect(normalizeCaptionSrc('/api/music-video/mv-1/blender/media?path=s010%2Fshot.vtt')).toBe(
      '/api/music-video/mv-1/blender/media?path=s010%2Fshot.vtt',
    );

    // Reject cross-origin, dangerous schemes, protocol-relative, traversal, non-VTT, and free text.
    expect(normalizeCaptionSrc('https://evil.example/captions.vtt')).toBeNull();
    expect(normalizeCaptionSrc('http://evil.example/captions.vtt')).toBeNull();
    expect(normalizeCaptionSrc('//evil.example/captions.vtt')).toBeNull();
    expect(normalizeCaptionSrc('javascript:alert(1)//.vtt')).toBeNull();
    expect(normalizeCaptionSrc('data:text/vtt,WEBVTT')).toBeNull();
    expect(normalizeCaptionSrc(`blob:${origin}/abc-123`)).toBeNull();
    expect(normalizeCaptionSrc('file:///etc/passwd.vtt')).toBeNull();
    expect(normalizeCaptionSrc('/data/../secret.vtt')).toBeNull();
    expect(normalizeCaptionSrc('/data/%2e%2e/secret.vtt')).toBeNull();
    expect(normalizeCaptionSrc(`${origin}/data/../secret.vtt`)).toBeNull();
    expect(normalizeCaptionSrc('/api/music-video/mv-1/blender/media?path=..%2Fsecret.vtt')).toBeNull();
    expect(normalizeCaptionSrc('/api/music-video/mv-1/blender/media?path=s010%2Fshot.mp4')).toBeNull();
    expect(normalizeCaptionSrc('/clip.mp4')).toBeNull();
    expect(normalizeCaptionSrc('/api/auth/logout')).toBeNull();
    expect(normalizeCaptionSrc('/captions/.vtt')).toBeNull();
    expect(normalizeCaptionSrc('Just untimed dialogue text')).toBeNull();
    expect(normalizeCaptionSrc('captions.vtt')).toBeNull();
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

  it('creates a text/vtt blob URL from timed cues, revokes previous URLs on update, and revokes on unmount', () => {
    const { result, rerender, unmount } = renderHook(
      ({ cues }) => useWebVttTrack({ cues }),
      { initialProps: { cues: [{ start: 0, end: 2, text: 'First line' }] } },
    );

    expect(result.current.trackSrc).toBe('blob:vtt-1');
    expect(result.current.hasCaptions).toBe(true);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const createdBlob = createObjectURL.mock.calls[0][0];
    expect(createdBlob).toBeInstanceOf(Blob);
    expect(createdBlob.type).toContain('text/vtt');
    expect(revokeObjectURL).not.toHaveBeenCalled();

    rerender({ cues: [{ start: 0, end: 3.5, text: 'Updated line' }] });
    expect(result.current.trackSrc).toBe('blob:vtt-2');
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:vtt-1');

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:vtt-2');
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('passes through an explicit external .vtt src without creating a blob', () => {
    const { result } = renderHook(() =>
      useWebVttTrack({
        src: '/captions/demo.vtt',
        cues: [{ start: 0, end: 2, text: 'Ignored when external src exists' }],
      }),
    );
    expect(result.current.trackSrc).toBe('/captions/demo.vtt');
    expect(result.current.hasCaptions).toBe(true);
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('returns null trackSrc when neither caption file src nor valid timed cues exist', () => {
    const { result } = renderHook(() => useWebVttTrack({ cues: [] }));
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

  it('binds a WebVTT caption track on CaptionedVideo from validated timed cues without forcing default-on', () => {
    const { container } = render(
      <CaptionedVideo
        src="/clip.mp4"
        controls
        cues={[{ start: 0.5, end: 3, text: 'Scene opening dialogue' }]}
        aria-label="Clip preview"
      />,
    );
    // Preserves existing player layout: bare <video> with no extra wrapper div.
    expect(container.firstElementChild.tagName).toBe('VIDEO');
    const video = container.querySelector('video');
    const track = video.querySelector('track');
    expect(track).not.toBeNull();
    expect(track).toHaveAttribute('kind', 'captions');
    expect(track).toHaveAttribute('src', 'blob:media-vtt-1');
    expect(track).toHaveAttribute('srclang', 'en');
    expect(track).toHaveAttribute('label', 'English captions');
    expect(track).not.toHaveAttribute('default');
  });

  it('supports opt-in captionDefault when an explicit .vtt file is provided', () => {
    const { container } = render(
      <CaptionedVideo
        src="/clip.mp4"
        controls
        captionSrc="/clip.vtt"
        captionDefault
        aria-label="Captioned clip"
      />,
    );
    const track = container.querySelector('video track');
    expect(track).not.toBeNull();
    expect(track).toHaveAttribute('src', '/clip.vtt');
    expect(track).toHaveAttribute('default');
  });

  it('omits <track> when captionSrc is cross-origin, non-VTT, or uses an unsupported scheme', () => {
    const { container } = render(
      <>
        <CaptionedVideo src="/clip.mp4" captionSrc="https://evil.example/cap.vtt" aria-label="Cross-origin" />
        <CaptionedVideo src="/clip.mp4" captionSrc="javascript:alert(1)//.vtt" aria-label="Script scheme" />
        <CaptionedVideo src="/clip.mp4" captionSrc="/clip.mp4" aria-label="Non-VTT" />
      </>,
    );
    expect(container.querySelectorAll('track')).toHaveLength(0);
  });

  it('omits <track> completely and preserves bare media layout when captions are absent', () => {
    const { container } = render(
      <>
        <CaptionedVideo src="/raw.mp4" controls aria-label="Raw clip" className="h-full w-full" />
        <CaptionedAudio src="/raw.mp3" controls aria-label="Raw audio" className="w-full" />
      </>,
    );
    expect(container.querySelectorAll('track')).toHaveLength(0);
    expect(container.children).toHaveLength(2);
    expect(container.children[0].tagName).toBe('VIDEO');
    expect(container.children[1].tagName).toBe('AUDIO');
  });

  it('displays untimed multiline transcript/script as a labeled text alternative, never as a <track>', () => {
    const multilineScript = 'Verse 1: Hold the line.\n\nChorus: Into the storm.';
    const { container } = render(
      <CaptionedAudio
        src="/line.wav"
        controls
        transcript={multilineScript}
        transcriptLabel="Lyrics"
        showTranscriptToggle
        aria-label="Song take"
      />,
    );
    expect(container.querySelector('audio track')).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Lyrics' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Hide lyrics' })).toHaveAttribute('aria-expanded', 'true');
    const region = screen.getByRole('region', { name: 'Lyrics' });
    expect(region).toHaveTextContent('Verse 1: Hold the line.');
    expect(region).toHaveTextContent('Chorus: Into the storm.');
  });

  it('shows a captions-unavailable indicator when opted in for uncaptioned media', () => {
    render(<CaptionedAudio src="/raw.mp3" controls aria-label="Voiceover" showUnavailableNotice />);
    expect(screen.getByText('Captions unavailable')).toBeInTheDocument();
  });

  it('applies mediaAlternativeLabel for text-alternative audio without rendering empty tracks or extra wrappers', () => {
    const { container } = render(
      <CaptionedAudio
        src="/narration.wav"
        mediaAlternativeLabel="Read-aloud audio alternative for visible prose"
      />,
    );
    expect(container.firstElementChild.tagName).toBe('AUDIO');
    const audio = container.querySelector('audio');
    expect(audio).toHaveAttribute('aria-label', 'Read-aloud audio alternative for visible prose');
    expect(audio).toHaveAttribute('aria-description', 'Read-aloud audio alternative for visible prose');
    expect(audio.querySelector('track')).toBeNull();
  });
});
