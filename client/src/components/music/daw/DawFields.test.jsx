import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CommitNumber, CommitSlider, CommitText } from './DawFields';

/** Types into the field in the same turn it reaches the page, before React has run the mount's passive effects. */
const editOnInsert = (element, text) => new Promise((resolve) => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const observer = new MutationObserver(() => {
    const input = host.querySelector('input');
    if (!input) return;
    observer.disconnect();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    setTimeout(() => resolve({ input, root, host }), 20);
  });
  observer.observe(host, { childList: true, subtree: true });
  root.render(element);
});

describe('DAW commit fields', () => {
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  afterEach(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment; });

  // act() would flush the effects first and hide the ordering.
  it.each([
    ['number', <CommitNumber key="n" id="bpm" label="BPM" value={120} onCommit={() => {}} />, ''],
    ['text', <CommitText key="t" id="title" label="Project" value="Night drive" onCommit={() => {}} />, ''],
  ])('keeps a %s edit made as soon as the field appears', async (_kind, element, typed) => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    const { input, root, host } = await editOnInsert(element, typed);
    expect(input.value).toBe(typed);
    root.unmount();
    host.remove();
  });
});

describe('CommitSlider double-click reset', () => {
  afterEach(cleanup);

  it('resets to defaultValue on double-click and commits once', () => {
    const onCommit = vi.fn();
    const onPreview = vi.fn();
    render(<CommitSlider label="Lead level" value={-6} defaultValue={0} min={-60} max={12} step={0.5} onPreview={onPreview} onCommit={onCommit} />);
    const slider = screen.getByRole('slider', { name: 'Lead level' });
    fireEvent.doubleClick(slider);
    expect(onPreview).toHaveBeenCalledWith(0);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(0);
  });

  it('does nothing on double-click when defaultValue is omitted or already equal', () => {
    const onCommit = vi.fn();
    const { rerender } = render(<CommitSlider label="Lead pan" value={0.5} min={-1} max={1} step={0.05} onCommit={onCommit} />);
    fireEvent.doubleClick(screen.getByRole('slider', { name: 'Lead pan' }));
    expect(onCommit).not.toHaveBeenCalled();

    rerender(<CommitSlider label="Lead pan" value={0} defaultValue={0} min={-1} max={1} step={0.05} onCommit={onCommit} />);
    fireEvent.doubleClick(screen.getByRole('slider', { name: 'Lead pan' }));
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe('ApplyCodeButton platform shortcut label', () => {
  afterEach(() => {
    cleanup();
    vi.doUnmock('../../../lib/platform.js');
    vi.resetModules();
  });

  it.each([
    ['non-Mac', { isMac: false, modKey: 'Ctrl' }, 'Apply (Ctrl+↵)'],
    ['Mac', { isMac: true, modKey: '⌘' }, 'Apply (⌘+↵)'],
  ])('renders %s shortcut hint from platform.js', async (_label, platformMock, expectedText) => {
    vi.resetModules();
    vi.doMock('../../../lib/platform.js', () => platformMock);
    const { ApplyCodeButton } = await import('./DawFields.jsx');
    render(<ApplyCodeButton dirty onApply={() => {}} />);
    expect(screen.getByRole('button', { name: expectedText })).toBeInTheDocument();
  });
});
