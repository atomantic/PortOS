import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const captured = vi.hoisted(() => ({
  queueProps: null,
  runtime: null,
}));

vi.mock('../components/imageGen/useImageGenPageRuntime', () => ({
  useImageGenPageRuntime: () => captured.runtime,
}));
vi.mock('../components/imageGen/ImageGenHeader', () => ({ default: () => null }));
vi.mock('../components/imageGen/ImageGenWorkspace', () => ({ default: () => null }));
vi.mock('../components/imageGen/ImageGenGallerySections', () => ({ default: () => null }));
vi.mock('../components/imageGen/ImageGenOverlays', () => ({ default: () => null }));
vi.mock('../components/media/MediaJobsQueue', () => ({
  default: (props) => {
    captured.queueProps = props;
    return null;
  },
}));

import ImageGen from './ImageGen.jsx';

const makeRuntime = (generating) => ({
  form: {},
  backend: {},
  generation: { generating },
  gallery: { view: {}, cards: { handleSendToVideo: vi.fn() }, overlay: {}, picker: {} },
  header: { status: {}, backends: {}, remix: {}, actions: {} },
  settings: {},
  runtimeInstall: {},
  continuityShot: null,
  onContinuityChange: vi.fn(),
});

describe('ImageGen — MediaJobsQueue practiceOffer deduplication', () => {
  beforeEach(() => {
    captured.queueProps = null;
  });

  it('passes practiceOffer={false} to MediaJobsQueue while generation.generating is true', () => {
    captured.runtime = makeRuntime(true);
    render(<MemoryRouter><ImageGen /></MemoryRouter>);
    expect(captured.queueProps).toEqual(expect.objectContaining({ kind: 'image', practiceOffer: false }));
  });

  it('passes practiceOffer={true} to MediaJobsQueue when generation.generating is false', () => {
    captured.runtime = makeRuntime(false);
    render(<MemoryRouter><ImageGen /></MemoryRouter>);
    expect(captured.queueProps).toEqual(expect.objectContaining({ kind: 'image', practiceOffer: true }));
  });
});
