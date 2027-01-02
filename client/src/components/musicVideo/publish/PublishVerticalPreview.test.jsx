import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import PublishVerticalPreview from './PublishVerticalPreview.jsx';

// The final's recorded cold open and song length come from its history entry.
const finalTiming = vi.hoisted(() => ({ songStartSec: null, songDurationSec: null }));
vi.mock('../../../hooks/useVideoFileSrc.js', () => ({ useVideoFileSrc: () => ({ ...finalTiming }) }));

afterEach(() => {
  cleanup();
  Object.assign(finalTiming, { songStartSec: null, songDurationSec: null });
});

// Uniquely catches TikTok safe-zone toggling, theme/text controls, and master-lyrics warning in the vertical preview.
describe('PublishVerticalPreview', () => {
  const baseProject = {
    id: 'mv-test',
    renderHistoryId: 'vid-1',
    audioAnalysis: { durationSec: 180, beats: [0.5, 1.0] },
    lyricOverlayEnabled: false,
    lyricCues: [{ text: 'Example lyric line', startSec: 1, endSec: 4 }],
  };
  const baseFrame = {
    theme: 'cinema-matte',
    title: 'Example Track',
    subtitle: 'Example Artist',
    footerNote: '',
    showLyrics: true,
    showWaveform: true,
  };

  it('toggles TikTok safe zones and forwards theme, span, and text edits', () => {
    const onSpanChange = vi.fn();
    const onFrameChange = vi.fn();
    render(
      <PublishVerticalPreview
        project={baseProject}
        span="full"
        frame={baseFrame}
        onSpanChange={onSpanChange}
        onFrameChange={onFrameChange}
      />,
    );

    expect(screen.getByTestId('tiktok-safe-zones')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Show TikTok safe zones'));
    expect(screen.queryByTestId('tiktok-safe-zones')).toBeNull();

    fireEvent.change(screen.getByLabelText('Frame theme'), { target: { value: 'analog-16mm' } });
    expect(onFrameChange).toHaveBeenCalledWith({ theme: 'analog-16mm' });

    fireEvent.change(screen.getByLabelText('Vertical length'), { target: { value: 'hook' } });
    expect(onSpanChange).toHaveBeenCalledWith('hook');

    fireEvent.change(screen.getByLabelText('Header title'), { target: { value: 'New Title' } });
    expect(onFrameChange).toHaveBeenCalledWith({ title: 'New Title' });
  });

  it('warns when the 16:9 master already draws overlay lyrics', () => {
    render(
      <PublishVerticalPreview
        project={{ ...baseProject, lyricOverlayEnabled: true }}
        span="full"
        frame={{ ...baseFrame, showLyrics: false }}
        onSpanChange={vi.fn()}
        onFrameChange={vi.fn()}
      />,
    );
    expect(screen.getByText(/16:9 master already draws overlay lyrics/i)).toBeTruthy();
  });

  it('syncs playing state with native video play and pause events', () => {
    render(
      <PublishVerticalPreview
        project={baseProject}
        span="full"
        frame={baseFrame}
        onSpanChange={vi.fn()}
        onFrameChange={vi.fn()}
      />,
    );
    const video = screen.getByLabelText('Framed vertical preview');
    expect(screen.getByLabelText('Play vertical preview')).toBeTruthy();
    fireEvent.play(video);
    expect(screen.getByLabelText('Pause vertical preview')).toBeTruthy();
    fireEvent.pause(video);
    expect(screen.getByLabelText('Play vertical preview')).toBeTruthy();
  });

  it('starts Song only at the first note after a cold open and scrubs the song from there', () => {
    Object.assign(finalTiming, { songStartSec: 8, songDurationSec: 40 });
    render(
      <PublishVerticalPreview
        project={baseProject}
        span="song"
        frame={baseFrame}
        onSpanChange={vi.fn()}
        onFrameChange={vi.fn()}
      />,
    );
    const video = screen.getByLabelText('Framed vertical preview');
    const scrub = screen.getByLabelText('Vertical preview time');
    expect(scrub.max).toBe('40');
    fireEvent.change(scrub, { target: { value: '5' } });
    expect(video.currentTime).toBe(13);
    expect(screen.getByText('0:05 / 0:40')).toBeTruthy();
  });

  it('stops the header line at what the picture shows and leaves the video window see-through', () => {
    render(
      <PublishVerticalPreview
        project={baseProject}
        span="full"
        frame={{ ...baseFrame, subtitle: 'A'.repeat(100) }}
        onSpanChange={vi.fn()}
        onFrameChange={vi.fn()}
      />,
    );
    const field = screen.getByLabelText('Header subtitle');
    expect(field.maxLength).toBe(68);
    expect(field.value).toHaveLength(68);
    // A 4:3 master is narrower than the window: the blurred backdrop must show beside it.
    expect(screen.getByTestId('vertical-preview-window').className).not.toMatch(/\bbg-/);
  });
});
