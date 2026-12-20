import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useSceneBatch from './useSceneBatch.js';

describe('useSceneBatch', () => {
  it('counts down the scenes whose kickoff has not answered yet and never goes negative', () => {
    const { result } = renderHook(() => useSceneBatch());
    expect(result.current.pending).toBe(0);
    act(() => result.current.begin(3));
    expect(result.current.pending).toBe(3);
    act(() => { result.current.submitted(); result.current.submitted(); });
    expect(result.current.pending).toBe(1);
    act(() => { result.current.submitted(); result.current.submitted(); });
    expect(result.current.pending).toBe(0);
  });

  it('a new batch replaces the count of the last one', () => {
    const { result } = renderHook(() => useSceneBatch());
    act(() => result.current.begin(5));
    act(() => result.current.begin(2));
    expect(result.current.pending).toBe(2);
  });
});
