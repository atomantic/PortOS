import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import useBaselineDraft from './useBaselineDraft';

const stored = { name: 'Old name', text: 'Old text', quantity: 5 };
const mount = () => renderHook((baseline) => useBaselineDraft(baseline), { initialProps: stored });

describe('useBaselineDraft', () => {
  it('takes new stored values field by field and keeps the edited ones', () => {
    const { result, rerender } = mount();
    // A number box holds "5" for a stored 5, which is not an edit.
    act(() => result.current.setDraft((d) => ({ ...d, text: 'Typed', quantity: '5' })));

    rerender({ name: 'New name', text: 'Stored text', quantity: 7 });

    expect(result.current.draft).toEqual({ name: 'New name', text: 'Typed', quantity: 7 });
  });

  it('keeps fields typed during a save and takes the saved values for the rest', async () => {
    const { result, rerender } = mount();
    act(() => result.current.setDraft((d) => ({ ...d, name: ' Sent ' })));
    let finish;
    let saving;
    act(() => { saving = result.current.save(() => new Promise((resolve) => { finish = resolve; })); });
    act(() => result.current.setDraft((d) => ({ ...d, text: 'Typed mid-save' })));

    await act(async () => {
      // The caller applies the response to its record as the save resolves.
      const saved = { name: 'Sent', text: 'Old text', quantity: 6 };
      rerender(saved);
      finish(saved);
      await saving;
    });

    expect(result.current.draft).toEqual({ name: 'Sent', text: 'Typed mid-save', quantity: 6 });
  });
});
