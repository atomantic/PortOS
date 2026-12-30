import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import CosAgentPanel from './CosAgentPanel';
import { STATE_MESSAGES } from './constants';

vi.mock('./EventLog', () => ({
  default: () => <div data-testid="event-log" />,
}));

vi.mock('./CoSCharacter', () => ({
  default: () => <div data-testid="svg-avatar" />,
}));

vi.mock('./MiniCharacterCoSAvatar', () => ({
  default: ({ variant }) => <div data-testid="rigged-avatar" data-variant={variant} />,
}));

vi.mock('./TerminalCoSPanel', () => ({
  default: ({ running, paused }) => (
    <div data-testid="terminal-cos-panel" data-running={String(Boolean(running))} data-paused={String(Boolean(paused))} />
  ),
}));

describe('CosAgentPanel mobile disclosure', () => {
  it.each([false, true])('references mounted content with desktopCollapsed=%s', async (desktopCollapsed) => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{ status: { running: false }, agentState: 'idle', avatarStyle: 'svg' }}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed={desktopCollapsed}
          onToggleDesktop={vi.fn()}
        />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole('button', { name: /^Chief of Staff\b/i });
    expect(toggle).toHaveClass('min-h-[44px]');
    expect(toggle.querySelector('h1, h2, h3, h4, h5, h6')).toBeNull();
    const expectCollapsed = () => {
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      if (desktopCollapsed) {
        expect(toggle).not.toHaveAttribute('aria-controls');
        expect(document.getElementById('cos-agent-panel')).toBeNull();
      } else {
        expect(toggle).toHaveAttribute('aria-controls', 'cos-agent-panel');
        expect(document.getElementById('cos-agent-panel')).toBeInTheDocument();
      }
    };

    expectCollapsed();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', 'cos-agent-panel');
    expect(document.getElementById('cos-agent-panel')).toBeInTheDocument();

    await user.click(toggle);
    expectCollapsed();
  });
});

describe('CosAgentPanel StatusPill placement', () => {
  it('moves the generic status pill off the desktop collapse button corner', () => {
    render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{ status: { running: false }, agentState: 'coding', statusMessage: STATE_MESSAGES.coding, avatarStyle: 'svg' }}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed={false}
          onToggleDesktop={vi.fn()}
        />
      </MemoryRouter>,
    );

    const pill = screen.getByTitle(STATE_MESSAGES.coding);
    const collapse = screen.getByRole('button', { name: /Collapse Chief of Staff panel/ });
    // 320px rail: collapse button occupies x 268-312 (right-2 + 44px). Pill on cos-wide
    // is left-2 (8px) capped at 256px wide, so it ends at x 264. Classes encode that math.
    expect(pill).toHaveClass('cos-wide:left-2', 'cos-wide:right-auto', 'cos-wide:max-w-[calc(100%-4rem)]', 'cos-wide:truncate');
    expect(collapse).toHaveClass('absolute', 'top-2', 'right-2', 'min-w-[44px]');
    // The pill is absolute inside the content container; its 30px bottom edge must sit above
    // the "Digital Assistant" eyebrow, which starts at that container's padding-top.
    const container = pill.parentElement;
    expect(container).toHaveClass('cos-wide:pt-10', 'cos-wide:pb-6');
    expect(container).not.toHaveClass('cos-wide:py-6');
  });
});

