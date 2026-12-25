import { useEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

// Mock the socket module so we can drive `peerSync:asset-arrived` events
// without a real Socket.IO connection.
const socketHandlers = new Map();
vi.mock('../services/socket', () => ({
  default: {
    on: vi.fn((event, fn) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event).add(fn);
    }),
    off: vi.fn((event, fn) => {
      socketHandlers.get(event)?.delete(fn);
    }),
  },
}));

import MediaImage from './MediaImage';

function emitAssetArrived(payload) {
  for (const fn of socketHandlers.get('peerSync:asset-arrived') ?? []) fn(payload);
}

beforeEach(() => {
  socketHandlers.clear();
});

describe('MediaImage', () => {
  it('renders the underlying <img> with the original src by default', () => {
    render(<MediaImage src="/data/images/foo.png" alt="character" />);
    const img = screen.getByAltText('character');
    expect(img.tagName).toBe('IMG');
    expect(img.getAttribute('src')).toBe('/data/images/foo.png');
  });

  it('shows the WebP derivative first and falls back to the original with `thumbnail`', () => {
    render(<MediaImage thumbnail src="/data/images/tile.png" alt="tile" />);
    expect(screen.getByAltText('tile').getAttribute('src')).toBe('/data/image-thumbnails/tile.webp');
    fireEvent.error(screen.getByAltText('tile'));
    expect(screen.getByAltText('tile').getAttribute('src')).toBe('/data/images/tile.png');
    fireEvent.error(screen.getByAltText('tile'));
    expect(screen.queryByAltText('tile')).toBeNull();
  });

  it('shows the 1920px cover derivative first and falls back to the original with `cover`', () => {
    render(<MediaImage cover src="/data/images/hero.png" alt="hero" />);
    expect(screen.getByAltText('hero').getAttribute('src')).toBe('/data/image-covers/hero.webp');
    fireEvent.error(screen.getByAltText('hero'));
    expect(screen.getByAltText('hero').getAttribute('src')).toBe('/data/images/hero.png');
  });

  it('leaves a failed external URL as an image instead of the Syncing placeholder', () => {
    render(<MediaImage src="https://example.com/pin.jpg" alt="pin" />);
    fireEvent.error(screen.getByAltText('pin'));
    expect(screen.getByAltText('pin').getAttribute('src')).toBe('https://example.com/pin.jpg');
    expect(screen.queryByText(/Syncing/i)).toBeNull();
    act(() => { emitAssetArrived({ filename: 'pin.jpg' }); });
    expect(screen.getByAltText('pin').getAttribute('src')).toBe('https://example.com/pin.jpg');
  });

  it('swaps in a percent-encoded asset when peer sync reports its decoded filename', () => {
    render(<MediaImage src="/data/images/board%20poster.png" alt="poster" />);
    fireEvent.error(screen.getByAltText('poster'));
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
    act(() => { emitAssetArrived({ filename: 'board poster.png' }); });
    expect(screen.queryByText(/Syncing/i)).toBeNull();
    expect(screen.getByAltText('poster').getAttribute('src')).toMatch(/^\/data\/images\/board%20poster\.png\?_t=/);
  });

  it('still shows Syncing for a peer-hosted /data/ asset on another origin', () => {
    render(<MediaImage src="https://peer.example.com:5555/data/images/far.png" alt="far" />);
    fireEvent.error(screen.getByAltText('far'));
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
  });

  // Catches a thumbnail miss stranding a sheet that lives only under image-refs.
  it('walks a fallback chain in order before showing the placeholder', () => {
    render(<MediaImage src="/data/image-thumbnails/s.webp" fallbackSrc={['/data/images/s.png', '/data/image-refs/s.png']} alt="sheet" />);
    fireEvent.error(screen.getByAltText('sheet'));
    expect(screen.getByAltText('sheet').getAttribute('src')).toBe('/data/images/s.png');
    fireEvent.error(screen.getByAltText('sheet'));
    expect(screen.getByAltText('sheet').getAttribute('src')).toBe('/data/image-refs/s.png');
    fireEvent.error(screen.getByAltText('sheet'));
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
  });

  it('shows the "Syncing" placeholder after an onError fires (asset 404s before pull lands)', () => {
    render(<MediaImage src="/data/images/missing.png" alt="ghost" />);
    fireEvent.error(screen.getByAltText('ghost'));
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
  });

  it('swaps back to the image when the peerSync:asset-arrived event matches the filename', () => {
    render(<MediaImage src="/data/images/late.png" alt="late" />);
    fireEvent.error(screen.getByAltText('late'));
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
    act(() => {
      emitAssetArrived({ filename: 'late.png', kind: 'image', peerId: 'peer-a' });
    });
    // Placeholder gone, image is back (with a cache-buster nonce).
    expect(screen.queryByText(/Syncing/i)).toBeNull();
    const img = screen.getByAltText('late');
    expect(img.getAttribute('src')).toMatch(/^\/data\/images\/late\.png\?_t=/);
  });

  it('ignores arrival events for a different filename (no spurious reset)', () => {
    render(<MediaImage src="/data/images/foo.png" alt="foo" />);
    fireEvent.error(screen.getByAltText('foo'));
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
    act(() => {
      emitAssetArrived({ filename: 'bar.png', kind: 'image', peerId: 'peer-a' });
    });
    // Still syncing — different filename means our asset is still missing.
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
  });

  it('resets the error state when src changes (new record may reference an asset we have)', () => {
    const { rerender } = render(<MediaImage src="/data/images/a.png" alt="a" />);
    fireEvent.error(screen.getByAltText('a'));
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
    rerender(<MediaImage src="/data/images/b.png" alt="a" />);
    expect(screen.queryByText(/Syncing/i)).toBeNull();
  });

  it('keeps the fallback src when error fires immediately after an async mount (#26942)', async () => {
    function AsyncMount() {
      const [ready, setReady] = useState(false);
      useEffect(() => { Promise.resolve().then(() => setReady(true)); }, []);
      return ready ? <MediaImage src="/data/images/sheet.png" fallbackSrc="/data/image-refs/sheet.png" alt="sheet" /> : null;
    }
    render(<AsyncMount />);
    const img = await screen.findByAltText('sheet');
    fireEvent.error(img);
    expect(img.getAttribute('src')).toBe('/data/image-refs/sheet.png');
  });

  it('forwards onError to the caller in addition to setting errored state', () => {
    const onError = vi.fn();
    render(<MediaImage src="/data/images/x.png" alt="x" onError={onError} />);
    fireEvent.error(screen.getByAltText('x'));
    expect(onError).toHaveBeenCalled();
    // Placeholder visible regardless.
    expect(screen.getByText(/Syncing/i)).toBeTruthy();
  });

  // Uniquely catches a caller flagging "missing" when only the thumbnail failed (#14428).
  it('tells the caller only when the last fallback fails, not when a thumbnail falls back', () => {
    const onError = vi.fn();
    render(<MediaImage thumbnail src="/data/images/x.png" alt="x" onError={onError} />);
    fireEvent.error(screen.getByAltText('x'));
    expect(onError).not.toHaveBeenCalled();
    fireEvent.error(screen.getByAltText('x'));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('tells the caller nothing when the poster fails but its fallback video is still loading', () => {
    const onError = vi.fn();
    render(<MediaImage src="/data/images/x.png" fallbackVideoSrc="/data/videos/x.mp4" alt="x" onError={onError} />);
    fireEvent.error(screen.getByAltText('x'));
    expect(onError).not.toHaveBeenCalled();
    fireEvent.error(screen.getByLabelText('x'));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('defaults decoding="async" and shares one socket listener only across errored images', () => {
    render(
      <>
        <MediaImage src="/data/images/a.png" alt="img-a" />
        <MediaImage src="/data/images/b.png" alt="img-b" />
      </>
    );
    expect(screen.getByAltText('img-a').getAttribute('decoding')).toBe('async');
    // Healthy images attach zero peerSync:asset-arrived listeners.
    expect(socketHandlers.get('peerSync:asset-arrived')?.size ?? 0).toBe(0);

    fireEvent.error(screen.getByAltText('img-a'));
    fireEvent.error(screen.getByAltText('img-b'));
    // Multiple errored images share a single module-level socket listener.
    expect(socketHandlers.get('peerSync:asset-arrived')?.size).toBe(1);
  });
});
