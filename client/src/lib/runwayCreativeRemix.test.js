import { describe, expect, it } from 'vitest';
import { parseRunwayCreativeRemix, runwayCreativeModelOf, runwayCreativeRemixForm, runwayCreativeRemixPath } from './runwayCreativeRemix.js';

describe('Runway Creative remix routing', () => {
  it('recognises only Runway Creative model ids', () => {
    expect(runwayCreativeModelOf({ modelId: 'runway-creative:gen-4.5' })).toBe('gen-4.5');
    expect(runwayCreativeModelOf({ raw: { modelId: 'runway-creative:gen-4.5' } })).toBe('gen-4.5');
    expect(runwayCreativeModelOf({ modelId: 'runway-creative:' })).toBeNull();
    expect(runwayCreativeModelOf({ modelId: 'gen4_image', model: 'runway-creative:x' })).toBeNull();
    expect(runwayCreativeModelOf(null)).toBeNull();
  });

  it('builds a path from the history id or filename and refuses items it cannot address', () => {
    expect(runwayCreativeRemixPath({ kind: 'video', id: 'v1', modelId: 'runway-creative:m' })).toBe('/media/video?backend=runway&remix=video:v1');
    expect(runwayCreativeRemixPath({ kind: 'image', filename: 'a b.png', modelId: 'runway-creative:m' })).toBe('/media/video?backend=runway&remix=image:a%20b.png');
    expect(runwayCreativeRemixPath({ kind: 'video', modelId: 'runway-creative:m' })).toBeNull();
    expect(runwayCreativeRemixPath({ kind: 'video', id: 'v1', modelId: 'ltx2' })).toBeNull();
  });

  it('parses a remix param strictly', () => {
    expect(parseRunwayCreativeRemix('video:v1')).toEqual({ kind: 'video', ref: 'v1' });
    expect(parseRunwayCreativeRemix('image:x.png')).toEqual({ kind: 'image', ref: 'x.png' });
    for (const bad of [null, '', 'video', 'video:', 'audio:v1', ':v1']) expect(parseRunwayCreativeRemix(bad)).toBeNull();
  });
});

describe('runwayCreativeRemixForm', () => {
  const models = { video: [{ id: 'm' }], image: [{ id: 'i' }] };

  it('keeps an offered model and reports a withdrawn one', () => {
    expect(runwayCreativeRemixForm('video', { modelId: 'runway-creative:m', prompt: 'p' }, models)).toMatchObject({ model: 'm', modelGone: false });
    expect(runwayCreativeRemixForm('video', { modelId: 'runway-creative:old', prompt: 'p' }, models)).toMatchObject({ model: '', modelGone: true });
    expect(runwayCreativeRemixForm('video', { modelId: 'runway-creative:i', prompt: 'p' }, models)).toMatchObject({ model: '', modelGone: true });
  });

  it('never fills a field the record lacks and skips the no-prompt placeholder', () => {
    expect(runwayCreativeRemixForm('image', { prompt: '(no prompt)', model: 'i' }, models)).toEqual({
      kind: 'image', model: 'i', modelGone: false, prompt: '', ratio: '', videoRatio: '', resolution: '', duration: '',
      audio: false, startFrame: null, endFrame: null, stills: [],
    });
  });
});
