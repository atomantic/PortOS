import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What the copy looks like is for FilmStageBrightness.browser.test.js. Here: which browser and clip gets one, and that no
// copied frame stays open.
describe('copyVideoFrame', () => {
  let frames;
  let loseDevice;
  let requestAdapter;
  const video = { videoWidth: 640, videoHeight: 360 };
  const anything = () => new Proxy(() => {}, { get: (_target, key) => (key === 'then' ? undefined : anything()), apply: () => anything() });

  beforeEach(() => {
    vi.resetModules();
    frames = [];
    requestAdapter = vi.fn(async () => ({
      requestDevice: async () => ({
        limits: { maxTextureDimension2D: 8192 },
        lost: new Promise((resolve) => { loseDevice = resolve; }),
        createShaderModule: anything(), createRenderPipelineAsync: async () => anything(), createSampler: anything(),
        createCommandEncoder: anything(), createBindGroup: anything(), importExternalTexture: anything(), queue: anything(),
      }),
    }));
    vi.stubGlobal('navigator', {
      userAgentData: { brands: [{ brand: 'Chromium', version: '159' }] },
      gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' },
    });
    vi.stubGlobal('OffscreenCanvas', class { getContext = anything(); });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const load = async ({ transfer = 'bt709' } = {}) => {
    vi.stubGlobal('VideoFrame', class {
      colorSpace = { transfer };
      close = vi.fn();
      constructor() { frames.push(this); }
    });
    const copies = await import('./videoFrameCopy.js');
    copies.prepareVideoFrameCopies();
    return copies;
  };

  it('copies at the size of the clip once it is ready, and closes the frame', async () => {
    const { copyVideoFrame, copiesVideoFrames } = await load();
    expect(copyVideoFrame(video)).toBeNull();
    await vi.waitFor(() => expect(copiesVideoFrames()).toBe(true));
    expect(copyVideoFrame(video)).toMatchObject({ width: 640, height: 360 });
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
    expect(frames[0].close).toHaveBeenCalledTimes(1);
  });

  it('leaves an HDR clip to drawImage, and closes its frame too', async () => {
    const { copyVideoFrame, copiesVideoFrames } = await load({ transfer: 'hlg' });
    await vi.waitFor(() => expect(copiesVideoFrames()).toBe(true));
    expect(copyVideoFrame(video)).toBeNull();
    expect(frames[0].close).toHaveBeenCalledTimes(1);
  });

  it('leaves Safari, whose WebGPU copy is the dark one, to drawImage', async () => {
    navigator.userAgentData = undefined;
    const { copyVideoFrame } = await load();
    expect(copyVideoFrame(video)).toBeNull();
    expect(requestAdapter).not.toHaveBeenCalled();
  });

  it('asks for another device after the browser took it away', async () => {
    const { copyVideoFrame, copiesVideoFrames } = await load();
    await vi.waitFor(() => expect(copiesVideoFrames()).toBe(true));
    loseDevice();
    await vi.waitFor(() => expect(copiesVideoFrames()).toBe(false));
    expect(copyVideoFrame(video)).toBeNull();
    await vi.waitFor(() => expect(copiesVideoFrames()).toBe(true));
    expect(copyVideoFrame(video)).not.toBeNull();
  });
});