describe('CosAgentPanel compact collapsed layout', () => {
  it('preserves compact four-stat grid and shared CosDaemonControls without mounting avatars or EventLog when desktopCollapsed is true', () => {
    const onToggleDesktop = vi.fn();
    const onRestoreDesktopFromMobile = vi.fn();
    const { container, rerender } = render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{
            status: { running: true, paused: false, stats: { tasksCompleted: 4 } },
            agentState: 'working',
            avatarStyle: 'svg',
            activeAgentCount: 1,
            pendingTaskCount: 2,
          }}
          activeTab="agents"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={onToggleDesktop}
          onRestoreDesktopFromMobile={onRestoreDesktopFromMobile}
        />
      </MemoryRouter>,
    );

    // Keeps the 0px wide-viewport rail placeholder alongside the cos-wide:hidden compact mobile panel.
    expect(container.firstElementChild).toHaveClass('hidden', 'cos-wide:block');
    const mobileWrapper = container.children[1];
    expect(mobileWrapper).toHaveClass('cos-wide:hidden');

    // No desktop-only controls, EventLog, or non-WebGL avatar mount while collapsed.
    expect(screen.queryByRole('button', { name: /Collapse Chief of Staff panel/ })).toBeNull();
    expect(screen.queryByTestId('event-log')).toBeNull();
    expect(screen.queryByTestId('svg-avatar')).toBeNull();

    // Compact header restore affordance sits outside MobilePanelToggle (no nested buttons).
    const toggle = screen.getByRole('button', { name: /^Chief of Staff\b/i });
    const restore = screen.getByRole('button', { name: 'Restore full Chief of Staff panel' });
    expect(toggle.contains(restore)).toBe(false);
    expect(toggle.querySelector('button')).toBeNull();
    expect(restore).toHaveClass('min-h-[44px]', 'min-w-[44px]');

    // Expanded compact panel preserves the four-stat grid (without Learning) and reuses shared CosDaemonControls.
    const panel = within(document.getElementById('cos-agent-panel'));
    expect(panel.getByRole('group', { name: 'Chief of Staff controls' })).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Pause Chief of Staff scheduling' })).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Stop Chief of Staff agent' })).toBeInTheDocument();
    expect(panel.getByRole('group', { name: 'Active: 1' })).toBeInTheDocument();
    expect(panel.getByRole('group', { name: 'Pending: 2' })).toBeInTheDocument();
    expect(panel.getByRole('group', { name: 'Done: 4' })).toBeInTheDocument();
    expect(panel.queryByRole('button', { name: /^Learning:/ })).toBeNull();

    // Rigged/WebGL avatar styles also never mount while desktopCollapsed is true.
    rerender(
      <MemoryRouter>
        <CosAgentPanel
          cos={{
            status: { running: true, paused: false, stats: {} },
            agentState: 'idle',
            avatarStyle: 'rigged-image3d-1',
            activeAgentCount: 0,
            pendingTaskCount: 0,
          }}
          activeTab="agents"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={onToggleDesktop}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('rigged-avatar')).toBeNull();
  });

  it('exposes Start/Pause/Resume/Stop, pending disable, and Restore outside the toggle button on initially collapsed Tasks with keyboard support', async () => {
    const user = userEvent.setup();
    const handleStart = vi.fn();
    const handlePause = vi.fn();
    const handleResume = vi.fn();
    const handleStop = vi.fn();
    const onToggleDesktop = vi.fn();
    const onRestoreDesktopFromMobile = vi.fn();

    const makeCos = (overrides) => ({
      status: { running: false, paused: false, stats: {} },
      agentState: 'idle',
      avatarStyle: 'rigged-image3d-1',
      pendingAction: null,
      handleStart,
      handlePause,
      handleResume,
      handleStop,
      ...overrides,
    });

    const { rerender } = render(
      <MemoryRouter>
        <CosAgentPanel
          cos={makeCos()}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={onToggleDesktop}
          onRestoreDesktopFromMobile={onRestoreDesktopFromMobile}
        />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole('button', { name: /^Chief of Staff\b/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('cos-agent-panel')).toBeNull();

    // Compact header Start and Restore are siblings outside the toggle button with 44x44 touch targets.
    const startBtn = screen.getByRole('button', { name: 'Start Chief of Staff agent' });
    const restoreBtn = screen.getByRole('button', { name: 'Restore full Chief of Staff panel' });
    expect(toggle.contains(startBtn)).toBe(false);
    expect(toggle.contains(restoreBtn)).toBe(false);
    expect(startBtn).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    expect(restoreBtn).toHaveClass('min-h-[44px]', 'min-w-[44px]');

    // Keyboard activation of Start and Restore works directly from collapsed header.
    startBtn.focus();
    await user.keyboard('{Enter}');
    expect(handleStart).toHaveBeenCalledTimes(1);

    restoreBtn.focus();
    await user.keyboard(' ');
    expect(onRestoreDesktopFromMobile).toHaveBeenCalledTimes(1);
    expect(onToggleDesktop).not.toHaveBeenCalled();

    // Running state exposes Pause and Stop outside the toggle button.
    rerender(
      <MemoryRouter>
        <CosAgentPanel
          cos={makeCos({ status: { running: true, paused: false, stats: {} } })}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={onToggleDesktop}
          onRestoreDesktopFromMobile={onRestoreDesktopFromMobile}
        />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: 'Pause Chief of Staff scheduling' }));
    await user.click(screen.getByRole('button', { name: 'Stop Chief of Staff agent' }));
    expect(handlePause).toHaveBeenCalledTimes(1);
    expect(handleStop).toHaveBeenCalledTimes(1);

    // Paused state exposes Resume; pendingAction disables compact controls.
    rerender(
      <MemoryRouter>
        <CosAgentPanel
          cos={makeCos({ status: { running: true, paused: true, stats: {} } })}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={onToggleDesktop}
          onRestoreDesktopFromMobile={onRestoreDesktopFromMobile}
        />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: 'Resume Chief of Staff scheduling' }));
    expect(handleResume).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <CosAgentPanel
          cos={makeCos({ status: { running: true, paused: true, stats: {} }, pendingAction: 'resume' })}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={onToggleDesktop}
          onRestoreDesktopFromMobile={onRestoreDesktopFromMobile}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Resume Chief of Staff scheduling' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop Chief of Staff agent' })).toBeDisabled();
  });

  it('expands FullPanel and focuses the visible mobile toggle on narrow restore instead of the hidden wide Collapse button', async () => {
    const user = userEvent.setup();
    const onToggleDesktop = vi.fn();
    function Harness() {
      const [collapsed, setCollapsed] = useState(true);
      return (
        <MemoryRouter>
          <CosAgentPanel
            cos={{ status: { running: true, paused: false, stats: {} }, agentState: 'working', avatarStyle: 'svg' }}
            activeTab="tasks"
            riggedAvatars={[]}
            desktopCollapsed={collapsed}
            onToggleDesktop={onToggleDesktop}
            onRestoreDesktopFromMobile={() => setCollapsed(false)}
          />
        </MemoryRouter>
      );
    }

    render(<Harness />);
    const restoreBtn = screen.getByRole('button', { name: 'Restore full Chief of Staff panel' });
    restoreBtn.focus();
    await user.keyboard('{Enter}');

    expect(onToggleDesktop).not.toHaveBeenCalled();
    const mobileToggle = screen.getByRole('button', { name: /^Chief of Staff\b/i });
    const desktopCollapse = screen.getByRole('button', { name: 'Collapse Chief of Staff panel' });
    expect(mobileToggle).toHaveClass('cos-wide:hidden');
    expect(mobileToggle).toHaveAttribute('aria-expanded', 'true');
    expect(mobileToggle).toHaveFocus();
    expect(desktopCollapse).toHaveClass('hidden', 'cos-wide:flex');
    expect(desktopCollapse).not.toHaveFocus();
    const panel = document.getElementById('cos-agent-panel');
    expect(panel).toHaveClass('flex');
    expect(panel).not.toHaveClass('hidden');
  });

  it('preserves TerminalPanel behavior for ascii avatar style when desktopCollapsed is true', () => {
    const { container } = render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{
            status: { running: true, paused: false, stats: {} },
            agentState: 'working',
            avatarStyle: 'ascii',
          }}
          activeTab="agents"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(container.firstElementChild).toHaveClass('hidden', 'cos-wide:block');
    expect(screen.getByTestId('terminal-cos-panel')).toHaveAttribute('data-running', 'true');
    expect(screen.queryByRole('button', { name: 'Restore full Chief of Staff panel' })).toBeNull();
  });
});
