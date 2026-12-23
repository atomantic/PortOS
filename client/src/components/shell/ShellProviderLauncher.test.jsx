import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { saveExecutionOptionSelection } from '../../services/apiProviders.js';

vi.mock('../../services/apiProviders.js', () => ({ saveExecutionOptionSelection: vi.fn() }));
vi.mock('../../services/apiCore.js', () => ({ request: vi.fn().mockResolvedValue({ options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }] }) }));

import ShellProviderLauncher, { launchableProviders } from './ShellProviderLauncher';

const tui = (overrides = {}) => ({
  id: 'claude-code-tui',
  name: 'Claude Code TUI',
  type: 'tui',
  enabled: true,
  tuiCommandLine: 'claude --dangerously-skip-permissions',
  ...overrides,
});

const open = (props = {}) => {
  const onLaunch = vi.fn();
  render(<ShellProviderLauncher providers={[tui()]} onLaunch={onLaunch} {...props} />);
  fireEvent.click(screen.getByLabelText('Launch an AI CLI'));
  return onLaunch;
};

describe('launchableProviders', () => {
  it('keeps only enabled TUI providers the server resolved a command line for', () => {
    const ids = launchableProviders([
      tui({ id: 'a' }),
      tui({ id: 'disabled', enabled: false }),
      // A CLI provider's args are headless (`--print`) — it has no interactive
      // form, and the server gives it no tuiCommandLine.
      { id: 'claude-code', name: 'Claude Code CLI', type: 'cli', enabled: true },
      { id: 'ollama', name: 'Ollama', type: 'api', enabled: true },
      // A TUI whose command the server could not resolve is not launchable.
      tui({ id: 'unresolved', tuiCommandLine: undefined }),
    ]).map((p) => p.id);
    expect(ids).toEqual(['a']);
  });

  it('sorts by display name so the list is stable as providers toggle', () => {
    const ids = launchableProviders([
      tui({ id: 'z', name: 'Zed TUI' }),
      tui({ id: 'a', name: 'Antigravity TUI' }),
      tui({ id: 'm', name: 'MTPLX TUI' }),
    ]).map((p) => p.id);
    expect(ids).toEqual(['a', 'm', 'z']);
  });

  it('tolerates a missing provider list', () => {
    expect(launchableProviders(undefined)).toEqual([]);
  });
});

