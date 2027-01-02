import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useGenerationDraft } from './useGenerationDraft';

const form = (prompt, extra = {}) => ({
  prompt, negativePrompt: '', mode: '', sourceImage: '', lastImage: '', referenceImages: [], uploads: 0, ...extra,
});
const open = (query = '') => renderHook(() => useGenerationDraft('video', { searchParams: new URLSearchParams(query) }));

describe('useGenerationDraft', () => {
  it('returns each window its own text after a reload, and Start empty spares the other window', () => {
    const first = open();
    act(() => first.result.current.keep(form('first window')));
    const firstSession = sessionStorage.getItem('portos:generationDraft:video');

    sessionStorage.clear();
    const second = open();
    act(() => second.result.current.keep(form('second window')));

    sessionStorage.setItem('portos:generationDraft:video', firstSession);
    const reloaded = open();
    expect(reloaded.result.current.restored.prompt).toBe('first window');

    act(() => reloaded.result.current.clear());
    expect(open().result.current.restored).toBeNull();
    sessionStorage.clear();
    expect(open().result.current.restored.prompt).toBe('second window');
  });

  it('reports uploads it could not keep', () => {
    const first = open();
    act(() => first.result.current.keep(form('', { uploads: 2 })));
    expect(open().result.current.notice).toEqual({ uploads: 2 });
  });

  it('does not let a handoff without text replace the draft', () => {
    const first = open();
    act(() => first.result.current.keep(form('typed')));
    const handoff = open('lora=example.safetensors');
    act(() => handoff.result.current.keep(form('', { sourceImage: 'example.png' })));
    expect(JSON.parse(localStorage.getItem('portos:generationDraft:video')).prompt).toBe('typed');
  });
});
