import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { readVideoGenIncoming, useVideoGenUrlPrefill } from './useVideoGenUrlPrefill';

const group = () => new Proxy({}, { get: (target, key) => (key in target ? target[key] : (target[key] = vi.fn())) });

// Field state stubbed as setter spies; only the size setters matter to these assertions.
const fieldsWithSpies = () => {
  const sampler = group();
  sampler.sizeManuallySetRef = { current: false };
  const conditioning = group();
  conditioning.audioHandoffRef = { current: null };
  return { prompt: group(), model: group(), sampler, frames: group(), conditioning };
};

const prefillSize = (query) => {
  const searchParams = new URLSearchParams(query);
  const fields = fieldsWithSpies();
  renderHook(() => useVideoGenUrlPrefill({
    searchParams,
    setSearchParams: vi.fn(),
    incoming: readVideoGenIncoming(searchParams),
    fields,
    models: [],
    modelId: null,
    availableLoras: [],
  }));
  return { width: fields.sampler.setWidth, height: fields.sampler.setHeight };
};

describe('useVideoGenUrlPrefill frame size', () => {
  it('prefills the size from width/height links', () => {
    const { width, height } = prefillSize('width=1024&height=576');
    expect(width).toHaveBeenCalledWith(1024);
    expect(height).toHaveBeenCalledWith(576);
  });

  it('still prefills the size from older w/h links', () => {
    const { width, height } = prefillSize('w=768&h=512');
    expect(width).toHaveBeenCalledWith(768);
    expect(height).toHaveBeenCalledWith(512);
  });
});
