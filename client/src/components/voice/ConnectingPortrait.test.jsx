import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import ConnectingPortrait, { CONNECTING_STEPS } from './ConnectingPortrait';
import SatPhoneViewfinder from './SatPhoneViewfinder';

vi.mock('./VoiceCallGenerativePortrait', () => ({ default: ({ connecting }) => <div>{connecting ? 'portrait connecting' : 'portrait'}</div> }));

describe('ConnectingPortrait', () => {
  let images;
  beforeEach(() => {
    vi.useFakeTimers();
    images = [];
    vi.stubGlobal('Image', vi.fn(function ImageMock() { images.push(this); }));
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ drawImage: vi.fn(), imageSmoothingEnabled: false }));
    window.matchMedia = vi.fn().mockReturnValue({ matches: false });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('redraws the portrait at rising resolutions with hard pixels', () => {
    render(<ConnectingPortrait src="/portrait.webp" />);
    const canvas = screen.getByTestId('connecting-portrait');
    expect(canvas.style.imageRendering).toBe('pixelated');
    expect(images[0].src).toBe('/portrait.webp');
    images[0].onload();
    expect(canvas.width).toBe(CONNECTING_STEPS[0]);
    vi.advanceTimersByTime(420);
    expect(canvas.width).toBe(CONNECTING_STEPS[1]);
  });

  it('falls back to the original when the derivative fails', () => {
    render(<ConnectingPortrait src="/data/image-thumbnails/a.webp" fallbackSrc="/data/images/a.png" />);
    images[0].onerror();
    expect(images[0].src).toBe('/data/images/a.png');
  });

  it('holds one coarse frame under reduced motion', () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true });
    render(<ConnectingPortrait src="/portrait.webp" />);
    images[0].onload();
    const { width } = screen.getByTestId('connecting-portrait');
    vi.advanceTimersByTime(2000);
    expect(screen.getByTestId('connecting-portrait').width).toBe(width);
  });
});

describe('SatPhoneViewfinder', () => {
  it('shows Connecting on the status chip and passes it to the portrait, but keeps a live stage', () => {
    const { rerender } = render(<SatPhoneViewfinder connecting stage="idle" />);
    expect(screen.getByRole('status')).toHaveTextContent('Connecting');
    expect(screen.getByText('portrait connecting')).toBeInTheDocument();
    rerender(<SatPhoneViewfinder connecting stage="speaking" />);
    expect(screen.getByRole('status')).toHaveTextContent('Speaking');
  });

  it('shows the channel and agent name above the avatar instead of AVATAR LIVE', () => {
    const { rerender } = render(<SatPhoneViewfinder channel={{ index: 0 }} agentName="Alba" runningAvatar stage="idle" />);
    expect(screen.getByText('CH1 · Alba')).toBeInTheDocument();
    expect(screen.queryByText(/AVATAR LIVE|PORTRAIT/)).not.toBeInTheDocument();

    rerender(<SatPhoneViewfinder channel={{ index: 2 }} agentName="" runningAvatar={false} stage="idle" />);
    expect(screen.getByText('CH3')).toBeInTheDocument();
    expect(screen.queryByText(/AVATAR LIVE|PORTRAIT/)).not.toBeInTheDocument();
  });
});
