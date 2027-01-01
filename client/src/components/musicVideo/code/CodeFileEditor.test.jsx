import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setCodeDraft } from './codeDrafts.js';

vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getMusicVideoShotCodeFile: vi.fn(),
  saveMusicVideoShotCodeFile: vi.fn(),
}));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const { default: CodeFileEditor } = await import('./CodeFileEditor.jsx');
const calls = await import('../../../services/apiMusicVideo.js');

const FILE = { path: 'scenes/s1/shot.py', bytes: 32, revision: '1' };
const SOURCE = 'def draw():\n    seed = 1\n    return seed';

beforeEach(() => {
  vi.clearAllMocks();
  setCodeDraft('mv-example', FILE.path, null);
  calls.getMusicVideoShotCodeFile.mockResolvedValue({ ...FILE, content: SOURCE, unreadable: null });
  calls.saveMusicVideoShotCodeFile.mockResolvedValue({ file: { ...FILE, revision: '2' } });
});

describe('CodeFileEditor', () => {
  it('renders aligned line numbers, syncs gutter scroll, and supports jump-to-line', async () => {
    render(<CodeFileEditor projectId="mv-example" file={FILE} />);
    const editor = await screen.findByRole('textbox', { name: FILE.path });
    const gutter = screen.getByTestId('code-line-gutter');
    expect(gutter.textContent).toBe('123');

    editor.scrollTop = 40;
    fireEvent.scroll(editor);
    expect(gutter.scrollTop).toBe(40);

    fireEvent.change(screen.getByLabelText('Go to line'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(editor.selectionStart).toBe(12);
    expect(editor.selectionEnd).toBe(24);
  });

  it('jumps to a requested targetLine automatically once loaded', async () => {
    render(<CodeFileEditor projectId="mv-example" file={FILE} targetLine={{ line: 3, seq: 1 }} />);
    const editor = await screen.findByRole('textbox', { name: FILE.path });
    // The jump runs in an effect after the textbox mounts, so `findByRole` can return before it.
    await waitFor(() => expect(editor.selectionStart).toBe(25));
    expect(editor.selectionEnd).toBe(40);
  });

  it('indents with Tab, outdents with Shift+Tab, and allows Escape then Tab to leave', async () => {
    render(<CodeFileEditor projectId="mv-example" file={FILE} />);
    const editor = await screen.findByRole('textbox', { name: FILE.path });
    editor.setSelectionRange(0, 0);

    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { editor.dispatchEvent(tabEvent); });
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(editor).toHaveValue(`    ${SOURCE}`);

    editor.setSelectionRange(4, 4);
    const shiftTabEvent = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    act(() => { editor.dispatchEvent(shiftTabEvent); });
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(editor).toHaveValue(SOURCE);

    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { editor.dispatchEvent(escEvent); });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(screen.getByText(/Press Tab now to leave editor/)).toBeInTheDocument();

    const leaveTabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { editor.dispatchEvent(leaveTabEvent); });
    expect(leaveTabEvent.defaultPrevented).toBe(false);
  });

  it('preserves Enter auto-indent and Cmd/Ctrl+S save', async () => {
    render(<CodeFileEditor projectId="mv-example" file={FILE} />);
    const editor = await screen.findByRole('textbox', { name: FILE.path });
    editor.setSelectionRange(11, 11);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.value).toBe('def draw():\n    \n    seed = 1\n    return seed');

    await act(async () => { fireEvent.keyDown(editor, { key: 's', ctrlKey: true }); });
    expect(calls.saveMusicVideoShotCodeFile).toHaveBeenCalledWith(
      'mv-example',
      { path: FILE.path, content: 'def draw():\n    \n    seed = 1\n    return seed', baseRevision: '1' },
      { silent: true },
    );
  });
});
