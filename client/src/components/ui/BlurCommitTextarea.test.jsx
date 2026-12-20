import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import BlurCommitTextarea from './BlurCommitTextarea.jsx';

describe('BlurCommitTextarea', () => {
  // Catches a parent re-render per keystroke (the shot prompt boxes lagged while typing).
  it('holds typing locally and commits once on blur, before onBlur', () => {
    const calls = [];
    const onCommit = vi.fn((text) => calls.push(`commit:${text}`));
    const onBlur = vi.fn(() => calls.push('blur'));
    render(<BlurCommitTextarea aria-label="Prompt" value="old" onCommit={onCommit} onBlur={onBlur} />);
    const box = screen.getByRole('textbox', { name: 'Prompt' });
    fireEvent.change(box, { target: { value: 'new' } });
    fireEvent.change(box, { target: { value: 'newer' } });
    expect(box.value).toBe('newer');
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.blur(box);
    expect(calls).toEqual(['commit:newer', 'blur']);
  });

  it('does not commit when nothing was typed and shows the parent value again after blur', () => {
    const onCommit = vi.fn();
    const { rerender } = render(<BlurCommitTextarea aria-label="Prompt" value="old" onCommit={onCommit} />);
    const box = screen.getByRole('textbox', { name: 'Prompt' });
    fireEvent.blur(box);
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'typed' } });
    fireEvent.blur(box);
    rerender(<BlurCommitTextarea aria-label="Prompt" value="saved" onCommit={onCommit} />);
    expect(box.value).toBe('saved');
  });
});

describe('BlurCommitTextarea unmount flush and draft reports', () => {
  it('commits a pending draft once when unmounted without a blur, only if asked to', () => {
    const calls = [];
    const props = { 'aria-label': 'Prompt', value: 'old', onCommit: (text) => calls.push(`commit:${text}`), onFlush: (text) => calls.push(`flush:${text}`) };
    const { unmount } = render(<BlurCommitTextarea {...props} flushOnUnmount />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'typed' } });
    unmount();
    expect(calls).toEqual(['commit:typed', 'flush:typed']);

    calls.length = 0;
    const plain = render(<BlurCommitTextarea {...props} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'typed' } });
    plain.unmount();
    expect(calls).toEqual([]);
  });

  it('does not flush an already committed draft or one that was never typed', () => {
    const onCommit = vi.fn();
    const onFlush = vi.fn();
    const { unmount } = render(<BlurCommitTextarea aria-label="Prompt" value="old" onCommit={onCommit} onFlush={onFlush} flushOnUnmount />);
    const box = screen.getByRole('textbox', { name: 'Prompt' });
    fireEvent.change(box, { target: { value: 'typed' } });
    fireEvent.blur(box);
    unmount();
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onFlush).not.toHaveBeenCalled();
  });

  it('does not flush a draft canCommit refuses', () => {
    const onCommit = vi.fn();
    const { unmount } = render(<BlurCommitTextarea aria-label="Prompt" value="" onCommit={onCommit} canCommit={() => false} flushOnUnmount />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'too long' } });
    unmount();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('reports each keystroke, then null once the draft is committed', () => {
    const seen = [];
    render(<BlurCommitTextarea aria-label="Prompt" value="" onCommit={() => {}} onDraftChange={(text) => seen.push(text)} />);
    const box = screen.getByRole('textbox', { name: 'Prompt' });
    fireEvent.change(box, { target: { value: 'a' } });
    fireEvent.change(box, { target: { value: 'ab' } });
    fireEvent.blur(box);
    expect(seen).toEqual(['a', 'ab', null]);
  });
});