describe('ShellProviderLauncher', () => {
  it('launches by provider ID, never by typing the command line', () => {
    const onLaunch = open();
    fireEvent.click(screen.getByText('Claude Code TUI'));
    // The ID is the whole point: the server pairs it with the provider's env.
    expect(onLaunch).toHaveBeenCalledWith('claude-code-tui');
  });

  it('launches the saved configuration when its selection is still current', async () => {
    const provider = tui({ executionOptionKeys: ['serviceTier'] });
    saveExecutionOptionSelection.mockResolvedValueOnce({ ...provider, id: 'saved-fast', executionSelectionOptions: { serviceTier: 'fast' } });
    const onLaunch = open({ providers: [provider] });
    fireEvent.click(screen.getByLabelText('Execution options for Claude Code TUI'));
    await screen.findByRole('option', { name: 'Fast' });
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: 'fast' } });
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Launch selected configuration' }));
    expect(onLaunch).toHaveBeenCalledWith('saved-fast');
  });

  it.each(['switch provider', 'close and reopen'])('ignores an earlier configuration save after %s', async (change) => {
    let finishSave;
    saveExecutionOptionSelection.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    const first = tui({ id: 'first', name: 'First', executionOptionKeys: ['serviceTier'] });
    const second = tui({ id: 'second', name: 'Second', executionOptionKeys: ['serviceTier'] });
    const onLaunch = open({ providers: [first, second] });
    fireEvent.click(screen.getByLabelText('Execution options for First'));
    await screen.findByRole('option', { name: 'Fast' });
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: 'fast' } });
    expect(screen.getByRole('button', { name: 'Launch selected configuration' })).toBeDisabled();

    if (change === 'close and reopen') {
      fireEvent.keyDown(window, { key: 'Escape' });
      fireEvent.click(screen.getByLabelText('Launch an AI CLI'));
    }
    const expected = change === 'switch provider' ? second : first;
    fireEvent.click(screen.getByLabelText(`Execution options for ${expected.name}`));
    await act(async () => { finishSave({ ...first, id: 'first-fast', executionSelectionOptions: { serviceTier: 'fast' } }); });

    fireEvent.click(screen.getByRole('button', { name: 'Launch selected configuration' }));
    expect(onLaunch).toHaveBeenCalledWith(expected.id);
  });

  it('shows the resolved command line so the user sees what will run', () => {
    open();
    expect(screen.getByText('claude --dangerously-skip-permissions')).toBeTruthy();
  });

  it('closes the menu after a launch', () => {
    open();
    fireEvent.click(screen.getByText('Claude Code TUI'));
    expect(screen.queryByText('Claude Code TUI')).toBeNull();
  });

  it('shows a retryable error, not the no-providers guidance, when the read failed', () => {
    const onRetry = vi.fn();
    render(<ShellProviderLauncher providers={[]} loadError={new Error('offline')} onRetry={onRetry} onLaunch={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('Launch an AI CLI'));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load AI providers — offline');
    expect(screen.queryByText(/No enabled TUI providers/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('points at the Providers page when nothing is enabled', () => {
    render(<ShellProviderLauncher providers={[tui({ enabled: false })]} onLaunch={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('Launch an AI CLI'));
    expect(screen.getByRole('status').textContent).toMatch(/No enabled TUI providers/);
  });

  it('flags a provider the server says cannot run here, but still offers it', () => {
    const onLaunch = open({ providers: [tui({ prerequisitesMet: false })] });
    expect(screen.getByText('setup')).toBeTruthy();
    fireEvent.click(screen.getByText('Claude Code TUI'));
    expect(onLaunch).toHaveBeenCalledWith('claude-code-tui');
  });

  it('offers no filter box for a short list', () => {
    open();
    expect(screen.queryByLabelText('Filter providers')).toBeNull();
  });

  // The host loads /api/providers lazily — a Shell visit that never opens this
  // menu must not pay for the biggest payload on the page.
  it('asks the host to load providers on open, not on mount', () => {
    const onOpen = vi.fn();
    render(<ShellProviderLauncher providers={[]} onLaunch={vi.fn()} onOpen={onOpen} loading />);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Launch an AI CLI'));
    expect(onOpen).toHaveBeenCalled();
    // An in-flight load reads as loading, not as "you have no providers".
    expect(screen.getByRole('status').textContent).toMatch(/Loading providers/);
    expect(screen.queryByText(/No enabled TUI providers/)).toBeNull();
  });

  it('filters a long list on name, id, or command line', () => {
    const many = [
      tui({ id: 'opencode-ollama-tui', name: 'OpenCode Ollama TUI', tuiCommandLine: 'opencode' }),
      tui({ id: 'codex-tui', name: 'Codex TUI', tuiCommandLine: 'codex --dangerously-bypass-approvals-and-sandbox' }),
      tui({ id: 'antigravity-tui', name: 'Antigravity TUI', tuiCommandLine: 'agy --dangerously-skip-permissions' }),
      tui({ id: 'grok-tui', name: 'Grok Build TUI', tuiCommandLine: 'grok' }),
      tui({ id: 'kimi-tui', name: 'Kimi Code TUI', tuiCommandLine: 'kimi --yolo' }),
      tui({ id: 'cursor-tui', name: 'Cursor Agent TUI', tuiCommandLine: 'cursor-agent --force' }),
    ];
    open({ providers: many });
    const filter = screen.getByLabelText('Filter providers');

    fireEvent.change(filter, { target: { value: 'ollama' } });
    expect(screen.getByText('OpenCode Ollama TUI')).toBeTruthy();
    expect(screen.queryByText('Codex TUI')).toBeNull();

    // Matches the command line, not just the display name — `agy` is how the
    // user knows Antigravity.
    fireEvent.change(filter, { target: { value: 'agy' } });
    expect(screen.getByText('Antigravity TUI')).toBeTruthy();
    expect(screen.queryByText('OpenCode Ollama TUI')).toBeNull();

    // Multi-word, any-order — the shared matcher, so this box behaves like
    // every other filter in the app.
    fireEvent.change(filter, { target: { value: 'tui opencode' } });
    expect(screen.getByText('OpenCode Ollama TUI')).toBeTruthy();
    expect(screen.queryByText('Codex TUI')).toBeNull();

    fireEvent.change(filter, { target: { value: 'nothing-matches' } });
    expect(screen.getByRole('status').textContent).toMatch(/No providers match/);
  });

  it('closes on Escape', () => {
    open();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Claude Code TUI')).toBeNull();
  });

  it("exposes popup state, moves focus into the panel, and returns it to the trigger on Escape", () => {
    open();
    const trigger = screen.getByRole("button", { name: "Launch an AI CLI", hidden: true });
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Launch an AI CLI" })).toHaveAttribute("aria-modal", "true");
    expect(document.activeElement).toBe(screen.getByText("Claude Code TUI").closest("button"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });
});
