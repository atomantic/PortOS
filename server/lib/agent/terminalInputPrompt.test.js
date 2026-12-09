import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInputPromptWatcher, screenAwaitsInput } from './terminalInputPrompt.js';

describe('screenAwaitsInput', () => {
  it.each([
    ['a tool permission dialog', 'Bash(npm test)\nDo you want to proceed?\n❯ 1. Yes\n  2. No'],
    ['a file write dialog', 'Do you want to create page.html?\n❯ 1. Yes\n  3. No'],
    ['a selection menu', 'Which layout?\n❯ 1. Grid\n  2. List\nEnter to select · ↑/↓ to navigate · Esc to cancel'],
    ['a yes/no prompt', 'Overwrite existing file? [y/N]'],
    ['a command approval', 'Would you like to run the following command?\n  rm -rf build'],
  ])('flags %s', (_name, screen) => {
    expect(screenAwaitsInput(screen)).toBe(true);
  });

  it('leaves ordinary output and old dialogs unflagged', () => {
    expect(screenAwaitsInput('Writing page.html… done\n> ')).toBe(false);
    expect(screenAwaitsInput(`Do you want to proceed?\n${'x'.repeat(2500)}`)).toBe(false);
    expect(screenAwaitsInput('')).toBe(false);
  });
});

describe('createInputPromptWatcher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('flags a dialog once the screen goes quiet and clears on the next output', () => {
    const onChange = vi.fn();
    const watcher = createInputPromptWatcher({ quietMs: 1000, onChange });
    watcher.observe('\x1b[1mDo you want to\x1b[0m proceed?\r\n❯ 1. Yes\r\n  2. No');
    vi.advanceTimersByTime(999);
    expect(watcher.awaiting()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(watcher.awaiting()).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(true);

    watcher.observe('Running…');
    expect(watcher.awaiting()).toBe(false);
    expect(onChange).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('ignores a dialog answered before the screen goes quiet', () => {
    const onChange = vi.fn();
    const watcher = createInputPromptWatcher({ quietMs: 1000, onChange });
    watcher.observe('Do you want to proceed?\n❯ 1. Yes\n  2. No');
    vi.advanceTimersByTime(500);
    watcher.observe(`\n${'working '.repeat(300)}`);
    vi.advanceTimersByTime(1000);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('drops a dialog that a repaint wiped before the screen went quiet', () => {
    const onChange = vi.fn();
    for (const wipe of ['\x1b[2J\x1b[H', '\x1b[2K\x1b[1A\x1b[2K\x1b[G']) {
      const watcher = createInputPromptWatcher({ quietMs: 1000, onChange });
      watcher.observe('Do you want to proceed?\n❯ 1. Yes\n  2. No');
      vi.advanceTimersByTime(500);
      watcher.observe(`${wipe}Running tests…`);
      vi.advanceTimersByTime(1000);
      expect(watcher.awaiting()).toBe(false);
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it('flags a dialog painted after a repaint in the same chunk', () => {
    const watcher = createInputPromptWatcher({ quietMs: 1000 });
    watcher.observe('Running tests…');
    watcher.observe('\x1b[2K\x1b[1A\x1b[2KDo you want to proceed?\n❯ 1. Yes\n  2. No');
    vi.advanceTimersByTime(1000);
    expect(watcher.awaiting()).toBe(true);
  });

  it('does not fire after dispose', () => {
    const onChange = vi.fn();
    const watcher = createInputPromptWatcher({ quietMs: 1000, onChange });
    watcher.observe('Continue? (y/n)');
    watcher.dispose();
    vi.advanceTimersByTime(2000);
    expect(onChange).not.toHaveBeenCalled();
  });
});
