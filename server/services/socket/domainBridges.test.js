import { describe, expect, it, vi } from 'vitest';
import { errorEvents, sendErrorResponse, ServerError } from '../../lib/errorHandler.js';
import { setupErrorBridge } from './domainBridges.js';
import { genEvtPrefix } from './mediaGenBridge.js';

describe('genEvtPrefix', () => {
  it('maps image, video, audio, and derived video jobs and skips training', () => {
    expect(genEvtPrefix({ kind: 'image' })).toBe('image-gen');
    expect(genEvtPrefix({ kind: 'video' })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'audio' })).toBe('audio-gen');
    expect(genEvtPrefix({ kind: 'video-upscale', params: { musicVideo: { sceneId: 'sc-1' } } })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'video-erase', params: { musicVideo: { sceneId: 'sc-2' } } })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'video-upscale', params: {} })).toBe('video-gen');
    expect(genEvtPrefix({ kind: 'training' })).toBeNull();
  });
});

describe('setupErrorBridge silent notification suppression', () => {
  const makeIo = () => {
    const emit = vi.fn();
    return { emit, to: vi.fn(() => ({ emit })) };
  };
  const makeRes = () => {
    const res = { headersSent: false };
    res.status = vi.fn(() => res);
    res.json = vi.fn(() => res);
    return res;
  };

  it('delivers a silent recoverable AI_PROVIDER_EXECUTION_FAILED error to internal listeners with sanitized context without emitting error:occurred or error:notified', () => {
    const subscribers = { broadcast: vi.fn() };
    const internalListener = vi.fn();
    const teardownBridge = setupErrorBridge(subscribers);
    errorEvents.on('error', internalListener);
    try {
      const io = makeIo();
      const res = makeRes();
      sendErrorResponse(
        res,
        new ServerError('Provider CLI failed', {
          status: 500,
          code: 'AI_PROVIDER_EXECUTION_FAILED',
          severity: 'error',
          context: { provider: 'claude', model: 'opus', apiKey: 'sk-secret' },
        }),
        { io, silent: true },
      );

      expect(res.status).toHaveBeenCalledWith(500);
      expect(internalListener).toHaveBeenCalledTimes(1);
      expect(internalListener).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'AI_PROVIDER_EXECUTION_FAILED',
          message: 'Provider CLI failed',
        }),
        { provider: 'claude', model: 'opus' },
        { silent: true },
      );
      expect(io.emit).not.toHaveBeenCalled();
      expect(subscribers.broadcast).not.toHaveBeenCalled();
    } finally {
      errorEvents.off('error', internalListener);
      teardownBridge();
    }
  });

  it('still broadcasts error:occurred, system:critical-error, and error:notified for critical errors on silent requests', () => {
    const subscribers = { broadcast: vi.fn() };
    const internalListener = vi.fn();
    const teardownBridge = setupErrorBridge(subscribers);
    errorEvents.on('error', internalListener);
    try {
      const io = makeIo();
      const res = makeRes();
      sendErrorResponse(
        res,
        new ServerError('Fatal database corruption', {
          status: 500,
          code: 'INTERNAL_ERROR',
          severity: 'critical',
        }),
        { io, silent: true },
      );

      expect(internalListener).toHaveBeenCalledTimes(1);
      expect(io.emit).toHaveBeenCalledWith('error:occurred', expect.objectContaining({ severity: 'critical' }));
      expect(io.emit).toHaveBeenCalledWith('system:critical-error', expect.objectContaining({ message: 'Fatal database corruption' }));
      expect(subscribers.broadcast).toHaveBeenCalledWith(
        'errors',
        'error:notified',
        expect.objectContaining({ severity: 'critical', message: 'Fatal database corruption' }),
      );
    } finally {
      errorEvents.off('error', internalListener);
      teardownBridge();
    }
  });
});
